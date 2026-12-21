import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
	configFileSchema,
	normalizeTrackingPlan,
	type TrackingPlanInput,
} from "@folkstats/core";
import { init, page } from "@folkstats/web/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createDropCounter } from "../drops.js";
import { createEventBuffer } from "../event-buffer.js";
import { PgDropStore } from "../store/pg-drop-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createTrackingPlans } from "../tracking-plans.js";

const scratch = useScratchDatabase();

const byPage = {
	dimension: "event_property",
	property_key: "page_id",
	operator: "eq",
	value: "p_01",
};
async function exercise(
	slug: string,
	metric: "events" | "pageviews",
	plan: TrackingPlanInput,
	payloads: (siteKey: string) => string[],
) {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	const site = await sites.create({
		name: "Profiles",
		slug,
		hostnames: [`${slug}.test`],
		baseCurrency: "USD",
		timeZone: "UTC",
		settings: { analytics_mode: "extended", strict: true },
	});
	const planStore = new PgTrackingPlanStore(pool);
	await planStore.replace(site.id, normalizeTrackingPlan(plan));
	const { logger } = captureLogger();
	const plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	const owners = new PgOwnerStore(pool);
	const owner = await ownerSession(owners);
	const store = new PgEventStore(pool);
	const sink = createEventBuffer({ store, logger });
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	const now = () => new Date("2026-10-25T13:00:00Z");
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			store,
			sink,
			owners,
			plans,
			planStore,
			drops,
			dropStore,
			logger,
			now,
		}),
	);
	const server = await serveApp(app);
	onTestFinished(async () => {
		vi.useRealTimers();
		await server.close();
		await sink.drain();
		await drops.drain();
	});
	const packets = payloads(site.siteKey);
	// Ingest reads the wall clock directly. Keep all visits on the
	// same UTC day, including when the test straddles midnight.
	vi.useFakeTimers({ toFake: ["Date"], now: now() });
	for (const [i, body] of packets.entries()) {
		const reply = await get(server.port, "/api/event", {
			method: "POST",
			headers: {
				"user-agent": BROWSER_USER_AGENT + (i === 2 ? " Second/1" : ""),
				"content-type": "text/plain",
				"content-length": String(Buffer.byteLength(body)),
			},
			body,
		});
		expect(reply.status).toBe(202);
	}
	await sink.flush();
	await drops.flush();
	const read = async (filters: unknown[], group = false) => {
		const body = JSON.stringify({
			range: { from: "2026-10-25", to: "2026-10-25" },
			metrics: [metric, "visitors"],
			filters,
			...(group
				? { dimension: "event_property", property_key: "link_id" }
				: {}),
		});
		const res = await get(
			server.port,
			`/v1/sites/${site.id}/query/${group ? "breakdown" : "totals"}`,
			{
				method: "POST",
				headers: {
					...owner.headers,
					"content-type": "application/json",
					"content-length": String(Buffer.byteLength(body)),
				},
				body,
			},
		);
		expect(res.status).toBe(200);
		return JSON.parse(res.body.toString());
	};
	return { read, pool, site };
}

it("queries the SDK's stable page ID across a rename after strict cleaning (#389)", async () => {
	const { read, pool, site } = await exercise(
		"views",
		"pageviews",
		{
			page_properties: {
				page_id: { type: "string", description: "Stable public page ID" },
				featured: { type: "boolean", description: "Highlighted page" },
			},
		},
		(siteKey) => {
			// Record only the transport. Run the module's actual cleaning and serialization.
			const packets: string[] = [];
			const location = new URL("https://views.test/profiles/fern");
			vi.stubGlobal("window", {});
			vi.stubGlobal("document", { referrer: "" });
			vi.stubGlobal("location", location);
			vi.stubGlobal("navigator", {
				sendBeacon: (_: string, body: string) => {
					packets.push(body);
					return true;
				},
			});
			try {
				init({ site: siteKey, manual: true });
				page({ page_id: "p_01", featured: "yes", unknown: true });
				location.pathname = "/profiles/fern-renamed";
				page({ page_id: "p_01" });
				page({ page_id: "p_01" });
				location.pathname = "/profiles/moss";
				page({ page_id: "p_02" });
			} finally {
				vi.unstubAllGlobals();
			}
			expect(packets).toHaveLength(4);
			return packets;
		},
	);
	expect((await read([byPage])).metrics).toEqual({
		visitors: 2,
		pageviews: 3,
	});
	expect((await read([{ ...byPage, value: "p_02" }])).metrics).toEqual({
		visitors: 1,
		pageviews: 1,
	});
	expect(
		(
			await pool.query(
				"select properties from events where site_id=$1 order by id",
				[site.id],
			)
		).rows.map((r) => r.properties),
	).toEqual(["p_01", "p_01", "p_01", "p_02"].map((page_id) => ({ page_id })));
	expect(
		(
			await pool.query(
				"select reason,count::int from ingest_drops where site_id=$1 order by reason",
				[site.id],
			)
		).rows,
	).toEqual([
		{ reason: "property_type", count: 1 },
		{ reason: "undeclared_property", count: 1 },
	]);
});

it("counts activations and distinct clickers per placement and once across the page (#391)", async () => {
	const config = configFileSchema.parse(
		JSON.parse(
			await readFile(
				resolve(
					import.meta.dirname,
					"../../../../packages/web/example/metrics.config.json",
				),
				"utf8",
			),
		),
	);
	const plan = config.tracking_plan;
	const click = plan?.events?.outbound_click;
	if (!plan?.strict || !click)
		throw new Error("Missing strict outbound_click declaration");
	const { read, pool, site } = await exercise(
		"profiles",
		"events",
		{ ...plan, events: { ...plan.events, other: click } },
		(site) => {
			const activate = (
				link_id = "l_01",
				page_id = "p_01",
				name = "outbound_click",
			) =>
				JSON.stringify({
					site,
					type: "event",
					consent: true,
					name,
					url: "https://profiles.test/profiles/fern",
					properties: {
						page_id,
						link_id,
						link_type: link_id === "l_01" ? "primary" : "secondary",
					},
				});
			// The third packet uses a different daily visitor. The first visitor
			// also follows the second placement. Last two are filter controls.
			return [
				activate(),
				activate(),
				activate(),
				activate("l_02"),
				activate("l_01", "p_02"),
				activate("l_01", "p_01", "other"),
			];
		},
	);
	const filters = [
		{ dimension: "event_name", operator: "eq", value: "outbound_click" },
		byPage,
	];
	expect((await read(filters, true)).rows).toMatchObject([
		{ value: "l_01", metrics: { events: 3, visitors: 2 } },
		{ value: "l_02", metrics: { events: 1, visitors: 1 } },
	]);
	expect((await read(filters)).metrics).toEqual({ events: 4, visitors: 2 });
	expect((await read([byPage])).metrics.events).toBe(5);
	expect((await read([filters[0]])).metrics.events).toBe(5);
	expect(
		(
			await pool.query(
				"select distinct properties->>'link_type' as placement from events where site_id=$1 order by placement",
				[site.id],
			)
		).rows,
	).toEqual([{ placement: "primary" }, { placement: "secondary" }]);
});
