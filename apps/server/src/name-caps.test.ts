import { randomUUID } from "node:crypto";
import { type DropReason, normalizeTrackingPlan } from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { DropSink } from "./drops.js";
import { createIngestLimiter, INGEST_LIMITS } from "./ingest-limits.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	fakeKeyStore,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	get,
	serveApp,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { createTrackingPlans } from "./tracking-plans.js";

/**
 * The caps on distinct event names and property keys of each site (#180),
 * driven through the real app. A browser event with a new name at a site at
 * its cap is dropped whole and counted as `event_name_cap`. A new key at a
 * site at its cap is removed and counted as `property_key_cap`, and the
 * event is stored without it. Server events are held to the same caps
 * (#196), and the answer counts what the caps refused or removed.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function recorder(): DropSink & { notes: [string | null, DropReason][] } {
	const notes: [string | null, DropReason][] = [];
	return { notes, note: (siteId, reason) => notes.push([siteId, reason]) };
}

const PLAN = normalizeTrackingPlan({
	page_properties: {
		section: { type: "string", description: "The part of the site." },
	},
	events: {
		signup: {
			description: "A person finished signing up.",
			properties: {
				plan: { type: "string", description: "The plan." },
			},
		},
	},
});

async function boot(
	caps: Partial<Site["settings"]>,
	extra: Partial<AppOptions> = {},
	failedReads = 0,
) {
	const sites = fakeSiteStore("extended");
	const make = (slug: string) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { ...caps },
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	const a = await make("a");
	const b = await make("b");
	const { logger, lines } = captureLogger();
	const planStore = fakeTrackingPlanStore(sites);
	await planStore.replace(a.id, PLAN);
	const plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	const store = fakeStore();
	// The first reads of a register fail, as a database that is down would.
	let failing = failedReads;
	const read = store.readRegister;
	store.readRegister = async (siteId) => {
		if (failing > 0) {
			failing--;
			throw Object.assign(new Error("the database is down"), {
				code: "57P01",
			});
		}
		return read(siteId);
	};
	const keys = fakeKeyStore();
	const drops = recorder();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			keys,
			logger,
			drops,
			plans,
			planStore,
			...extra,
		}),
	);
	const served = await serveApp(app, captureLogger().logger);
	cleanups.push(served.close);
	const post = (body: unknown) => {
		const text = JSON.stringify(body);
		return get(served.port, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": BROWSER_USER_AGENT,
				"content-length": String(Buffer.byteLength(text)),
			},
			body: text,
		});
	};
	const key = await testKey(keys, { scopes: ["ingest"] });
	const serverEvents = (events: unknown[]) => {
		const text = JSON.stringify({ events });
		return get(served.port, "/v1/events", {
			method: "POST",
			headers: {
				...key.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(text)),
			},
			body: text,
		});
	};
	return { a, b, store, drops, sites, post, serverEvents, lines };
}

const custom = (
	site: Site,
	name: string,
	properties: Record<string, unknown> = {},
) => ({
	site: site.siteKey,
	type: "event",
	name,
	url: `https://${site.slug}.test/`,
	properties,
});
const pageview = (site: Site, properties: Record<string, unknown> = {}) => ({
	site: site.siteKey,
	type: "pageview",
	url: `https://${site.slug}.test/`,
	properties,
});
const serverEvent = (
	site: Site,
	name: string,
	properties: Record<string, unknown> = {},
) => ({
	site: site.siteKey,
	type: "event",
	name,
	user_id: "acct_1",
	idempotency_key: randomUUID(),
	properties,
});

const reasons = (notes: [string | null, DropReason][]) =>
	notes.map(([, reason]) => reason);

describe("the cap on event names at ingest (#180)", () => {
	it("stops a flood of invented names at the cap, counts each, and the names it knows keep working", async () => {
		const { a, store, drops, post } = await boot({ max_event_names: 3 });
		await post(custom(a, "known"));
		for (let i = 0; i < 40; i++) {
			const res = await post(custom(a, `invented-${i}`));
			expect(res.status).toBe(202);
			expect(res.body.length).toBe(0);
		}
		await post(custom(a, "known"));
		await post(custom(a, "invented-0"));
		expect(store.events.map((event) => event.name)).toEqual([
			"known",
			"invented-0",
			"invented-1",
			"known",
			"invented-0",
		]);
		expect(drops.notes).toEqual(
			Array.from({ length: 38 }, () => [a.id, "event_name_cap"]),
		);
	});

	it("never caps a page view, and never refuses a name the site's plan declares", async () => {
		const { a, store, drops, post } = await boot({ max_event_names: 1 });
		await post(custom(a, "first"));
		await post(custom(a, "second"));
		await post(pageview(a));
		// The site is not in strict mode, and its plan declares `signup`.
		await post(custom(a, "signup"));
		expect(store.events.map((event) => event.name)).toEqual([
			"first",
			null,
			"signup",
		]);
		expect(reasons(drops.notes)).toEqual(["event_name_cap"]);
	});

	it("keeps sites apart: one site at its cap leaves another site's new names alone", async () => {
		const { a, b, store, drops, post } = await boot({ max_event_names: 2 });
		for (let i = 0; i < 5; i++) await post(custom(a, `name-${i}`));
		for (let i = 3; i < 5; i++) await post(custom(b, `name-${i}`));
		expect(
			store.events.map((event) => [
				event.siteId === a.id ? "a" : "b",
				event.name,
			]),
		).toEqual([
			["a", "name-0"],
			["a", "name-1"],
			["b", "name-3"],
			["b", "name-4"],
		]);
		expect(drops.notes).toEqual([
			[a.id, "event_name_cap"],
			[a.id, "event_name_cap"],
			[a.id, "event_name_cap"],
		]);
	});

	it("does not judge a test event, so doctor's round trip works at the cap", async () => {
		const { a, drops, store, post } = await boot({ max_event_names: 1 });
		await post(custom(a, "first"));
		await post({ ...custom(a, "doctor"), test: true });
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(1);
	});

	it("spends no token of the site on an event it drops whole", async () => {
		// The site's burst is 10 and the clock stands still, so nothing refills.
		const { a, store, drops, post } = await boot(
			{ max_event_names: 1, site_event_burst: 10 },
			{ ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0) },
		);
		await post(custom(a, "first"));
		for (let i = 0; i < 12; i++) await post(custom(a, `other-${i}`));
		for (let i = 0; i < 9; i++) await post(custom(a, "first"));
		expect(reasons(drops.notes)).toEqual(
			Array.from({ length: 12 }, () => "event_name_cap"),
		);
		expect(store.events).toHaveLength(10);
	});
});

describe("the cap on property keys at ingest (#180)", () => {
	it("removes the keys of a flood past the cap, stores the event without them, and the keys it knows keep working", async () => {
		const { a, store, drops, post } = await boot({ max_property_keys: 2 });
		await post(custom(a, "e", { known: 1 }));
		for (let i = 0; i < 30; i++) {
			await post(pageview(a, { [`invented_${i}`]: "x" }));
		}
		await post(custom(a, "e", { known: 2, invented_0: "y", invented_7: "z" }));
		expect(store.events.map((event) => event.properties)).toEqual([
			{ known: 1 },
			{ invented_0: "x" },
			...Array.from({ length: 29 }, () => ({})),
			{ known: 2, invented_0: "y" },
		]);
		expect(drops.notes).toEqual(
			Array.from({ length: 30 }, () => [a.id, "property_key_cap"]),
		);
	});

	it("never removes a key the site's plan declares, and keeps sites apart", async () => {
		const { a, b, store, drops, post } = await boot({ max_property_keys: 1 });
		await post(custom(a, "e", { first: 1 }));
		await post(custom(a, "signup", { plan: "pro", section: "docs", other: 1 }));
		await post(custom(b, "e", { other: 1 }));
		expect(store.events.map((event) => event.properties)).toEqual([
			{ first: 1 },
			{ plan: "pro", section: "docs" },
			{ other: 1 },
		]);
		expect(drops.notes).toEqual([[a.id, "property_key_cap"]]);
	});
});

describe("server events and the caps (#196)", () => {
	const NONE = { undeclared_event: 0, event_name_cap: 0 };
	const KEPT = {
		undeclared_property: 0,
		property_type: 0,
		property_key_cap: 0,
		property_key_reserved: 0,
	};

	it("refuses a server event with a new name at the cap, removes a new key at the cap, and counts each", async () => {
		const { a, store, drops, post, serverEvents } = await boot({
			max_event_names: 2,
			max_property_keys: 2,
		});
		await post(custom(a, "browser", { k: 1 }));
		const res = await serverEvents([
			serverEvent(a, "invoice_paid", { amount: 3, currency: "EUR" }),
			serverEvent(a, "refund", { amount: 1 }),
			serverEvent(a, "browser", { k: 2, other: 1 }),
		]);
		expect(res.status).toBe(202);
		expect(JSON.parse(res.body.toString())).toEqual({
			accepted: 2,
			duplicates: 0,
			dropped: 0,
			refused: { ...NONE, event_name_cap: 1 },
			properties_removed: { ...KEPT, property_key_cap: 2 },
		});
		expect(
			store.events.map((event) => [
				event.origin ?? "browser",
				event.name,
				event.properties,
			]),
		).toEqual([
			["browser", "browser", { k: 1 }],
			["server", "invoice_paid", { amount: 3 }],
			["server", "browser", { k: 2 }],
		]);
		expect(drops.notes).toEqual([
			[a.id, "property_key_cap"],
			[a.id, "event_name_cap"],
			[a.id, "property_key_cap"],
		]);
	});

	it("never refuses a name or key the site's plan declares", async () => {
		const { a, store, drops, serverEvents } = await boot({
			max_event_names: 1,
			max_property_keys: 1,
		});
		const res = await serverEvents([
			serverEvent(a, "first", { k: 1 }),
			serverEvent(a, "signup", { plan: "pro", section: "docs" }),
			serverEvent(a, "second", { other: 1 }),
		]);
		expect(JSON.parse(res.body.toString())).toMatchObject({
			accepted: 2,
			refused: { ...NONE, event_name_cap: 1 },
			properties_removed: KEPT,
		});
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["first", { k: 1 }],
				["signup", { plan: "pro", section: "docs" }],
			],
		);
		expect(reasons(drops.notes)).toEqual(["event_name_cap"]);
	});

	it("keeps sites apart: one site at its cap leaves another site's events in the same request alone", async () => {
		const { a, b, store, drops, serverEvents } = await boot({
			max_event_names: 1,
			max_property_keys: 1,
		});
		const res = await serverEvents([
			serverEvent(a, "one", { k: 1 }),
			serverEvent(a, "two", { j: 1 }),
			serverEvent(b, "two", { j: 1 }),
			serverEvent(a, "one", { j: 1 }),
		]);
		expect(JSON.parse(res.body.toString())).toEqual({
			accepted: 3,
			duplicates: 0,
			dropped: 0,
			refused: { ...NONE, event_name_cap: 1 },
			properties_removed: { ...KEPT, property_key_cap: 1 },
		});
		expect(
			store.events.map((event) => [
				event.siteId === a.id ? "a" : "b",
				event.name,
				event.properties,
			]),
		).toEqual([
			["a", "one", { k: 1 }],
			["b", "two", { j: 1 }],
			["a", "one", {}],
		]);
		expect(drops.notes).toEqual([
			[a.id, "event_name_cap"],
			[a.id, "property_key_cap"],
		]);
	});

	it("lets the browser use what a server event registered", async () => {
		const { a, store, drops, post, serverEvents } = await boot({
			max_event_names: 2,
			max_property_keys: 2,
		});
		await serverEvents([serverEvent(a, "refund", { amount: 1 })]);
		await post(custom(a, "refund", { amount: 2 }));
		await post(custom(a, "other"));
		await post(custom(a, "new"));
		expect(store.events.map((event) => event.name)).toEqual([
			"refund",
			"refund",
			"other",
		]);
		expect(reasons(drops.notes)).toEqual(["event_name_cap"]);
	});
});

describe("a register that cannot be read (#180)", () => {
	it("stores a page view with no properties, which no cap can touch, without reading the register", async () => {
		const { a, store, drops, post } = await boot({}, {}, 1);
		await post(pageview(a));
		expect(store.events.map((event) => event.type)).toEqual(["pageview"]);
		expect(drops.notes).toEqual([]);
	});

	it("counts an event the caps must judge as register_unavailable, logs it under its own name, and reads again on the next event", async () => {
		const { a, store, drops, post, lines } = await boot({}, {}, 1);
		await post(custom(a, "first", { k: 1 }));
		await post(custom(a, "second", { k: 2 }));
		expect(store.events.map((event) => event.name)).toEqual(["second"]);
		expect(drops.notes).toEqual([[a.id, "register_unavailable"]]);
		const failed = lines
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.level === "error");
		expect(failed.map((entry) => entry.event)).toEqual([
			"name_register_read_failed",
		]);
		expect(failed[0]).toMatchObject({
			error_class: "Error",
			error_code: "57P01",
		});
		expect(lines.join("\n")).not.toContain(a.id);
	});
});

describe("a repeated server event and the register (#180)", () => {
	it("adds nothing of an event whose key the site already holds, whatever it carries", async () => {
		const { a, store, drops, post, serverEvents } = await boot({
			max_event_names: 2,
			max_property_keys: 2,
		});
		// The register of the site is in memory from here on.
		await post(custom(a, "browser", { mine: 1 }));
		const first = serverEvent(a, "invoice_paid", { amount: 3 });
		await serverEvents([first]);
		// The same key again, with another name and another key. Not stored.
		const res = await serverEvents([
			{ ...first, name: "reused", properties: { reused_key: 1 } },
		]);
		expect(JSON.parse(res.body.toString())).toMatchObject({
			accepted: 0,
			duplicates: 1,
		});
		// So neither is known, and both caps are reached.
		await post(custom(a, "reused"));
		await post(custom(a, "browser", { reused_key: 1 }));
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["browser", { mine: 1 }],
				["invoice_paid", { amount: 3 }],
				["browser", {}],
			],
		);
		expect(reasons(drops.notes)).toEqual([
			"event_name_cap",
			"property_key_cap",
		]);
	});
});

describe("a property named __proto__ (#176)", () => {
	/** Properties with an own key `__proto__`, as a request body makes them. */
	const withProto = (rest: string, value = '"x"') =>
		JSON.parse(`{"__proto__":${value}${rest === "" ? "" : `,${rest}`}}`);
	const KEPT = {
		undeclared_property: 0,
		property_type: 0,
		property_key_cap: 0,
		property_key_reserved: 0,
	};

	it("is removed from a browser event and a page view, which are stored with the rest, and each is counted once", async () => {
		const { a, store, drops, post } = await boot({});
		await post(custom(a, "browser", withProto('"k":1')));
		await post(pageview(a, withProto("", '{"nested":1}')));
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["browser", { k: 1 }],
				[null, {}],
			],
		);
		for (const event of store.events) {
			expect(Object.hasOwn(event.properties, "__proto__")).toBe(false);
			expect(Object.getPrototypeOf(event.properties)).toBe(Object.prototype);
		}
		expect(drops.notes).toEqual([
			[a.id, "property_key_reserved"],
			[a.id, "property_key_reserved"],
		]);
	});

	it("takes no place under the cap on keys", async () => {
		const { a, store, drops, post } = await boot({ max_property_keys: 1 });
		await post(custom(a, "browser", withProto('"k":1')));
		await post(custom(a, "browser", { j: 1 }));
		expect(store.events.map((event) => event.properties)).toEqual([
			{ k: 1 },
			{},
		]);
		expect(reasons(drops.notes)).toEqual([
			"property_key_reserved",
			"property_key_cap",
		]);
	});

	it("is never undeclared in strict mode, so only the reserved key is counted", async () => {
		const { a, b, store, drops, post } = await boot({ strict: true });
		// Site a's plan declares `plan` for signup. Site b has no plan, so in
		// strict mode only its page views are kept, and bare.
		await post(custom(a, "signup", withProto('"plan":"pro"')));
		await post(pageview(b, withProto("")));
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["signup", { plan: "pro" }],
				[null, {}],
			],
		);
		expect(drops.notes).toEqual([
			[a.id, "property_key_reserved"],
			[b.id, "property_key_reserved"],
		]);
	});

	it("is not counted for an event dropped for another reason, or for a test event", async () => {
		const { a, store, drops, post } = await boot({});
		await post({
			...custom(a, "browser", withProto('"k":1')),
			url: "https://elsewhere.test/",
		});
		await post({ ...custom(a, "doctor", withProto("")), test: true });
		expect(store.events).toEqual([]);
		expect(reasons(drops.notes)).toEqual(["hostname_not_allowed"]);
	});

	it("is removed from a server event, which is stored with the rest, and counted in the answer and the drop counters", async () => {
		const { a, store, drops, serverEvents } = await boot({
			max_property_keys: 1,
		});
		const first = serverEvent(a, "invoice_paid", withProto('"amount":3'));
		const res = await serverEvents([
			first,
			serverEvent(a, "refund", withProto("", "[1]")),
			serverEvent(a, "plain", { amount: 1 }),
		]);
		expect(res.status).toBe(202);
		expect(JSON.parse(res.body.toString())).toEqual({
			accepted: 3,
			duplicates: 0,
			dropped: 0,
			refused: { undeclared_event: 0, event_name_cap: 0 },
			properties_removed: { ...KEPT, property_key_reserved: 2 },
		});
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["invoice_paid", { amount: 3 }],
				["refund", {}],
				["plain", { amount: 1 }],
			],
		);
		expect(drops.notes).toEqual([
			[a.id, "property_key_reserved"],
			[a.id, "property_key_reserved"],
		]);
		// A duplicate is not judged, so it is not counted again.
		const again = await serverEvents([first]);
		expect(JSON.parse(again.body.toString())).toMatchObject({
			accepted: 0,
			duplicates: 1,
			properties_removed: KEPT,
		});
		expect(drops.notes).toHaveLength(2);
	});
});
