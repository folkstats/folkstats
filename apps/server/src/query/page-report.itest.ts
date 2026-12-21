import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../app.js";
import { loadCountries } from "../country.js";
import { runMigrations } from "../db/migrate.js";
import { reduceAgent } from "../device.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import { serveApp, testKey, testOptions } from "../test-helpers.js";
import { type Ev, eventsOf, SESSIONS } from "../testing/query-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";

const now = () => new Date("2026-11-02T04:59:59Z");
function syntheticCountries() {
	const directory = mkdtempSync(resolve(tmpdir(), "page-report-"));
	try {
		const file = resolve(directory, "dbip-country-lite-2026-11.csv");
		writeFileSync(
			file,
			[
				"1.0.0.0,1.0.0.255,SE",
				"8.8.8.8,8.8.8.8,US",
				"2001:4860::1,2001:4860::ffff,FR",
			].join("\n"),
		);
		const countries = loadCountries(file, now());
		if (!countries) throw new Error("Missing synthetic country data.");
		return countries;
	} finally {
		rmSync(directory, { recursive: true });
	}
}
const desktop =
	"Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const mobile =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const tablet =
	"Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1";
const scratch = useScratchDatabase();
const root = resolve(import.meta.dirname, "../../../..");

it("serves only owned page aggregates over both HTTP hops, around New York midnight and the 25-hour day", async () => {
	const { pool } = scratch();
	const countries = syntheticCountries();
	await runMigrations({ pool, directory: resolve(root, "db/migrations") });
	const sites = new PgSiteStore(pool);
	const store = new PgEventStore(pool);
	const keys = new PgKeyStore(pool);
	const site = await sites.create({
		slug: "reports",
		name: "Reports",
		hostnames: ["profiles.test"],
		baseCurrency: "USD",
		timeZone: "America/New_York",
		settings: {},
	});
	const planStore = new PgTrackingPlanStore(pool);
	const textField = { type: "string" as const, description: "Public code." };
	await planStore.replace(site.id, {
		page_properties: { page_id: textField },
		events: {
			outbound_click: {
				description: "Clicked",
				properties: {
					page_id: textField,
					link_id: textField,
					link_type: textField,
				},
			},
		},
	});
	const { key } = await testKey(keys, { scopes: ["read"], siteId: site.id });
	await store.ensurePartitions(new Date("2026-10-01"), new Date("2026-12-01"));
	const template = SESSIONS[0]?.source;
	if (!template) throw new Error("Missing session fixture.");
	const start = "2026-10-26T04:00:00Z";
	const last = "2026-11-02T04:59:58Z";
	let n = 0;
	async function visit(
		visitor: number,
		source: string,
		page: string,
		path: string,
		at: string,
		links: string[] = [],
	) {
		if (!template) throw new Error("Missing session fixture.");
		const props = { page_id: page };
		const events: Ev[] = [{ type: "pageview", at, path, props }];
		for (const id of links)
			events.push({
				type: "event",
				at,
				path,
				name: "outbound_click",
				props: {
					...props,
					link_id: id,
					link_type: id === "l_01" || id === "l_03" ? "primary" : "secondary",
				},
			});
		events.push({
			type: "event",
			at,
			path,
			name: "unrelated",
			props: { ...props, link_id: "l_01" },
		});
		const batch = eventsOf(site, {
			site: "A",
			n: ++n,
			visitor,
			source: { ...template, source, landingPage: path },
			events,
		});
		const moss = page === "p_02";
		for (const { session } of batch) {
			if (!session) continue;
			session.country = countries.lookup(
				moss ? "8.8.8.8" : visitor <= 2 ? "2001:4860::1" : "1.0.0.1",
			);
			session.agent = reduceAgent(
				moss ? tablet : visitor <= 2 ? mobile : desktop,
			);
		}
		await store.insertBatch(batch);
	}
	const old = "/profiles/fern";
	const renamed = "/profiles/fern-renamed";
	await visit(9, "earlier", "p_01", old, "2026-10-26T03:59:59Z");
	await visit(1, "alpha", "p_01", old, start, [
		"l_01",
		"l_01",
		"l_02",
		"l_03",
		"l_99",
	]);
	await visit(2, "bravo", "p_01", old, start, ["l_01"]);
	await visit(2, "bravo", "p_01", renamed, start);
	for (const [i, label] of ["charlie", "delta", "echo", "foxtrot"].entries())
		await visit(i + 3, label, "p_01", renamed, last);
	await visit(7, "later", "p_01", renamed, "2026-11-02T05:00:00Z");
	// Same daily visitor on both resources. Without filtering first this
	// private source would outrank every one of Fern's labels.
	for (const id of [1, 11, 12])
		await visit(id, "private-source", "p_02", "/profiles/moss", start, [
			"l_03",
			"l_01",
		]);
	// One session opens on Moss, clicks there and then views Fern.
	// Both resources inherit the source, only Moss gets the click.
	const mossPath = "/profiles/moss";
	const shared = "2026-10-01T12:00:00Z";
	const sharedEvents: Ev[] = [
		{
			type: "pageview",
			at: shared,
			path: mossPath,
			props: { page_id: "p_02" },
		},
		{
			type: "event",
			at: "2026-10-01T12:01:00Z",
			path: mossPath,
			name: "outbound_click",
			props: { page_id: "p_02", link_id: "l_03", link_type: "primary" },
		},
		{
			type: "pageview",
			at: "2026-10-01T12:02:00Z",
			path: old,
			props: { page_id: "p_01" },
		},
	];
	for (const kind of ["person", "agent"] as const) {
		const batch = eventsOf(site, {
			site: "A",
			n: ++n,
			visitor: kind === "agent" ? 32 : 31,
			source: {
				...template,
				landingPage: mossPath,
				source: kind === "agent" ? "agent-source" : "site-newsletter",
			},
			events: sharedEvents,
		});
		for (const event of batch) if (event.session) event.session.kind = kind;
		await store.insertBatch(batch);
	}
	const api = await serveApp(
		createApp(
			testOptions({
				planStore,
				store,
				sites,
				keys,
				now,
				countryMonth: countries.month,
				dashboardOrigin: "http://127.0.0.1:9",
			}),
		),
	);
	try {
		const example = resolve(root, "examples/page-report/app.mjs");
		const { startApp } = await import(example);
		const password = randomUUID();
		const mossPassword = randomUUID();
		const app = await startApp({
			origin: `http://127.0.0.1:${api.port}`,
			key,
			siteId: site.id,
			passwords: new Map([
				["fern", password],
				["moss", mossPassword],
			]),
		});
		try {
			const get = async (query: string, moss = false) => {
				const response = await fetch(
					`${app.origin}/reports/${moss ? "p_02" : "p_01"}?${query}`,
					{
						headers: {
							accept: "application/json",
							authorization: `Basic ${Buffer.from(moss ? `moss:${mossPassword}` : `fern:${password}`).toString("base64")}`,
						},
					},
				);
				const text = await response.text();
				expect(
					text.includes(key) ||
						(!moss && text.includes("private-source")) ||
						(!moss && text.includes("Moss journal")) ||
						text.includes("l_99") ||
						text.includes("agent-source") ||
						text.includes(mossPath),
				).toBe(false);
				return JSON.parse(text);
			};
			const crossed = "from=2026-10-01&to=2026-10-01";
			const common = {
				status: "ok",
				views: 1,
				visitors: 1,
				sources: { rows: [{ label: "site-newsletter", visitors: 1 }] },
			};
			expect(await get(crossed)).toMatchObject({
				...common,
				clicks: { clicks: 0, clickers: 0 },
				links: { rows: [] },
			});
			expect(await get(crossed, true)).toMatchObject({
				...common,
				clicks: { clicks: 1, clickers: 1 },
				links: { rows: [{ label: "Moss journal", clicks: 1, clickers: 1 }] },
			});
			expect(await get("range=7d", true)).toMatchObject({
				status: "ok",
				visitors: 3,
				views: 3,
				devices: { rows: [{ label: "tablet", visitors: 3 }] },
				countries: { rows: [{ label: "US", visitors: 3 }] },
				clicks: { clicks: 3, clickers: 3 },
				links: { rows: [{ label: "Moss journal", clicks: 3, clickers: 3 }] },
			});
			const week = await get("range=7d");
			expect(week).toMatchObject({
				from: "2026-10-26",
				to: "2026-11-01",
				zone: "America/New_York",
				visitors: 6,
				views: 7,
				clicks: { status: "ok", clicks: 4, clickers: 2 },
				links: {
					status: "ok",
					rows: [
						{ label: "Main profile", clicks: 3, clickers: 2 },
						{ label: "Booking", clicks: 1, clickers: 1 },
					],
				},
				sources: { status: "ok", more: true },
			});
			expect(week.status).toBe("ok");
			expect(week.devices).toEqual({
				status: "ok",
				more: false,
				rows: [
					{ label: "desktop", visitors: 4 },
					{ label: "mobile", visitors: 2 },
				],
			});
			expect(week.countries).toEqual({
				status: "ok",
				lookup: "current",
				more: false,
				rows: [
					{ label: "SE", visitors: 4 },
					{ label: "FR", visitors: 2 },
				],
			});
			expect(week.sources.rows).toHaveLength(5);
			expect(week.sources.rows[0]).toEqual({ label: "alpha", visitors: 1 });
			expect((await get("range=7d&sources=2")).sources.rows).toEqual([
				{ label: "foxtrot", visitors: 1 },
			]);
			expect(week.daily).toHaveLength(7);
			expect(week.daily[0]).toEqual({
				day: "2026-10-26",
				visitors: 2,
				views: 3,
			});
			expect(week.daily[6]).toEqual({
				day: "2026-11-01",
				visitors: 4,
				views: 4,
			});
			const month = await get("range=30d");
			expect(month.daily).toHaveLength(30);
			expect(month).toMatchObject({
				from: "2026-10-03",
				visitors: 7,
				views: 8,
			});
			expect(await get("from=2026-11-01&to=2026-11-01")).toMatchObject({
				visitors: 4,
				views: 4,
				clicks: { clicks: 0, clickers: 0 },
			});
			expect(await get("from=2026-10-05&to=2026-10-06")).toMatchObject({
				visitors: 0,
				views: 0,
				links: { rows: [] },
			});
		} finally {
			await app.close();
		}
	} finally {
		await api.close();
	}
});
