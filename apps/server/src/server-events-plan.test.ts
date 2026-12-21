import { randomUUID } from "node:crypto";
import { type DropReason, normalizeTrackingPlan } from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { DropSink } from "./drops.js";
import type { Site } from "./store/site-store.js";
import {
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
 * Strict mode for server events (#196), driven through the real app. On a
 * site in strict mode, a server event whose name the tracking plan does not
 * declare is not written, and a property the plan does not declare, or whose
 * value has another type, is removed. The answer stays 202 and counts each by
 * its reason, and so do the site's drop counters. A duplicate is counted as a
 * duplicate only.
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
	events: {
		invoice_paid: {
			description: "A customer paid an invoice.",
			properties: {
				amount: { type: "number", description: "The amount paid." },
				currency: { type: "string", description: "The currency." },
			},
		},
	},
});

const NONE = { undeclared_event: 0, event_name_cap: 0 };
const KEPT = {
	undeclared_property: 0,
	property_type: 0,
	property_key_cap: 0,
	property_key_reserved: 0,
};

async function boot(strict: boolean) {
	const sites = fakeSiteStore("extended");
	const make = (slug: string, settings: Partial<Site["settings"]>) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings,
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	const a = await make("a", { strict });
	const b = await make("b", {});
	const { logger, lines } = captureLogger();
	const planStore = fakeTrackingPlanStore(sites);
	await planStore.replace(a.id, PLAN);
	const plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	const store = fakeStore();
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
		}),
	);
	const served = await serveApp(app, captureLogger().logger);
	cleanups.push(served.close);
	const key = await testKey(keys, { scopes: ["ingest"] });
	const send = async (events: unknown[]) => {
		const text = JSON.stringify({ events });
		const res = await get(served.port, "/v1/events", {
			method: "POST",
			headers: {
				...key.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(text)),
			},
			body: text,
		});
		return { status: res.status, text: res.body.toString() };
	};
	return { a, b, store, drops, planStore, plans, send, lines };
}

const serverEvent = (
	site: Site,
	name: string,
	properties: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
) => ({
	site: site.siteKey,
	type: "event",
	name,
	user_id: "acct_1",
	idempotency_key: randomUUID(),
	properties,
	...extra,
});

describe("a server event in strict mode (#196)", () => {
	it("refuses an event the plan does not declare, counts it by its reason, and stores the declared one", async () => {
		const { a, store, drops, send } = await boot(true);
		const res = await send([
			serverEvent(a, "invoice_paid", { amount: 3 }),
			serverEvent(a, "invented"),
		]);
		expect(res.status).toBe(202);
		expect(JSON.parse(res.text)).toEqual({
			accepted: 1,
			duplicates: 0,
			dropped: 0,
			refused: { ...NONE, undeclared_event: 1 },
			properties_removed: KEPT,
		});
		expect(store.events.map((event) => event.name)).toEqual(["invoice_paid"]);
		expect(drops.notes).toEqual([[a.id, "undeclared_event"]]);
	});

	it("stores the same event when the site is not in strict mode", async () => {
		const { a, store, drops, send } = await boot(false);
		const res = await send([
			serverEvent(a, "invented", { anything: "x", amount: "three" }),
		]);
		expect(JSON.parse(res.text)).toEqual({
			accepted: 1,
			duplicates: 0,
			dropped: 0,
			refused: NONE,
			properties_removed: KEPT,
		});
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[["invented", { anything: "x", amount: "three" }]],
		);
		expect(drops.notes).toEqual([]);
	});

	it("removes an undeclared property and one of another type, stores the rest, and counts each event once for each reason", async () => {
		const { a, store, drops, send } = await boot(true);
		const res = await send([
			serverEvent(a, "invoice_paid", { amount: 3, note: "x", extra: 1 }),
			serverEvent(a, "invoice_paid", { amount: "three", currency: "EUR" }),
			serverEvent(a, "invoice_paid", { amount: true, other: "y" }),
			serverEvent(a, "invoice_paid", { amount: 4, currency: "USD" }),
		]);
		expect(JSON.parse(res.text)).toEqual({
			accepted: 4,
			duplicates: 0,
			dropped: 0,
			refused: NONE,
			properties_removed: {
				undeclared_property: 2,
				property_type: 2,
				property_key_cap: 0,
				property_key_reserved: 0,
			},
		});
		expect(store.events.map((event) => event.properties)).toEqual([
			{ amount: 3 },
			{ currency: "EUR" },
			{},
			{ amount: 4, currency: "USD" },
		]);
		expect(drops.notes).toEqual([
			[a.id, "undeclared_property"],
			[a.id, "property_type"],
			[a.id, "undeclared_property"],
			[a.id, "property_type"],
		]);
	});

	it("counts a mixed batch exactly, with a duplicate counted as a duplicate only", async () => {
		const { a, b, store, drops, send } = await boot(true);
		const stored = serverEvent(a, "invoice_paid", { amount: 1 });
		await send([stored]);
		const repeated = serverEvent(a, "invented");
		const res = await send([
			// Held by the site already. Not judged again, whatever it carries now.
			{ ...stored, name: "invented", properties: { amount: "x", new: 1 } },
			serverEvent(a, "invoice_paid", { amount: 2, note: "x" }),
			repeated,
			// The same key again in this request.
			repeated,
			serverEvent(a, "other"),
			// Another site, not in strict mode.
			serverEvent(b, "invented", { new: 1 }),
			{ ...serverEvent(a, "invoice_paid"), site: `mm_${"0".repeat(32)}` },
		]);
		expect(JSON.parse(res.text)).toEqual({
			accepted: 2,
			duplicates: 2,
			dropped: 1,
			refused: { ...NONE, undeclared_event: 2 },
			properties_removed: { ...KEPT, undeclared_property: 1 },
		});
		expect(
			store.events.map((event) => [
				event.siteId === a.id ? "a" : "b",
				event.name,
				event.properties,
			]),
		).toEqual([
			["a", "invoice_paid", { amount: 1 }],
			["a", "invoice_paid", { amount: 2 }],
			["b", "invented", { new: 1 }],
		]);
		expect(drops.notes).toEqual([
			[a.id, "undeclared_property"],
			[a.id, "undeclared_event"],
			[a.id, "undeclared_event"],
		]);
	});

	it("does not hold the key of a refused event, so a retry once the plan declares it is stored", async () => {
		const { a, store, planStore, plans, send } = await boot(true);
		const late = serverEvent(a, "refund", { amount: 1 });
		const first = await send([late]);
		expect(JSON.parse(first.text)).toMatchObject({
			accepted: 0,
			duplicates: 0,
			refused: { undeclared_event: 1 },
		});
		await planStore.replace(
			a.id,
			normalizeTrackingPlan({
				events: {
					...PLAN.events,
					refund: {
						description: "A refund.",
						properties: {
							amount: { type: "number", description: "The amount." },
						},
					},
				},
			}),
		);
		await plans.reload(a.id);
		const again = await send([late]);
		expect(JSON.parse(again.text)).toMatchObject({
			accepted: 1,
			duplicates: 0,
			refused: NONE,
		});
		expect(store.events.map((event) => event.name)).toEqual(["refund"]);
	});

	it("answers with counts and nothing the request held, and logs none of it", async () => {
		const { a, send, lines } = await boot(true);
		const planted = `planted_${randomUUID().slice(0, 8)}`;
		const res = await send([
			serverEvent(a, planted, { [planted]: planted }),
			serverEvent(a, "invoice_paid", { [planted]: planted }),
		]);
		expect(res.status).toBe(202);
		expect(res.text).not.toContain(planted);
		expect(lines.join("\n")).not.toContain(planted);
	});
});
