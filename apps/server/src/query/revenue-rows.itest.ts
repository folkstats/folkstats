import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

/**
 * The list of a site's revenue rows (#310) on a real database: the order,
 * the mode, the touch, who owns the money, paging while money arrives and is
 * resolved again, and the walls between sites.
 *
 * The rows are written with SQL, each in the shape the revenue store writes
 * (the checks of the table hold them to it), so a row can be given any state
 * and time without going through the resolver, whose rules are tested in
 * `attribution.itest.ts` and `late-resolution.itest.ts`.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const NOW = new Date("2026-12-01T12:00:00Z");

let session: TestSession | undefined;
let a: Site;
let b: Site;
let port = 0;
let close: () => Promise<void> = async () => {};
let keys: PgKeyStore;
const { logger } = captureLogger();

const VISITOR = {
	plain: "11111111111111111111111111111111",
	linked: "22222222222222222222222222222222",
	shared: "33333333333333333333333333333333",
};
const SESSION = {
	plain: "a1111111-1111-4111-8111-111111111111",
	linked: "a2222222-2222-4222-8222-222222222222",
	shared: "a3333333-3333-4333-8333-333333333333",
	sharedLinked: "a4444444-4444-4444-8444-444444444444",
};
const HOSTILE_USER = 'u-<img src=x onerror="alert(1)">';

interface Money {
	provider?: string;
	id?: string;
	site?: string;
	object: string;
	type?: string;
	payment?: string | null;
	at: string;
	amount?: number;
	currency?: string;
	live?: boolean;
	user?: string | null;
	session?: string | null;
	/** Null leaves the row with no state, as one stored before 0023. */
	state?: string | null;
	basis?: string | null;
	first?: [string, string | null] | null;
	last?: [string, string | null] | null;
}

async function insertMoney(money: Money): Promise<string> {
	const state = money.state === undefined ? "attributed" : money.state;
	const attributed = state === "attributed";
	const first = attributed ? (money.first ?? ["search", "google"]) : null;
	const last = attributed ? (money.last ?? ["direct", null]) : null;
	const type = money.type ?? "payment";
	const found = await scratch().pool.query<{ id: string }>(
		`insert into revenue_events (id, site_id, provider,
			provider_object_id, type, payment_object_id, occurred_at, received_at,
			amount_minor, currency, livemode, user_id, session_id,
			attribution_state, attribution_basis, attributed_at,
			first_channel, first_source, last_channel, last_source)
		 values (coalesce($18::uuid, gen_random_uuid()), $1::uuid, $19, $2, $3, $4,
			$5::timestamptz, $5::timestamptz, $6, $7, $8, $9, $10::uuid, $11, $12,
			$13::timestamptz, $14, $15, $16, $17)
		 returning id`,
		[
			money.site ?? a.id,
			money.object,
			type,
			money.payment ??
				(["refund", "refund_reversed", "dispute", "dispute_reversed"].includes(
					type,
				)
					? "pay_1"
					: null),
			money.at,
			money.amount ?? 1000,
			money.currency ?? "EUR",
			money.live ?? true,
			money.user ?? null,
			money.session ?? null,
			state,
			state === null ? null : (money.basis ?? null),
			state === null ? null : "2026-10-01T00:00:00Z",
			first?.[0] ?? null,
			first?.[1] ?? null,
			last?.[0] ?? null,
			last?.[1] ?? null,
			money.id ?? null,
			money.provider ?? "flow",
		],
	);
	const id = found.rows[0]?.id;
	if (id === undefined) throw new Error("No row was written.");
	return id;
}

async function insertSession(id: string, visitor: string) {
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			pageviews, events, duration_seconds, bounce)
		 values ($1::uuid, $2::uuid, decode($3, 'hex'), '2026-10-01T00:00:00Z',
			'2026-10-01T00:05:00Z', 1, 1, 300, false)`,
		[id, a.id, visitor],
	);
}

async function link(sessionId: string, visitor: string, user: string) {
	await scratch().pool.query(
		`insert into identity_links (session_id, site_id, visitor_id, user_id, linked_at, proof)
		 values ($1::uuid, $2::uuid, decode($3, 'hex'), $4, '2026-10-01T00:01:00Z', 'backend')`,
		[sessionId, a.id, visitor, user],
	);
}

const ids: Record<string, string> = {};

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	const owners = new PgOwnerStore(pool);
	session = await ownerSession(owners);
	const sites = new PgSiteStore(pool);
	keys = new PgKeyStore(pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "EUR",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	await insertSession(SESSION.plain, VISITOR.plain);
	await insertSession(SESSION.linked, VISITOR.linked);
	await insertSession(SESSION.shared, VISITOR.shared);
	await insertSession(SESSION.sharedLinked, VISITOR.shared);
	await link(SESSION.linked, VISITOR.linked, "u-linked");
	// The shared visitor id was linked to two users, and one of its sessions
	// to one of them.
	await link(SESSION.sharedLinked, VISITOR.shared, "u-one");
	await pool.query(
		`insert into shared_visitors (site_id, visitor_id, marked_at)
		 values ($1::uuid, decode($2, 'hex'), '2026-10-01T00:02:00Z')`,
		[a.id, VISITOR.shared],
	);
	ids.user = await insertMoney({
		object: "pay_1",
		at: "2026-10-20T10:00:00Z",
		user: HOSTILE_USER,
		basis: "user",
		first: ["search", "google"],
		last: ["email", "newsletter"],
	});
	ids.plain = await insertMoney({
		object: "pay_2",
		at: "2026-10-19T10:00:00Z",
		session: SESSION.plain,
		basis: "session",
	});
	ids.linked = await insertMoney({
		object: "pay_3",
		at: "2026-10-18T10:00:00Z",
		session: SESSION.linked,
		basis: "session",
	});
	ids.shared = await insertMoney({
		object: "pay_4",
		at: "2026-10-17T10:00:00Z",
		session: SESSION.shared,
		basis: "session",
	});
	ids.sharedLinked = await insertMoney({
		object: "pay_5",
		at: "2026-10-16T10:00:00Z",
		session: SESSION.sharedLinked,
		basis: "session",
	});
	ids.refund = await insertMoney({
		object: "re_1",
		type: "refund",
		at: "2026-10-21T10:00:00Z",
		amount: 300,
		basis: "payment",
	});
	// A refund scaled by its payment's figures, as the Stripe webhook stores
	// one (#265), so the list shows its mark and the amount as sent.
	await scratch().pool.query(
		`update revenue_events set amount_with_tax_minor = 357,
			amount_scaled = true, amount_estimated = true where id = $1`,
		[ids.refund],
	);
	ids.old = await insertMoney({
		object: "ren_1",
		type: "renewal",
		at: "2026-10-15T10:00:00Z",
		state: null,
	});
	ids.backend = await insertMoney({
		object: "pay_6",
		at: "2026-10-14T10:00:00Z",
		user: "u-backend",
		state: "no_web_session",
		currency: "HUF",
		amount: 123456,
	});
	// Two rows at one instant, ordered by their id, newest first.
	ids.tieLow = await insertMoney({
		id: "00000000-0000-4000-8000-000000000001",
		object: "pay_7",
		at: "2026-10-13T10:00:00Z",
		state: "unattributed",
	});
	ids.tieHigh = await insertMoney({
		id: "ffffffff-0000-4000-8000-000000000001",
		object: "pay_8",
		at: "2026-10-13T10:00:00Z",
		state: "unattributed",
	});
	// Test money, money of September and money of another site are never in
	// the October list of live money of site A.
	ids.test = await insertMoney({
		object: "pay_test",
		at: "2026-10-12T10:00:00Z",
		live: false,
	});
	await insertMoney({ object: "pay_sep", at: "2026-09-30T10:00:00Z" });
	await pool.query(
		`insert into revenue_events (site_id, provider, provider_object_id, type,
			occurred_at, received_at, amount_minor, currency, livemode)
		 values ($1::uuid, 'flow', 'pay_b', 'payment', '2026-10-22T10:00:00Z',
			'2026-10-22T10:00:00Z', 1000, 'EUR', true)`,
		[b.id],
	);
	const store = new PgEventStore(pool);
	const app = createApp(
		testOptions({
			owners,
			keys,
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			logger,
			now: () => NOW,
		}),
	);
	const served = await serveApp(app, logger);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
}

async function list(
	body: unknown,
	site: Site = a,
	headers: Record<string, string> = session?.headers ?? {},
	report = "rows",
): Promise<Reply> {
	const payload = JSON.stringify(body);
	const res = await plainGet(
		port,
		`/v1/sites/${site.id}/query/revenue/${report}`,
		{
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		},
	);
	const text = res.body.toString();
	return { status: res.status, text, json: JSON.parse(text) };
}

const OCTOBER = { range: { from: "2026-10-01", to: "2026-10-31" } };

/** Every row of a question, page by page, with the hook run between pages. */
async function every(
	body: Record<string, unknown>,
	between: (page: number) => Promise<void> = async () => {},
) {
	const rows: { id: string }[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 50; page++) {
		const res = await list(cursor === undefined ? body : { ...body, cursor });
		expect(res.status, res.text).toBe(200);
		rows.push(...res.json.rows);
		if (res.json.next_cursor === null) return rows;
		cursor = res.json.next_cursor;
		await between(page);
	}
	throw new Error("The list did not end.");
}

describe("payment checks on read (#204)", () => {
	const at = "2026-10-12T10:00:00Z";
	const older = "2026-09-10T10:00:00Z";
	const fresh = (slug: string) =>
		new PgSiteStore(scratch().pool).create({
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: { analytics_mode: "extended" as const },
		});
	async function read(
		site: Site,
		report = "rows",
		extra: Record<string, unknown> = {},
	) {
		const res = await list({ ...OCTOBER, ...extra }, site, undefined, report);
		expect(res.status, res.text).toBe(200);
		return res.json;
	}
	const flags = async (site: Site, id: string) => {
		const result = await read(site);
		return result.rows.find((row: { id: string }) => row.id === id)
			.payment_issues;
	};
	it("checks a late renewal, with the original amount and currency, inside the site, provider and mode", async () => {
		const site = await fresh("late");
		const write = (m: Money) => insertMoney({ ...m, site: site.id });
		const payment = "original";
		const refund = await write({
			object: "partial",
			at,
			type: "refund",
			payment,
			amount: 900,
			currency: "JPY",
		});
		await insertMoney({
			object: payment,
			at: older,
			site: (await fresh("different")).id,
		});
		await write({ object: payment, at: older, provider: "other" });
		await write({ object: payment, at: older, live: false });
		expect(await flags(site, refund)).toEqual(["payment_missing"]);
		await write({
			object: payment,
			type: "renewal",
			at: older,
			amount: 100,
			last: ["social", "elsewhere"],
		});
		expect(await flags(site, refund)).toEqual([
			"attribution_mismatch",
			"currency_mismatch",
		]);
		const dispute = await write({
			object: "case",
			type: "dispute",
			at,
			payment,
			currency: "USD",
		});
		expect(await flags(site, dispute)).toEqual([
			"attribution_mismatch",
			"currency_mismatch",
		]);
		const reversal = await write({
			object: "case",
			type: "dispute_reversed",
			at,
			payment,
			currency: "USD",
		});
		expect(await flags(site, reversal)).toEqual([
			"attribution_mismatch",
			"currency_mismatch",
		]);
		const totals = await read(site, "totals");
		expect(totals.currencies).toMatchObject([
			{ currency: "EUR", net_revenue: 0 },
			{ currency: "JPY", net_revenue: -900 },
			{ currency: "USD", net_revenue: 0 },
		]);
		expect(totals.payment_warnings).toEqual([
			{ issue: "attribution_mismatch", rows: 3 },
			{ issue: "currency_mismatch", rows: 3 },
		]);
		expect(
			(
				await read(site, "totals", {
					filters: [{ dimension: "channel", operator: "eq", value: "social" }],
				})
			).payment_warnings,
		).toEqual([]);
		expect(
			(await read(site, "totals", { mode: "test" })).payment_warnings,
		).toEqual([]);
	});
	it("checks partial refunds across the range and filters and shows a warning off page until the reversal", async () => {
		const site = await fresh("partial");
		const write = (m: Money) => insertMoney({ ...m, site: site.id });
		const payment = "p";
		const first = await write({
			object: "one",
			type: "refund",
			payment,
			amount: 500,
			at,
		});
		await write({
			object: "two",
			type: "refund",
			payment,
			amount: 501,
			at: older,
			first: ["social", "other"],
		});
		expect(await flags(site, first)).toEqual(["payment_missing"]);
		await write({ object: payment, at: older, amount: 1000 });
		await write({ object: "big", at, amount: 3000, first: ["email", null] });
		expect(await flags(site, first)).toEqual(["refunds_exceed_payment"]);
		const warnings = [{ issue: "refunds_exceed_payment", rows: 1 }];
		for (const report of ["totals", "timeseries", "breakdown"]) {
			const extra =
				report === "breakdown" ? { dimension: "channel", limit: 1 } : {};
			const body = await read(site, report, extra);
			expect(body.payment_warnings).toEqual(warnings);
			if (report === "breakdown")
				expect(body.rows).toMatchObject([{ value: "email" }]);
		}
		const filtered = await read(site, "totals", {
			filters: [{ dimension: "channel", operator: "eq", value: "search" }],
		});
		expect(filtered.payment_warnings).toEqual(warnings);
		expect(filtered.currencies[0].net_revenue).toBe(-500);
		await write({
			object: "two",
			type: "refund_reversed",
			payment,
			amount: 1,
			at: older,
		});
		expect(await flags(site, first)).toEqual([]);
		expect((await read(site, "totals")).payment_warnings).toEqual([]);
		expect((await read(site, "totals")).currencies[0].net_revenue).toBe(2500);
	});
	it("checks a payment already stored and keeps sums exact past the largest safe integer", async () => {
		const site = await fresh("exact");
		const payment = "original";
		await insertMoney({
			site: site.id,
			object: payment,
			at: older,
			amount: Number.MAX_SAFE_INTEGER,
		});
		const write = (m: Money) =>
			insertMoney({ type: "refund", payment, ...m, site: site.id });
		const foreign = await write({
			object: "wrong",
			currency: "JPY",
			amount: 123,
			at,
		});
		expect(await flags(site, foreign)).toEqual(["currency_mismatch"]);
		const first = await write({
			object: "max",
			amount: Number.MAX_SAFE_INTEGER,
			at,
		});
		expect(await flags(site, first)).toEqual([]);
		await write({ object: "one", amount: 1, at: older });
		expect(await flags(site, first)).toEqual(["refunds_exceed_payment"]);
		await write({
			object: "max",
			amount: Number.MAX_SAFE_INTEGER,
			at: older,
			type: "refund_reversed",
		});
		expect(await flags(site, first)).toEqual([]);
	});
	it("nets only the matching reversals, never another dispute, payment, provider, mode or currency", async () => {
		const site = await fresh("separate");
		const payment = "p";
		const write = (m: Money) => insertMoney({ payment, ...m, site: site.id });
		await insertMoney({
			site: site.id,
			object: payment,
			at: older,
			amount: 1000,
		});
		const refund = await write({
			object: "re",
			type: "refund",
			amount: 600,
			at,
		});
		const dispute = await write({
			object: "dp",
			type: "dispute",
			amount: 600,
			at,
		});
		for (const extra of [
			{ provider: "other" },
			{ live: false },
			{ payment: "other" },
			{ currency: "USD" },
		])
			await write({
				object: `other${Object.keys(extra)[0]}`,
				type: "refund",
				amount: 600,
				at: older,
				...extra,
			});
		expect(await flags(site, refund)).toEqual([]);
		expect(await flags(site, dispute)).toEqual([]);
		const second = await write({
			object: "dp2",
			type: "dispute",
			amount: 500,
			at,
		});
		const orphan = await write({
			object: "other",
			type: "dispute_reversed",
			amount: 500,
			at,
		});
		expect(await flags(site, orphan)).toEqual(["reversal_without_original"]);
		expect(await flags(site, dispute)).toEqual(["disputes_exceed_payment"]);
		expect(await flags(site, second)).toEqual(["disputes_exceed_payment"]);
		await write({ object: "dp", type: "dispute_reversed", amount: 100, at });
		expect(await flags(site, second)).toEqual([]);
		const extra = await write({
			object: "dp2",
			type: "dispute_reversed",
			amount: 501,
			at,
		});
		expect(await flags(site, extra)).toEqual(["reversal_exceeds_original"]);
		const foreign = await write({
			object: "re",
			type: "refund_reversed",
			currency: "JPY",
			amount: 600,
			at,
		});
		expect(await flags(site, foreign)).toEqual([
			"currency_mismatch",
			"reversal_without_original",
		]);
		const more = await write({
			object: "more",
			type: "refund",
			amount: 500,
			at,
		});
		expect(await flags(site, more)).toEqual(["refunds_exceed_payment"]);
		expect(await flags(site, refund)).toEqual(["refunds_exceed_payment"]);
	});
});
describe("the list of revenue rows", () => {
	it("lists live money of the range newest first, ties by id, with the touch asked for", async () => {
		const res = await list(OCTOBER);
		expect(res.status, res.text).toBe(200);
		expect(res.json.rows.map((r: { id: string }) => r.id)).toEqual([
			ids.refund,
			ids.user,
			ids.plain,
			ids.linked,
			ids.shared,
			ids.sharedLinked,
			ids.old,
			ids.backend,
			ids.tieHigh,
			ids.tieLow,
		]);
		const [refund, user] = res.json.rows;
		expect(user).toEqual({
			id: ids.user,
			payment_issues: [],
			occurred_at: "2026-10-20T10:00:00.000Z",
			type: "payment",
			amount_minor: 1000,
			minor_unit_digits: 2,
			currency: "EUR",
			attribution_state: "attributed",
			attribution_basis: "user",
			credited_to: { channel: "search", source: "google" },
			actor: { type: "user", id: HOSTILE_USER },
			settled_in_base_currency: false,
			amount_with_tax_minor: null,
			amount_estimated: false,
		});
		// A refund that names no user and no session belongs to its payment's
		// actor, one step, as on the journey (#210).
		expect(refund).toMatchObject({
			type: "refund",
			amount_minor: 300,
			amount_with_tax_minor: 357,
			amount_estimated: true,
			attribution_basis: "payment",
			actor: { type: "user", id: HOSTILE_USER },
		});
		const byId = new Map(
			res.json.rows.map((r: { id: string }) => [r.id, r] as const),
		);
		expect(byId.get(ids.old)).toMatchObject({
			attribution_state: "unattributed",
			attribution_basis: null,
			credited_to: null,
			actor: null,
		});
		expect(byId.get(ids.backend)).toMatchObject({
			attribution_state: "no_web_session",
			currency: "HUF",
			amount_minor: 123456,
			minor_unit_digits: 2,
			actor: { type: "user", id: "u-backend" },
		});

		const last = await list({ ...OCTOBER, touch: "last" });
		expect(last.json.rows[1].credited_to).toEqual({
			channel: "email",
			source: "newsletter",
		});
	});

	it("gives money with only a checkout session to the session's linked user, else its visitor id, and never to a shared visitor id", async () => {
		const res = await list(OCTOBER);
		const actor = (id: string | undefined) =>
			res.json.rows.find((r: { id: string }) => r.id === id).actor;
		expect(actor(ids.plain)).toEqual({ type: "visitor", id: VISITOR.plain });
		expect(actor(ids.linked)).toEqual({ type: "user", id: "u-linked" });
		// The session of a shared visitor id that no one signed in to belongs to
		// no one. One that was linked belongs to its user.
		expect(actor(ids.shared)).toBeNull();
		expect(actor(ids.sharedLinked)).toEqual({ type: "user", id: "u-one" });
	});

	it("shows test money only when asked, and never mixes the two", async () => {
		const test = await list({ ...OCTOBER, mode: "test" });
		expect(test.json.livemode).toBe(false);
		expect(test.json.rows.map((r: { id: string }) => r.id)).toEqual([ids.test]);
		const live = await list(OCTOBER);
		expect(live.json.rows.map((r: { id: string }) => r.id)).not.toContain(
			ids.test,
		);
	});

	it("takes the reports' filters on the touch", async () => {
		const res = await list({
			...OCTOBER,
			filters: [{ dimension: "channel", operator: "eq", value: "email" }],
			touch: "last",
		});
		expect(res.json.rows.map((r: { id: string }) => r.id)).toEqual([ids.user]);
	});

	it("pages through every row once while money arrives and is resolved again between pages", async () => {
		const existing = (await every(OCTOBER)).map((r) => r.id);
		expect(existing).toHaveLength(10);
		let added = 0;
		const seen = await every({ ...OCTOBER, limit: 3 }, async (page) => {
			// A payment newer than every row, one older than every row, and one
			// at the very instant of a row already sent, each in the range.
			added += 1;
			await insertMoney({
				object: `late_new_${page}`,
				at: "2026-10-30T10:00:00Z",
			});
			await insertMoney({
				object: `late_old_${page}`,
				at: "2026-10-02T10:00:00Z",
			});
			// Late resolution rewrites a row's attribution and never its time.
			await scratch().pool.query(
				`update revenue_events set attribution_state = 'attributed',
					attribution_basis = 'user', attributed_at = now(),
					first_channel = 'social', last_channel = 'social'
				 where id = $1::uuid`,
				[ids.old],
			);
		});
		const ids_ = seen.map((r) => r.id);
		expect(new Set(ids_).size, "no row comes twice").toBe(ids_.length);
		for (const id of existing) expect(ids_, id).toContain(id);
		// Nothing newer than the first page's first row reaches a later page.
		expect(added).toBeGreaterThan(0);
		const newer = await scratch().pool.query<{ id: string }>(
			"select id from revenue_events where provider_object_id like 'late_new_%'",
		);
		for (const row of newer.rows) expect(ids_).not.toContain(row.id);
		await scratch().pool.query(
			"delete from revenue_events where provider_object_id like 'late_%'",
		);
	});
});

describe("money settled in the base currency", () => {
	it("answers the amount as charged, and says when the reports count the settled amount instead", async () => {
		// The review's case. A site whose base currency is GBP, a payment of
		// EUR 100.00 that the provider settled as GBP 85.00, and one of GBP 40.00.
		const sites = new PgSiteStore(scratch().pool);
		const g = await sites.create({
			slug: "g",
			name: "G",
			hostnames: ["g.test"],
			timeZone: "UTC",
			baseCurrency: "GBP",
			settings: { analytics_mode: "extended" as const },
		});
		await scratch().pool.query(
			`insert into revenue_events (site_id, provider, provider_object_id, type,
				occurred_at, received_at, amount_minor, currency, settled_amount_minor,
				settled_currency, livemode)
			 values
				($1::uuid, 'flow', 'pay_eur', 'payment', '2026-10-20T10:00:00Z',
					'2026-10-20T10:00:00Z', 10000, 'EUR', 8500, 'GBP', true),
				($1::uuid, 'flow', 'pay_usd', 'payment', '2026-10-19T10:00:00Z',
					'2026-10-19T10:00:00Z', 2000, 'USD', 1800, 'EUR', true),
				($1::uuid, 'flow', 'pay_gbp', 'payment', '2026-10-18T10:00:00Z',
					'2026-10-18T10:00:00Z', 4000, 'GBP', null, null, true)`,
			[g.id],
		);
		const res = await list(OCTOBER, g);
		expect(res.status, res.text).toBe(200);
		expect(
			res.json.rows.map(
				(r: {
					amount_minor: number;
					currency: string;
					settled_in_base_currency: boolean;
				}) => [r.amount_minor, r.currency, r.settled_in_base_currency],
			),
		).toEqual([
			[10000, "EUR", true],
			// Settled in a currency that is not the base, so the reports count
			// the amount as charged, as the list shows it.
			[2000, "USD", false],
			[4000, "GBP", false],
		]);
		// The settled amount itself is never answered.
		expect(res.text).not.toContain("8500");
		const totals = await plainGet(
			port,
			`/v1/sites/${g.id}/query/revenue/totals`,
			{
				method: "POST",
				headers: {
					...session?.headers,
					"content-type": "application/json",
					"content-length": String(Buffer.byteLength(JSON.stringify(OCTOBER))),
				},
				body: JSON.stringify(OCTOBER),
			},
		);
		const money = JSON.parse(totals.body.toString()).currencies;
		expect(
			money.find((c: { currency: string }) => c.currency === "GBP").net_revenue,
		).toBe(12500);
	});
});

describe("the walls of the list", () => {
	it("reads one site only, and a key restricted to another site gets 404", async () => {
		const onB = await list(OCTOBER, b);
		expect(onB.json.rows).toHaveLength(1);
		const own = await testKey(keys, { scopes: ["read"], siteId: a.id });
		const elsewhere = await testKey(keys, { scopes: ["read"], siteId: b.id });
		expect((await list(OCTOBER, a, own.headers)).status).toBe(200);
		const refused = await list(OCTOBER, a, elsewhere.headers);
		expect(refused.status).toBe(404);
		expect(refused.text).not.toContain("flow");
	});

	it("refuses a cursor replayed on another site, another mode or another range", async () => {
		const first = await list({ ...OCTOBER, limit: 2 });
		const cursor = first.json.next_cursor as string;
		expect(cursor).not.toBeNull();
		for (const [body, site] of [
			[{ ...OCTOBER, limit: 2, cursor }, b],
			[{ ...OCTOBER, mode: "test", limit: 2, cursor }, a],
			[
				{ range: { from: "2026-09-01", to: "2026-10-31" }, limit: 2, cursor },
				a,
			],
		] as const) {
			const res = await list(body, site);
			expect(res.status, res.text).toBe(400);
			expect(res.json.error.fields).toEqual(["cursor"]);
		}
		const next = await list({ ...OCTOBER, limit: 2, cursor });
		expect(next.status).toBe(200);
		expect(next.json.rows.map((r: { id: string }) => r.id)).toEqual([
			ids.plain,
			ids.linked,
		]);
	});
});
