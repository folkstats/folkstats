import { resolve } from "node:path";
import { type DropReason, normalizeTrackingPlan } from "@folkstats/core";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import type { DropSink } from "../drops.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
	writeThrough,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createTrackingPlans } from "../tracking-plans.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgOwnerStore } from "./pg-owner-store.js";
import { PgSiteStore } from "./pg-site-store.js";
import { PgTrackingPlanStore } from "./pg-tracking-plan-store.js";
import type { Site } from "./site-store.js";

/**
 * The tracking plans on Postgres (#192, migration 0018): the constraints and
 * the cascades of the two tables, a plan replaced whole, the rules ingest
 * reads, and a change through the route that reaches ingest without a
 * restart.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
let sites: PgSiteStore;
let plans: PgTrackingPlanStore;
let strict: Site;
let loose: Site;

const PLAN = normalizeTrackingPlan({
	page_properties: {
		section: { type: "string", description: "The part of the site." },
	},
	events: {
		signup: {
			description: "A person finished signing up.",
			conversion: true,
			properties: {
				plan: { type: "string", description: "The plan." },
				seats: { type: "number", description: "The seats." },
			},
		},
		"checkout started": { description: "A person opened the checkout." },
		// A computed key is an own key, as JSON.parse makes it.
		["__proto__"]: { description: "A name like any other." },
	},
});

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	plans = new PgTrackingPlanStore(scratch().pool);
	strict = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { strict: true },
		slug: "strict",
		name: "Strict",
		hostnames: ["strict.test"],
	});
	loose = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
		slug: "loose",
		name: "Loose",
		hostnames: ["loose.test"],
	});
});

const query = (text: string, values: unknown[] = []) =>
	scratch().pool.query(text, values);

describe("the tracking plan tables (#192)", () => {
	it("refuses a type that is not one of three, a description out of bounds, a long key and a name with a control character", async () => {
		for (const [text, values] of [
			[
				"insert into tracking_plan_events (site_id, name, description) values ($1, $2, $3)",
				[strict.id, "a\u0001b", "A."],
			],
			[
				"insert into tracking_plan_events (site_id, name, description) values ($1, $2, $3)",
				[strict.id, "x".repeat(121), "A."],
			],
			[
				"insert into tracking_plan_events (site_id, name, description) values ($1, $2, $3)",
				[strict.id, "ok", ""],
			],
			[
				"insert into tracking_plan_events (site_id, name, description) values ($1, $2, $3)",
				[strict.id, "ok", "x".repeat(501)],
			],
			[
				"insert into tracking_plan_properties (site_id, event_name, key, type, description) values ($1, null, $2, $3, $4)",
				[strict.id, "k", "date", "A."],
			],
			[
				"insert into tracking_plan_properties (site_id, event_name, key, type, description) values ($1, null, $2, $3, $4)",
				[strict.id, "k".repeat(65), "string", "A."],
			],
			// A property of an event the plan does not hold.
			[
				"insert into tracking_plan_properties (site_id, event_name, key, type, description) values ($1, $2, $3, $4, $5)",
				[strict.id, "nothing", "k", "string", "A."],
			],
		] as const) {
			await expect(query(text, [...values]), text).rejects.toThrow();
		}
	});

	it("holds each key once for an event and once for page views", async () => {
		await query(
			"insert into tracking_plan_properties (site_id, event_name, key, type, description) values ($1, null, 'k', 'string', 'A.')",
			[loose.id],
		);
		await expect(
			query(
				"insert into tracking_plan_properties (site_id, event_name, key, type, description) values ($1, null, 'k', 'number', 'B.')",
				[loose.id],
			),
		).rejects.toThrow(/tracking_plan_properties_key/);
		await query("delete from tracking_plan_properties where site_id = $1", [
			loose.id,
		]);
	});

	it("goes with its site, and an event's properties go with the event", async () => {
		const doomed = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
			slug: "doomed",
			name: "Doomed",
			hostnames: ["doomed.test"],
		});
		expect(await plans.replace(doomed.id, PLAN)).toBe(true);
		await query(
			"delete from tracking_plan_events where site_id = $1 and name = 'signup'",
			[doomed.id],
		);
		const left = await query(
			"select count(*)::int as n from tracking_plan_properties where site_id = $1",
			[doomed.id],
		);
		// The page property stays. The event's two went with it.
		expect(left.rows[0].n).toBe(1);
		await query("delete from sites where id = $1", [doomed.id]);
		for (const table of ["tracking_plan_events", "tracking_plan_properties"]) {
			const rows = await query(
				`select count(*)::int as n from ${table} where site_id = $1`,
				[doomed.id],
			);
			expect(rows.rows[0].n, table).toBe(0);
		}
	});
});

describe("the tracking plan store (#192)", () => {
	it("replaces a plan whole and reads it back in its normal form", async () => {
		expect(await plans.get(strict.id)).toEqual({
			page_properties: {},
			events: {},
		});
		expect(await plans.replace(strict.id, PLAN)).toBe(true);
		const read = await plans.get(strict.id);
		expect(JSON.stringify(read)).toBe(JSON.stringify(PLAN));
		expect(Object.keys(read.events)).toEqual([
			"__proto__",
			"checkout started",
			"signup",
		]);
		const smaller = normalizeTrackingPlan({
			events: { signup: { description: "Only this." } },
		});
		expect(await plans.replace(strict.id, smaller)).toBe(true);
		expect(await plans.get(strict.id)).toEqual(smaller);
		expect(await plans.replace(strict.id, PLAN)).toBe(true);
	});

	it("allows only one first writer when two wait on the same empty site (#41)", async () => {
		const site = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" },
			slug: "race",
			name: "Race",
			hostnames: ["race.test"],
		});
		const event = normalizeTrackingPlan({
			events: { signup: { description: "Joined." } },
		});
		const page = normalizeTrackingPlan({
			page_properties: PLAN.page_properties,
		});
		// Make both writers wait so a check before the lock would see an empty plan twice.
		const client = await scratch().pool.connect();
		try {
			await client.query("begin");
			await client.query("select id from sites where id = $1 for update", [
				site.id,
			]);
			const writing = Promise.all([
				plans.replace(site.id, event, true),
				plans.replace(site.id, page, true),
			]);
			const waiting = async () => {
				const result = await query(
					"select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
				);
				return result.rows[0].n;
			};
			await expect.poll(waiting, { timeout: 5000 }).toBe(2);
			await client.query("commit");
			const results = await writing;
			expect(results).toEqual(expect.arrayContaining([true, "conflict"]));
			expect(await plans.get(site.id)).toEqual(
				results[0] === true ? event : page,
			);
			// Cover both possible winners independently of lock order.
			for (const saved of [event, page]) {
				expect(await plans.replace(site.id, saved)).toBe(true);
				expect(await plans.replace(site.id, PLAN, true)).toBe("conflict");
				expect(await plans.get(site.id)).toEqual(saved);
			}
		} finally {
			client.release(true);
			await query("delete from sites where id = $1", [site.id]);
		}
	});

	it("writes nothing for a site that does not exist", async () => {
		expect(
			await plans.replace("00000000-0000-4000-8000-0000000000ff", PLAN),
		).toBe(false);
	});

	it("reads the rules of the sites in strict mode only, with names, keys and types", async () => {
		await plans.replace(loose.id, PLAN);
		const all = await plans.strictRules();
		expect([...all.keys()]).toEqual([strict.id]);
		const rules = all.get(strict.id);
		expect(rules?.pageProperties).toEqual(new Map([["section", "string"]]));
		expect(rules?.events.get("signup")).toEqual(
			new Map([
				["plan", "string"],
				["seats", "number"],
			]),
		);
		expect(rules?.events.get("checkout started")).toEqual(new Map());
		expect((await plans.strictRules(loose.id)).size).toBe(0);
		expect((await plans.strictRules(strict.id)).size).toBe(1);
		// A site in strict mode with no plan has empty rules.
		await sites.update(loose.id, { settings: { strict: true } });
		await plans.replace(loose.id, normalizeTrackingPlan({}));
		const empty = (await plans.strictRules(loose.id)).get(loose.id);
		expect(empty?.events.size).toBe(0);
		expect(empty?.pageProperties.size).toBe(0);
		await sites.update(loose.id, { settings: { strict: false } });
	});

	it("reads the names and keys every plan declares, strict or not, by site (#180)", async () => {
		await plans.replace(strict.id, PLAN);
		await plans.replace(loose.id, PLAN);
		const all = await plans.declaredNames();
		expect([...all.keys()].sort()).toEqual([strict.id, loose.id].sort());
		const declared = all.get(loose.id);
		expect([...(declared?.names ?? [])].sort()).toEqual(
			["__proto__", "checkout started", "signup"].sort(),
		);
		expect([...(declared?.keys ?? [])].sort()).toEqual([
			"plan",
			"seats",
			"section",
		]);
		expect([...(await plans.declaredNames(loose.id)).keys()]).toEqual([
			loose.id,
		]);
		await plans.replace(loose.id, normalizeTrackingPlan({}));
		expect((await plans.declaredNames(loose.id)).size).toBe(0);
	});
});

describe("a change through the routes reaches ingest without a restart (#192)", () => {
	it("drops, removes and stores by the plan the route wrote last, on Postgres", async () => {
		const pool = scratch().pool;
		const owners = new PgOwnerStore(pool);
		const store = new PgEventStore(pool);
		const sink = writeThrough(store);
		await plans.replace(loose.id, PLAN);
		const live = createTrackingPlans({
			store: plans,
			logger: captureLogger().logger,
		});
		await live.reload();
		const notes: [string | null, DropReason][] = [];
		const drops: DropSink = {
			note: (siteId, reason) => notes.push([siteId, reason]),
		};
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sink,
				sites,
				owners,
				drops,
				plans: live,
				planStore: plans,
			}),
		);
		const owner = await ownerSession(owners);
		const json = { ...owner.headers, "content-type": "application/json" };
		// Each send waits for its write, so the rows are in the order sent and
		// the read below sees the last of them (#231).
		const send = async (body: unknown) => {
			const res = await requestFromPeer(app, "198.51.100.7", "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
				},
				body: JSON.stringify({ site: loose.siteKey, ...(body as object) }),
			});
			await sink.settled();
			return res;
		};
		// Not in strict mode, the plan describes and nothing is dropped.
		await send({ type: "event", name: "other" });
		expect(notes).toEqual([]);
		const on = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${loose.id}`,
			{
				method: "PATCH",
				headers: json,
				body: JSON.stringify({ settings: { strict: true } }),
			},
		);
		expect(on.status).toBe(200);
		await send({ type: "event", name: "other" });
		await send({
			type: "event",
			name: "signup",
			properties: { plan: "pro", seats: "3", extra: 1 },
		});
		expect(notes).toEqual([
			[loose.id, "undeclared_event"],
			[loose.id, "undeclared_property"],
			[loose.id, "property_type"],
		]);
		const put = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${loose.id}/tracking-plan`,
			{
				method: "PUT",
				headers: json,
				body: JSON.stringify({
					events: { other: { description: "Now declared." } },
				}),
			},
		);
		expect(put.status).toBe(200);
		await send({ type: "event", name: "other" });
		await send({ type: "event", name: "signup" });
		expect(notes.slice(3)).toEqual([[loose.id, "undeclared_event"]]);
		const stored = await pool.query(
			"select name, properties from events where site_id = $1 order by received_at, id",
			[loose.id],
		);
		expect(stored.rows).toEqual([
			{ name: "other", properties: {} },
			{ name: "signup", properties: { plan: "pro" } },
			{ name: "other", properties: {} },
		]);
		await sites.update(loose.id, { settings: { strict: false } });
	});
});
