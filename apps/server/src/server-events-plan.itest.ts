import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { normalizeTrackingPlan } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	get,
	ownerSession,
	serveApp,
	type TestSession,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import {
	createTrackingPlans,
	type LiveTrackingPlans,
} from "./tracking-plans.js";

/**
 * Strict mode and the caps for server events (#196) on Postgres: what is
 * written, which idempotency keys are kept, what the register holds, and the
 * counts the drop route reads back.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let port = 0;
let close: () => Promise<void> = async () => {};
let drops: DropCounter;
let plans: LiveTrackingPlans;
let planStore: PgTrackingPlanStore;
let session: TestSession;
let ingestHeaders: { authorization: string };
let strict: Site;
let open: Site;

const PLAN = normalizeTrackingPlan({
	events: {
		invoice_paid: {
			description: "A customer paid an invoice.",
			properties: {
				amount: { type: "number", description: "The amount paid." },
			},
		},
	},
});

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	const owners = new PgOwnerStore(pool);
	session = await ownerSession(owners);
	const sites = new PgSiteStore(pool);
	const make = (slug: string, settings: Partial<Site["settings"]>) =>
		sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { ...settings, analytics_mode: "extended" },
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
		});
	strict = await make("strict", { strict: true });
	open = await make("open", { max_event_names: 1, max_property_keys: 1 });
	planStore = new PgTrackingPlanStore(pool);
	await planStore.replace(strict.id, PLAN);
	const { logger } = captureLogger();
	plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	const dropStore = new PgDropStore(pool);
	drops = createDropCounter({ store: dropStore, logger });
	const keys = new PgKeyStore(pool);
	ingestHeaders = (await testKey(keys, { scopes: ["ingest"] })).headers;
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger,
			owners,
			keys,
			store: new PgEventStore(pool),
			sites,
			plans,
			planStore,
			drops,
			dropStore,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await drops.drain();
});

async function send(events: unknown[]) {
	const text = JSON.stringify({ events });
	const res = await get(port, "/v1/events", {
		method: "POST",
		headers: {
			...ingestHeaders,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
	expect(res.status, res.body.toString()).toBe(202);
	return JSON.parse(res.body.toString());
}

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

async function rows(site: Site) {
	return (
		await scratch().pool.query(
			"select name, properties from events where site_id = $1 order by received_at, id",
			[site.id],
		)
	).rows;
}

async function keysHeld(site: Site, keys: string[]) {
	return (
		await scratch().pool.query(
			"select key from server_event_keys where site_id = $1 and key = any($2::text[]) order by key",
			[site.id, keys],
		)
	).rows.map((row) => row.key);
}

describe("server events in strict mode and at the caps (#196)", () => {
	it("stores what the plan and the caps allow, keeps no key of a refused event, and counts each reason in the answer and the drop counters", async () => {
		const declared = serverEvent(strict, "invoice_paid", {
			amount: 3,
			note: "x",
		});
		const wrongType = serverEvent(strict, "invoice_paid", { amount: "3" });
		const undeclared = serverEvent(strict, "refund", { amount: 1 });
		const first = serverEvent(open, "one", { k: 1 });
		const capped = serverEvent(open, "two");
		const answer = await send([
			declared,
			wrongType,
			undeclared,
			undeclared,
			first,
			capped,
			serverEvent(open, "one", { j: 1 }),
		]);
		expect(answer).toEqual({
			accepted: 4,
			duplicates: 1,
			dropped: 0,
			refused: { undeclared_event: 1, event_name_cap: 1 },
			properties_removed: {
				undeclared_property: 1,
				property_type: 1,
				property_key_cap: 1,
				property_key_reserved: 0,
			},
		});
		expect(await rows(strict)).toEqual([
			{ name: "invoice_paid", properties: { amount: 3 } },
			{ name: "invoice_paid", properties: {} },
		]);
		expect(await rows(open)).toEqual([
			{ name: "one", properties: { k: 1 } },
			{ name: "one", properties: {} },
		]);
		// The keys of the stored events are kept, and those of the refused not.
		expect(
			await keysHeld(strict, [
				declared.idempotency_key,
				undeclared.idempotency_key,
			]),
		).toEqual([declared.idempotency_key]);
		expect(await keysHeld(open, [capped.idempotency_key])).toEqual([]);
		// The register holds what was stored and nothing that was refused.
		const names = await scratch().pool.query(
			"select name from event_names where site_id = any($1::uuid[]) order by name",
			[[strict.id, open.id]],
		);
		expect(names.rows.map((row) => row.name)).toEqual(["invoice_paid", "one"]);
		// A retry of the refused event is a duplicate of nothing, and is
		// refused again.
		expect(await send([undeclared])).toMatchObject({
			accepted: 0,
			duplicates: 0,
			refused: { undeclared_event: 1 },
		});
		// A retry of a stored event is a duplicate only, whatever it carries now.
		expect(
			await send([{ ...declared, name: "refund", properties: { x: 1 } }]),
		).toMatchObject({
			accepted: 0,
			duplicates: 1,
			refused: { undeclared_event: 0, event_name_cap: 0 },
			properties_removed: { undeclared_property: 0 },
		});
		expect(await drops.flush()).toBe(true);
		const read = async (site: Site) => {
			const res = await get(port, `/v1/sites/${site.id}/drops`, {
				headers: session.headers,
			});
			expect(res.status).toBe(200);
			return JSON.parse(res.body.toString());
		};
		const counts = (body: { reasons: { reason: string; count: number }[] }) =>
			Object.fromEntries(body.reasons.map((row) => [row.reason, row.count]));
		expect(counts(await read(strict))).toEqual({
			undeclared_event: 2,
			undeclared_property: 1,
			property_type: 1,
		});
		expect(counts(await read(open))).toEqual({
			event_name_cap: 1,
			property_key_cap: 1,
		});
	});

	it("stores a refused event once the plan declares it, with the same key", async () => {
		const late = serverEvent(strict, "late", { amount: 1 });
		expect(await send([late])).toMatchObject({
			accepted: 0,
			refused: { undeclared_event: 1 },
		});
		await planStore.replace(
			strict.id,
			normalizeTrackingPlan({
				events: {
					...PLAN.events,
					late: {
						description: "Something that came late.",
						properties: {
							amount: { type: "number", description: "An amount." },
						},
					},
				},
			}),
		);
		await plans.reload(strict.id);
		expect(await send([late])).toMatchObject({
			accepted: 1,
			duplicates: 0,
			refused: { undeclared_event: 0 },
		});
		expect(await keysHeld(strict, [late.idempotency_key])).toEqual([
			late.idempotency_key,
		]);
	});
});

describe("a property named __proto__ in a server event (#176)", () => {
	/** Properties with an own key `__proto__`, as a request body makes them. */
	const withProto = (rest: string, value = '"x"') =>
		JSON.parse(`{"__proto__":${value}${rest === "" ? "" : `,${rest}`}}`);

	it("is removed from the stored event, which keeps the rest, takes no place under the cap, and is counted in the answer and the drop counters", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const reserved = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended", max_property_keys: 1 },
			slug: "reserved",
			name: "reserved",
			hostnames: ["reserved.test"],
		});
		const answer = await send([
			serverEvent(reserved, "invoice_paid", withProto('"amount":3')),
			serverEvent(reserved, "refund", withProto("", '{"polluted":1}')),
		]);
		expect(answer).toEqual({
			accepted: 2,
			duplicates: 0,
			dropped: 0,
			refused: { undeclared_event: 0, event_name_cap: 0 },
			properties_removed: {
				undeclared_property: 0,
				property_type: 0,
				property_key_cap: 0,
				property_key_reserved: 2,
			},
		});
		expect(await rows(reserved)).toEqual([
			{ name: "invoice_paid", properties: { amount: 3 } },
			{ name: "refund", properties: {} },
		]);
		const held = await scratch().pool.query(
			"select count(*)::int as n from events where site_id = $1 and properties ? '__proto__'",
			[reserved.id],
		);
		expect(held.rows[0].n).toBe(0);
		const keys = await scratch().pool.query(
			"select key from property_keys where site_id = $1 order by key",
			[reserved.id],
		);
		expect(keys.rows.map((row) => row.key)).toEqual(["amount"]);
		// On a site in strict mode it is the reserved key, never undeclared.
		expect(
			await send([
				serverEvent(strict, "invoice_paid", withProto('"amount":4')),
			]),
		).toMatchObject({
			accepted: 1,
			properties_removed: {
				undeclared_property: 0,
				property_key_reserved: 1,
			},
		});
		expect(await drops.flush()).toBe(true);
		const res = await get(port, `/v1/sites/${reserved.id}/drops`, {
			headers: session.headers,
		});
		expect(res.status).toBe(200);
		expect(JSON.parse(res.body.toString())).toMatchObject({
			total: 2,
			reasons: [{ reason: "property_key_reserved", count: 2 }],
		});
	});
});
