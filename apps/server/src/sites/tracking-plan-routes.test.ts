import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { DropSink } from "../drops.js";
import { FIELD_NAME, UNKNOWN_FIELD } from "../errors.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { createTrackingPlans } from "../tracking-plans.js";
import { FIELD, planFields } from "./tracking-plan-routes.js";

/**
 * The routes of the tracking plan (#192), on stores in memory, with the
 * plans ingest holds. The integration tests run them on Postgres.
 */

const NEW_SITE = { timeZone: "UTC", baseCurrency: "USD" };

/** An answer's body, read by a test. */
// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
const json = async (res: Response): Promise<any> => await res.json();

const PLAN = {
	page_properties: {
		section: { type: "string", description: "The part of the site." },
	},
	events: {
		signup: {
			description: "A person finished signing up.",
			properties: { plan: { type: "string", description: "The plan." } },
		},
		checkout: { description: "A person opened the checkout." },
	},
};

async function setup() {
	const sites = fakeSiteStore("extended");
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const store = fakeStore();
	const a = await sites.create({
		...NEW_SITE,
		settings: { strict: true },
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...NEW_SITE,
		settings: {},
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const planStore = fakeTrackingPlanStore(sites);
	const plans = createTrackingPlans({
		store: planStore,
		logger: captureLogger().logger,
	});
	await plans.reload();
	const notes: [string | null, DropReason][] = [];
	const drops: DropSink = {
		note: (siteId, reason) => notes.push([siteId, reason]),
	};
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			store,
			drops,
			plans,
			planStore,
		}),
	);
	const owner = await ownerSession(owners);
	const call = (
		method: string,
		path: string,
		headers: Record<string, string>,
		body?: unknown,
	) =>
		requestFromPeer(app, "127.0.0.1", path, {
			method,
			headers: {
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined
				? {}
				: { body: typeof body === "string" ? body : JSON.stringify(body) }),
		});
	const send = async (name: string) => {
		const res = await requestFromPeer(app, "198.51.100.1", "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": BROWSER_USER_AGENT,
			},
			body: JSON.stringify({ site: a.siteKey, type: "event", name }),
		});
		expect(res.status).toBe(202);
	};
	return { app, sites, keys, owner, a, b, call, send, store, notes, planStore };
}

describe("GET and PUT /v1/sites/{id}/tracking-plan (#192)", () => {
	it("answers an empty plan for a site that has none, with its strict setting", async () => {
		const { owner, a, b, call } = await setup();
		const res = await call(
			"GET",
			`/v1/sites/${b.id}/tracking-plan`,
			owner.headers,
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			site_id: b.id,
			strict: false,
			page_properties: {},
			events: {},
		});
		const strict = await call(
			"GET",
			`/v1/sites/${a.id}/tracking-plan`,
			owner.headers,
		);
		expect((await json(strict)).strict).toBe(true);
	});

	it("replaces the plan whole and answers it in its normal form", async () => {
		const { owner, a, call } = await setup();
		const put = await call(
			"PUT",
			`/v1/sites/${a.id}/tracking-plan`,
			owner.headers,
			PLAN,
		);
		expect(put.status).toBe(200);
		const expected = {
			site_id: a.id,
			strict: true,
			page_properties: PLAN.page_properties,
			events: {
				checkout: {
					description: "A person opened the checkout.",
					properties: {},
				},
				signup: PLAN.events.signup,
			},
		};
		expect(await put.json()).toEqual(expected);
		const read = await call(
			"GET",
			`/v1/sites/${a.id}/tracking-plan`,
			owner.headers,
		);
		expect(await read.json()).toEqual(expected);
		// A plan is replaced whole. What a new plan leaves out is gone.
		const smaller = await call(
			"PUT",
			`/v1/sites/${a.id}/tracking-plan`,
			owner.headers,
			{ events: { checkout: PLAN.events.checkout } },
		);
		expect(await smaller.json()).toEqual({
			site_id: a.id,
			strict: true,
			page_properties: {},
			events: { checkout: { ...PLAN.events.checkout, properties: {} } },
		});
		// And an empty body empties it.
		const empty = await call(
			"PUT",
			`/v1/sites/${a.id}/tracking-plan`,
			owner.headers,
			{},
		);
		expect((await json(empty)).events).toEqual({});
	});

	it.each([{ events: PLAN.events }, { page_properties: PLAN.page_properties }])(
		"only_if_empty protects either part of a plan (#41)",
		async (initial) => {
			const { keys, a, call, planStore } = await setup();
			const path = `/v1/sites/${a.id}/tracking-plan`;
			const { headers } = await testKey(keys, {
				scopes: ["read", "manage"],
				siteId: a.id,
			});
			const first = await call("PUT", path, headers, {
				...initial,
				only_if_empty: true,
			});
			expect(first.status).toBe(200);
			const saved = await first.json();
			expect(saved).not.toHaveProperty("only_if_empty");
			const reads = planStore.ruleReads.length;
			const second = await call("PUT", path, headers, {
				only_if_empty: true,
				events: { other: { description: "Other." } },
			});
			expect(second.status).toBe(409);
			expect((await json(second)).error.code).toBe("conflict");
			expect(planStore.ruleReads).toHaveLength(reads);
			expect(await (await call("GET", path, headers)).json()).toEqual(saved);
		},
	);

	it("refuses a body that breaks the rules with a 400 that names schema fields and never a name from the plan", async () => {
		const { owner, a, call, planStore } = await setup();
		const marker = "zqmarker";
		for (const [body, fields] of [
			[{ only_if_empty: false }, ["only_if_empty"]],
			[{ only_if_empty: "true" }, ["only_if_empty"]],
			[{ events: { ["__proto__"]: PLAN.events.signup } }, ["events"]],
			[
				{ page_properties: { ["__proto__"]: PLAN.page_properties.section } },
				["page_properties"],
			],
			[
				{
					events: {
						[marker]: {
							description: "A.",
							properties: { ["__proto__"]: PLAN.page_properties.section },
						},
					},
				},
				["events[].properties"],
			],
			[
				{ events: { [marker]: { description: "x".repeat(501) } } },
				["events[].description"],
			],
			[
				{ events: { [`${marker}\u0007`]: { description: "A." } } },
				["events[]"],
			],
			[
				{
					events: {
						[marker]: {
							description: "A.",
							properties: { [marker]: { type: "date", description: "A." } },
						},
					},
				},
				["events[].properties[].type"],
			],
			[
				{ page_properties: { [marker]: { type: "string" } } },
				["page_properties[].description"],
			],
			[
				{
					page_properties: Object.fromEntries(
						Array.from({ length: 31 }, (_, i) => [
							`${marker}${i}`,
							{ type: "string", description: "A." },
						]),
					),
				},
				["page_properties"],
			],
			[
				{ events: { [marker]: { description: "A.", [marker]: 1 } } },
				["events[].(unknown)"],
			],
			[
				{
					events: {
						[marker]: {
							description: "A.",
							properties: {
								[marker]: { type: "string", description: "A.", [marker]: 1 },
							},
						},
					},
				},
				["events[].properties[].(unknown)"],
			],
			// `strict` is read here and set on the site, so the body refuses it
			// as a field it does not take (#305).
			[{ strict: true }, ["(unknown)"]],
		] as const) {
			const res = await call(
				"PUT",
				`/v1/sites/${a.id}/tracking-plan`,
				owner.headers,
				body,
			);
			expect(res.status, JSON.stringify(body)).toBe(400);
			const text = await res.text();
			const parsed = JSON.parse(text);
			expect(parsed.error.code).toBe("validation_failed");
			expect(parsed.error.fields ?? []).toEqual(fields);
			expect(text).not.toContain(marker);
		}
		expect(planStore.plans.size).toBe(0);
	});

	it("answers 404 for a site that does not exist", async () => {
		const { owner, call } = await setup();
		const id = "00000000-0000-4000-8000-0000000000ff";
		expect(
			(await call("GET", `/v1/sites/${id}/tracking-plan`, owner.headers))
				.status,
		).toBe(404);
		expect(
			(await call("PUT", `/v1/sites/${id}/tracking-plan`, owner.headers, PLAN))
				.status,
		).toBe(404);
	});

	it("is read with the read scope and written with manage, and a key restricted to another site gets 404", async () => {
		const { keys, a, b, call, planStore } = await setup();
		const path = `/v1/sites/${a.id}/tracking-plan`;
		const read = await testKey(keys, { scopes: ["read"] });
		expect((await call("GET", path, read.headers)).status).toBe(200);
		expect((await call("PUT", path, read.headers, PLAN)).status).toBe(403);
		const ingest = await testKey(keys, { scopes: ["ingest"] });
		expect((await call("GET", path, ingest.headers)).status).toBe(403);
		expect((await call("PUT", path, ingest.headers, PLAN)).status).toBe(403);
		expect(planStore.plans.size).toBe(0);
		const manage = await testKey(keys, { scopes: ["manage"] });
		expect((await call("PUT", path, manage.headers, PLAN)).status).toBe(200);
		const onlyB = await testKey(keys, {
			scopes: ["read", "manage"],
			siteId: b.id,
		});
		expect((await call("GET", path, onlyB.headers)).status).toBe(404);
		expect((await call("PUT", path, onlyB.headers, {})).status).toBe(404);
		expect(Object.keys(planStore.plans.get(a.id)?.events ?? {})).toHaveLength(
			2,
		);
		const bPath = `/v1/sites/${b.id}/tracking-plan`;
		expect((await call("GET", bPath, onlyB.headers)).status).toBe(200);
		expect((await call("PUT", bPath, onlyB.headers, PLAN)).status).toBe(200);
		expect((await call("GET", path, {})).status).toBe(401);
	});
});

describe("a change of plan reaches ingest without a restart (#192)", () => {
	it("holds events to a plan as soon as the route has replaced it", async () => {
		const { owner, a, call, send, store, notes } = await setup();
		// Strict mode with no plan drops every custom event.
		await send("signup");
		expect(notes).toEqual([[a.id, "undeclared_event"]]);
		await call("PUT", `/v1/sites/${a.id}/tracking-plan`, owner.headers, PLAN);
		await send("signup");
		expect(store.events.map((event) => event.name)).toEqual(["signup"]);
		await call("PUT", `/v1/sites/${a.id}/tracking-plan`, owner.headers, {
			events: { checkout: PLAN.events.checkout },
		});
		await send("signup");
		expect(notes).toEqual([
			[a.id, "undeclared_event"],
			[a.id, "undeclared_event"],
		]);
	});

	it("follows the strict setting as soon as the site route has changed it", async () => {
		const { owner, a, call, send, store, notes } = await setup();
		const off = await call("PATCH", `/v1/sites/${a.id}`, owner.headers, {
			settings: { strict: false },
		});
		expect(off.status).toBe(200);
		expect((await json(off)).settings.strict).toBe(false);
		await send("anything");
		expect(store.events).toHaveLength(1);
		expect(notes).toEqual([]);
		await call("PATCH", `/v1/sites/${a.id}`, owner.headers, {
			settings: { strict: true },
		});
		await send("anything");
		expect(notes).toEqual([[a.id, "undeclared_event"]]);
	});

	it("takes the strict setting on create, and a site made with it is held to its plan at once", async () => {
		const { app, owner, call, sites, notes } = await setup();
		const res = await call("POST", "/v1/sites", owner.headers, {
			name: "C",
			slug: "c",
			hostnames: ["c.test"],
			settings: { strict: true },
		});
		expect(res.status).toBe(201);
		const created = await json(res);
		expect(created.settings.strict).toBe(true);
		const site = sites.sites.find((entry) => entry.id === created.id);
		expect(site?.settings.strict).toBe(true);
		await requestFromPeer(app, "198.51.100.1", "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": BROWSER_USER_AGENT,
			},
			body: JSON.stringify({
				site: created.site_key,
				type: "event",
				name: "x",
			}),
		});
		expect(notes).toEqual([[created.id, "undeclared_event"]]);
	});
});

describe("the name of an unknown field (#305)", () => {
	it("can never be a field name, by either pattern", () => {
		expect(UNKNOWN_FIELD).toBe("(unknown)");
		expect(FIELD.test(UNKNOWN_FIELD)).toBe(false);
		expect(FIELD_NAME.test(UNKNOWN_FIELD)).toBe(false);
	});

	it("is bounded by the schema's paths in the plan, however many entries hold one", () => {
		const issues = Array.from({ length: 300 }, (_, i) => ({
			code: "unrecognized_keys",
			path: ["events", `event_${i}`],
		}));
		expect(planFields(issues)).toEqual(["events[].(unknown)"]);
	});
});
