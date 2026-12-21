import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { useScratchDatabase } from "./testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const zone = "Europe/Oslo";
const date = "2026-03-29";
const now = new Date("2026-10-25T23:15:00Z");
const base = {
	day: date,
	time_zone: zone,
	currency: "USD",
	sales: 2,
	refunds: 1,
	gross_minor: 999,
	refunded_minor: 1500,
	revision: 1,
};
const window = "?from=2026-03-28&to=2026-03-30";
type Headers = Record<string, string>;
let a: Site,
	b: Site,
	extended: Site,
	owner: Headers,
	read: Headers,
	write: Headers,
	other: Headers,
	manage: Headers,
	app: ReturnType<typeof createApp>;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool);
	const make = (slug: string, ext = false) =>
		sites.create({
			slug,
			name: slug,
			timeZone: zone,
			baseCurrency: "USD",
			hostnames: [`${slug}.test`],
			settings: { analytics_mode: ext ? "extended" : "privacy" },
		});
	a = await make("first");
	b = await make("other");
	extended = await make("full", true);
	owner = (await ownerSession(owners)).headers;
	read = (await testKey(keys, { siteId: a.id, scopes: ["read"] })).headers;
	write = (await testKey(keys, { siteId: a.id, scopes: ["revenue"] })).headers;
	manage = (await testKey(keys, { siteId: a.id, scopes: ["manage", "ingest"] }))
		.headers;
	other = (await testKey(keys, { siteId: b.id, scopes: ["read", "revenue"] }))
		.headers;
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			logger,
			revenue: new PgRevenueStore(pool),
			dailySales: { read: pool, write: pool },
			now: () => now,
		}),
	);
});
function call(site: Site, headers: Headers, input?: unknown, q = "") {
	return requestFromPeer(
		app,
		"127.0.0.1",
		`/v1/sites/${site.id}/daily-sales${q}`,
		{
			method: input === undefined ? "GET" : "PUT",
			headers: { "content-type": "application/json", ...headers },
			...(input === undefined
				? {}
				: { body: typeof input === "string" ? input : JSON.stringify(input) }),
		},
	);
}
const get = (site: Site, key: Headers, q = window) =>
	call(site, key, undefined, q);
async function ok(r: Promise<Response>) {
	const res = await r;
	expect(res.status).toBe(200);
	return (await res.json()) as { currencies: { currency: string }[] };
}
it("takes only one complete revision per site, day and currency and reports gaps and zero separately (#406)", async () => {
	expect(await ok(call(a, write, base))).toEqual({ outcome: "stored" });
	expect(await ok(call(a, write, base))).toEqual({ outcome: "duplicate" });
	expect(await ok(call(b, other, { ...base, gross_minor: 3000 }))).toEqual({
		outcome: "stored",
	});
	const correction = { ...base, gross_minor: 1200, revision: 2 };
	for (const patch of [{ gross_minor: 1001 }, { revision: 3 }])
		expect((await call(a, write, { ...base, ...patch })).status).toBe(409);
	expect(await ok(call(a, write, correction))).toEqual({ outcome: "replaced" });
	expect(await ok(call(a, write, correction))).toEqual({
		outcome: "duplicate",
	});
	expect((await call(a, write, base)).status).toBe(409);
	const yen = { ...base, currency: "JPY", refunds: 0, refunded_minor: 0 };
	const zero = {
		...base,
		day: "2026-03-30",
		sales: 0,
		refunds: 0,
		gross_minor: 0,
		refunded_minor: 0,
	};
	await ok(call(a, owner, zero));
	await ok(call(a, write, yen));
	const row = ({ time_zone, currency, ...data }: typeof base) => ({
		...data,
		net_minor: data.gross_minor - data.refunded_minor,
	});
	expect(await ok(get(a, read))).toEqual({
		source: "site",
		time_zone: zone,
		from: "2026-03-28",
		to: "2026-03-30",
		days: 3,
		open_days: 0,
		currencies: [
			{
				currency: "JPY",
				minor_unit_digits: 0,
				reported_days: 1,
				other_zone_days: [],
				sales: 2,
				refunds: 0,
				gross_minor: 999,
				refunded_minor: 0,
				net_minor: 999,
				rows: [row(yen)],
			},
			{
				currency: "USD",
				minor_unit_digits: 2,
				reported_days: 2,
				other_zone_days: [],
				sales: 2,
				refunds: 1,
				gross_minor: 1200,
				refunded_minor: 1500,
				net_minor: -300,
				rows: [row(correction), row(zero)],
			},
		],
	});
	expect((await ok(get(b, other))).currencies).toMatchObject([
		{ net_minor: 1500, reported_days: 1 },
	]);
	for (const table of [
		"revenue_events",
		"customers",
		"identity_links",
		"sessions",
		"shared_visitors",
		"user_traits",
		"revenue_payment_links",
		"revenue_held_refunds",
	]) {
		expect(
			(await scratch().pool.query(`select count(*)::int as n from ${table}`))
				.rows[0].n,
			table,
		).toBe(0);
	}
});
it("requires the correct scopes, site and mode and leaves Extended transactions intact (#406)", async () => {
	for (const h of [read, manage])
		expect((await call(a, h, base)).status).toBe(403);
	expect((await get(a, write)).status).toBe(403);
	expect((await get(a, {})).status).toBe(401);
	expect((await call(a, {}, base)).status).toBe(401);
	expect((await call(b, write, base)).status).toBe(404);
	expect((await get(b, read)).status).toBe(404);
	expect((await call(extended, owner, base)).status).toBe(403);
	expect((await get(extended, owner)).status).toBe(403);
	const payment = {
		provider: "test",
		provider_object_id: "synthetic",
		type: "payment",
		amount_minor: 1100,
		currency: "USD",
		livemode: true,
		occurred_at: now.toISOString(),
	};
	const pay = (site: Site) =>
		requestFromPeer(app, "127.0.0.1", "/v1/revenue", {
			method: "POST",
			headers: { ...owner, "content-type": "application/json" },
			body: JSON.stringify({ ...payment, site: site.siteKey }),
		});
	expect((await pay(a)).status).toBe(403);
	expect((await pay(extended)).status).toBe(200);
	expect(
		(await scratch().pool.query("select site_id from revenue_events")).rows,
	).toEqual([{ site_id: extended.id }]);
});
it("limits exact fields and integers, rejects concealed keys and keeps bodies out of logs (#406)", async () => {
	const canary = randomUUID();
	const raw = JSON.stringify({ ...base, currency: "EUR" });
	for (const extra of [
		{ item: canary },
		{ provider_event: { data: canary } },
		{ metadata: {} },
		{ customer_id: canary },
		{ session_id: canary },
		{ user_id: canary },
		{ rows: [base] },
		{ day: "2026-02-31" },
		{ day: "2026-10-26" },
		{ day: "2026-10-27" },
		{ time_zone: "UTC" },
		{ sales: 1.2 },
		{ gross_minor: -1 },
		{ refunded_minor: 1e13 },
		{ sales: 1e8 },
		{ revision: 0 },
		{ sales: 0 },
		{ refunds: 0 },
		{ currency: "XXX" },
		{ currency: "usd" },
		{ net_minor: 20 },
	]) {
		const res = await call(a, write, { ...base, currency: "EUR", ...extra });
		expect(res.status, Object.keys(extra)[0]).toBe(400);
		expect(await res.text()).not.toContain(canary);
	}
	for (const bad of [
		`{"sales":22,${raw.slice(1)}`,
		`{"sa\\u006ces":22,${raw.slice(1)}`,
		`{"__proto__":"${canary}",${raw.slice(1)}`,
		raw + " ".repeat(1024),
		`\uFEFF${raw.padEnd(1024)}`,
		`\uFEFF${raw}`,
		raw.replace("999", "999.00000000000000001"),
		raw.replace("999", "9.99e2"),
	]) {
		const rejected = await call(a, write, bad);
		expect(rejected.status).toBe(400);
		const message = await rejected.text();
		expect(message).not.toContain(canary);
		expect(message).not.toContain("__proto__");
	}
	expect((await call(a, write, raw, `?ref=${canary}`)).status).toBe(400);
	for (const q of [
		"?preset=7d&preset=7d",
		"?preset=7d&%70reset=90d",
		`?preset=today&user=${canary}`,
		"?from=2025-01-01&to=2026-01-02",
		"?from=2026-03-02&to=2026-03-01",
		"?from=2026-02-29&to=2026-03-01",
		"?from=2026-03-01",
		"",
	])
		expect((await get(a, read, q)).status).toBe(400);
	expect(
		(await ok(get(a, read))).currencies.map(
			(c: { currency: string }) => c.currency,
		),
	).not.toContain("EUR");
	expect(lines.join(" ")).not.toContain(canary);
	expect(await dumpDatabase(scratch())).not.toContain(canary);
});
it("serializes concurrent corrections across DST and flags changed zones without recounting money (#406)", async () => {
	const day = "2026-10-25";
	const data = { ...base, day };
	expect((await call(a, write, { ...data, revision: 2 })).status).toBe(409);
	const writes = await Promise.all(
		[10, 20].map((gross_minor) => call(a, write, { ...data, gross_minor })),
	);
	expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
	const query = "?preset=7d";
	expect(await ok(get(a, read, query))).toMatchObject({
		from: "2026-10-20",
		to: "2026-10-26",
		days: 7,
		open_days: 1,
		currencies: [{ reported_days: 1 }],
	});
	const { pool } = scratch();
	await pool.query("update sites set time_zone='UTC' where id=$1", [a.id]);
	expect(await ok(get(a, read, query))).toMatchObject({
		open_days: 1,
		currencies: [
			{
				other_zone_days: [{ day, revision: 1 }],
				reported_days: 0,
				net_minor: null,
			},
		],
	});
	expect((await call(a, write, data)).status).toBe(400);
	await pool.query("update sites set archived_at=now() where id=$1", [a.id]);
	expect((await get(a, owner)).status).toBe(404);
	expect((await call(a, owner, data)).status).toBe(404);
	expect(
		(
			await pool.query(
				"select count(*)::int as n from daily_sales where site_id=$1 and day=$2",
				[a.id, day],
			)
		).rows,
	).toEqual([{ n: 1 }]);
});

it("adds large exact amounts and rejects a date with no local instants (#406)", async () => {
	const { pool } = scratch();
	await pool.query("update sites set time_zone='Pacific/Apia' where id=$1", [
		b.id,
	]);
	const data = {
		...base,
		time_zone: "Pacific/Apia",
		day: "2011-12-30",
		currency: "KWD",
		sales: 99999999,
		gross_minor: 9999999999999,
	};
	expect((await call(b, other, data)).status).toBe(400);
	await ok(call(b, other, { ...data, day: "2011-12-29" }));
	await ok(call(b, other, { ...data, day: "2011-12-31" }));
	expect(
		await ok(get(b, other, "?from=2011-12-29&to=2011-12-31")),
	).toMatchObject({
		currencies: [
			{ minor_unit_digits: 3, reported_days: 2, gross_minor: 19999999999998 },
		],
	});
});
