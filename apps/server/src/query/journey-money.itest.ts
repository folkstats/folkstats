import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import {
	createIdentityLinker,
	type IdentityLinker,
} from "../identity-links.js";
import { createLateResolution } from "../late-resolution.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createVisitorResolver } from "../visitors.js";

/**
 * Money in a journey (#210) on a real database. Money is posted through
 * `POST /v1/revenue`, sessions, links, shared marks and server events are
 * written straight into their tables, and each journey is read through
 * `POST /v1/sites/{id}/query/journey` as a client reads it.
 *
 * Whose money is whose is the table of the plan on #210, one test for each
 * row of it. The actor of a row is read when the page is read, from the row's
 * own `user_id` and checkout session, and from the links and shared marks made
 * before `as_of`. Its attribution never decides whose it is.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const logs = captureLogger();

let port = 0;
let close: () => Promise<void> = async () => {};
let sites: PgSiteStore;
let keys: PgKeyStore;
let linker: IdentityLinker;
let headers: {
	revenue: { authorization: string };
	read: { authorization: string };
	manage: { authorization: string };
};
/** The server's clock. A journey is taken five seconds before it. */
let clock = new Date("2026-12-12T12:00:00.000Z");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	const revenue = new PgRevenueStore(scratch().pool);
	keys = new PgKeyStore(scratch().pool);
	headers = {
		revenue: (await testKey(keys, { scopes: ["revenue"] })).headers,
		read: (await testKey(keys, { scopes: ["read"] })).headers,
		manage: (await testKey(keys, { scopes: ["manage"] })).headers,
	};
	const store = new PgEventStore(scratch().pool);
	const visitors = createVisitorResolver({ store });
	const late = createLateResolution({
		sites,
		store: revenue,
		logger: logs.logger,
	});
	linker = createIdentityLinker({
		store,
		visitors,
		buffer: { settle: async () => {}, backingOff: () => false },
		onLinked: late.afterLink,
	});
	const app = createApp(
		testOptions({
			owners: new PgOwnerStore(scratch().pool),
			keys,
			dashboardOrigin: "http://127.0.0.1:9",
			logger: logs.logger,
			sites,
			store,
			visitors,
			revenue,
			lateResolution: revenue,
			planStore: new PgTrackingPlanStore(scratch().pool),
			now: () => clock,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	expect(
		logs.lines.filter((l) => l.includes("late_resolution_failed")),
	).toEqual([]);
});

let serial = 0;
const fresh = (what: string) => `${what}_${++serial}`;

async function newSite(): Promise<Site> {
	const slug = `m${++serial}`;
	return await sites.create({
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	});
}

async function send(
	method: string,
	path: string,
	body: unknown,
	auth: { authorization: string },
) {
	const text = body === undefined ? "" : JSON.stringify(body);
	const res = await get(port, path, {
		method,
		headers: {
			...(body === undefined ? {} : { "content-type": "application/json" }),
			"content-length": String(Buffer.byteLength(text)),
			...auth,
		},
		body: text,
	});
	return {
		status: res.status,
		body: JSON.parse(res.body.toString() || "null"),
	};
}

/** Posts money with the server's clock at `at`, the time it is received. */
async function post(body: Record<string, unknown>, at: Date) {
	const before = clock;
	clock = at;
	try {
		const res = await send("POST", "/v1/revenue", body, headers.revenue);
		expect(res.status).toBe(200);
		return res.body;
	} finally {
		clock = before;
	}
}

const money = (
	site: Site,
	at: string,
	extra: Record<string, unknown> = {},
) => ({
	site: site.siteKey,
	provider: "stripe",
	provider_object_id: fresh("in"),
	type: "payment",
	occurred_at: at,
	amount_minor: 4900,
	currency: "USD",
	livemode: true,
	...extra,
});

interface Made {
	id: string;
	visitor: Buffer;
	at: Date;
}

/** One session, labelled, and its link when it names a user. */
async function session(
	site: Site,
	at: string,
	options: { user?: string; visitor?: Buffer } = {},
): Promise<Made> {
	const id = randomUUID();
	const visitor = options.visitor ?? randomBytes(16);
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, utm_campaign, landing_page, rules_version)
		values ($1, $2, $3, $4, $4, '/', '/', 1, 1, 0, true, 'email', null, null, '/', 2)`,
		[id, site.id, visitor, new Date(at)],
	);
	if (options.user !== undefined) {
		await linkInTable(site, { id, visitor }, options.user, at);
	}
	return { id, visitor, at: new Date(at) };
}

async function linkInTable(
	site: Site,
	s: { id: string; visitor: Buffer },
	user: string,
	at: string,
) {
	await scratch().pool.query(
		`insert into identity_links (session_id, site_id, visitor_id, user_id, linked_at, proof)
		values ($1, $2, $3, $4, $5, 'backend')`,
		[s.id, site.id, s.visitor, user, new Date(at)],
	);
}

async function markShared(site: Site, visitor: Buffer, at: string) {
	await scratch().pool.query(
		"insert into shared_visitors (site_id, visitor_id, marked_at) values ($1, $2, $3)",
		[site.id, visitor, new Date(at)],
	);
}

/** An event the site received, which starts its collecting. */
async function received(site: Site, at: string, user: string | null = null) {
	const { rows } = await scratch().pool.query<{ id: string }>(
		`insert into events (received_at, type, site_id, name, origin, user_id)
		values ($1, 'event', $2, 'signup', $3, $4) returning id::text`,
		[new Date(at), site.id, user === null ? "browser" : "server", user],
	);
	return rows[0]?.id as string;
}

const ids = (s: Made) => ({
	visitor_id: s.visitor.toString("hex"),
	session_id: s.id,
});

type Actor = { user: string } | { visitor: Buffer };

/** One page of a journey, with a read key unless another is given. */
async function journey(
	site: Site,
	actor: Actor,
	extra: Record<string, unknown> = {},
	auth = headers.read,
) {
	return await send(
		"POST",
		`/v1/sites/${site.id}/query/journey`,
		{
			...("user" in actor
				? { type: "user", actor: actor.user }
				: { type: "visitor", actor: actor.visitor.toString("hex") }),
			...extra,
		},
		auth,
	);
}

interface Item {
	kind: string;
	revenue_id?: string;
	session_id?: string;
	event_id?: string;
	type?: string;
	amount_minor?: number;
	attribution_state?: string | null;
}

/** The money on the first page of a journey. Each test gives its money amounts of its own. */
async function moneyOf(site: Site, actor: Actor, extra = {}) {
	const res = await journey(site, actor, extra);
	expect(res.status).toBe(200);
	return (res.body.items as Item[]).filter((i) => i.kind === "revenue");
}

const amounts = (items: Item[]) => items.map((i) => i.amount_minor);

describe("whose money is on a journey (#210)", () => {
	it("gives money with an account id to that user only, whatever checkout session it names", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		const other = fresh("acct");
		// The checkout session is another user's, so it is not linked to `user`.
		const s = await session(site, "2026-12-10T10:00:00Z", { user: other });
		await post(
			money(site, "2026-12-10T10:10:00Z", {
				user_id: user,
				amount_minor: 1101,
				...ids(s),
			}),
			new Date("2026-12-10T10:10:30Z"),
		);
		expect(amounts(await moneyOf(site, { user }))).toEqual([1101]);
		expect(await moneyOf(site, { user: other })).toEqual([]);
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
	});

	it("gives money of a checkout session linked to a user to that user", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-10T10:00:00Z", { user });
		await post(
			money(site, "2026-12-10T10:10:00Z", { amount_minor: 1201, ...ids(s) }),
			new Date("2026-12-10T10:10:30Z"),
		);
		expect(amounts(await moneyOf(site, { user }))).toEqual([1201]);
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
	});

	it("gives money of a checkout session nobody signed in to to its visitor id, with the fields of the plan and nothing else", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const s = await session(site, "2026-12-10T10:00:00Z");
		await post(
			money(site, "2026-12-10T10:10:00Z", {
				amount_minor: 1301,
				currency: "JPY",
				customer_ref: fresh("cus"),
				subscription_ref: fresh("sub"),
				product_ref: fresh("price"),
				...ids(s),
			}),
			new Date("2026-12-10T10:10:30Z"),
		);
		const res = await journey(site, { visitor: s.visitor });
		expect(res.status).toBe(200);
		const [header, paid] = res.body.items;
		expect(header).toMatchObject({ kind: "session", session_id: s.id });
		expect(paid).toEqual({
			kind: "revenue",
			revenue_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
			type: "payment",
			at: "2026-12-10T10:10:00.000Z",
			amount_minor: 1301,
			currency: "JPY",
			minor_unit_digits: 0,
			attribution_state: "attributed",
		});
		expect(res.body.items).toHaveLength(2);
	});

	it("never shows the session of another actor's touch, on a refund that names another user", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const a = fresh("acct");
		const b = fresh("acct");
		const s = await session(site, "2026-12-01T10:00:00Z", { user: a });
		const paid = money(site, "2026-12-01T10:10:00Z", {
			user_id: a,
			amount_minor: 1111,
		});
		await post(paid, new Date("2026-12-01T10:10:30Z"));
		// The refund names user B, so it is on B's journey, and it copied A's
		// snapshot, whose touches are A's session.
		await post(
			money(site, "2026-12-02T10:10:00Z", {
				type: "refund",
				provider_object_id: fresh("re"),
				payment_object_id: paid.provider_object_id,
				user_id: b,
				amount_minor: 1112,
			}),
			new Date("2026-12-02T10:10:30Z"),
		);
		const res = await journey(site, { user: b });
		expect(amounts(res.body.items)).toEqual([1112]);
		expect(JSON.stringify(res.body)).not.toContain(s.id);
	});

	it("never shows a signed-in customer's session on the journey of a visitor who paid on the same customer", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		const ref = fresh("cus");
		const first = await session(site, "2026-12-01T10:00:00Z", { user });
		await post(
			money(site, "2026-12-01T10:10:00Z", {
				user_id: user,
				customer_ref: ref,
				amount_minor: 1121,
			}),
			new Date("2026-12-01T10:10:30Z"),
		);
		// A visitor nobody identified checks out later on the same customer,
		// and the money copies the customer's snapshot.
		const v = await session(site, "2026-12-03T10:00:00Z");
		await post(
			money(site, "2026-12-03T10:10:00Z", {
				customer_ref: ref,
				amount_minor: 1122,
				...ids(v),
			}),
			new Date("2026-12-03T10:10:30Z"),
		);
		const res = await journey(site, { visitor: v.visitor });
		expect(amounts(res.body.items)).toEqual([undefined, 1122]);
		expect(JSON.stringify(res.body)).not.toContain(first.id);
	});

	it("gives money of a shared visitor id's checkout session to nobody", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const s = await session(site, "2026-12-10T10:00:00Z");
		await post(
			money(site, "2026-12-10T10:10:00Z", { amount_minor: 1401, ...ids(s) }),
			new Date("2026-12-10T10:10:30Z"),
		);
		expect(amounts(await moneyOf(site, { visitor: s.visitor }))).toEqual([
			1401,
		]);
		// Two users sign in under the visitor id after the money.
		await markShared(site, s.visitor, "2026-12-10T11:00:00Z");
		const after = await journey(site, { visitor: s.visitor });
		expect(after.body.shared).toBe(true);
		expect(
			(after.body.items as Item[]).filter((i) => i.kind === "revenue"),
		).toEqual([]);
		// Its session is still on the shared visitor's journey, its money is not.
		expect(after.body.items).toHaveLength(1);
	});

	it("keeps money of a linked session with its user when the visitor id is shared", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-10T10:00:00Z", { user });
		await post(
			money(site, "2026-12-10T10:10:00Z", { amount_minor: 1501, ...ids(s) }),
			new Date("2026-12-10T10:10:30Z"),
		);
		await markShared(site, s.visitor, "2026-12-10T11:00:00Z");
		expect(amounts(await moneyOf(site, { user }))).toEqual([1501]);
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
	});

	it("keeps an account's money with the account when it signed in from two visitor ids", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		const a = await session(site, "2026-12-10T10:00:00Z", { user });
		const b = await session(site, "2026-12-10T14:00:00Z", { user });
		// A session of A's that nobody signed in to, with money of its own.
		const anonymous = await session(site, "2026-12-10T16:00:00Z", {
			visitor: a.visitor,
		});
		await post(
			money(site, "2026-12-10T10:10:00Z", {
				user_id: user,
				amount_minor: 1601,
			}),
			new Date("2026-12-10T10:10:30Z"),
		);
		await post(
			money(site, "2026-12-10T14:10:00Z", { amount_minor: 1602, ...ids(b) }),
			new Date("2026-12-10T14:10:30Z"),
		);
		await post(
			money(site, "2026-12-10T16:10:00Z", {
				amount_minor: 1603,
				...ids(anonymous),
			}),
			new Date("2026-12-10T16:10:30Z"),
		);
		expect(amounts(await moneyOf(site, { user }))).toEqual([1601, 1602]);
		expect(amounts(await moneyOf(site, { visitor: a.visitor }))).toEqual([
			1603,
		]);
		expect(await moneyOf(site, { visitor: b.visitor })).toEqual([]);
	});

	it("puts a refund and a dispute that name nothing with their payment, and other money that names nothing on no journey", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		const ref = fresh("cus");
		await session(site, "2026-12-01T10:00:00Z", { user });
		const paid = money(site, "2026-12-01T10:10:00Z", {
			user_id: user,
			customer_ref: ref,
			amount_minor: 1701,
		});
		await post(paid, new Date("2026-12-01T10:10:30Z"));
		// A renewal tied only through the customer (#326).
		await post(
			money(site, "2026-12-03T10:10:00Z", {
				type: "renewal",
				customer_ref: ref,
				amount_minor: 1702,
			}),
			new Date("2026-12-03T10:10:30Z"),
		);
		await post(
			money(site, "2026-12-04T10:10:00Z", {
				type: "refund",
				provider_object_id: fresh("re"),
				payment_object_id: paid.provider_object_id,
				amount_minor: 1703,
			}),
			new Date("2026-12-04T10:10:30Z"),
		);
		// Anonymous money, which names nothing at all.
		await post(
			money(site, "2026-12-05T10:10:00Z", { amount_minor: 1704 }),
			new Date("2026-12-05T10:10:30Z"),
		);
		// A visitor's checkout, disputed with nothing named.
		const s = await session(site, "2026-12-06T10:00:00Z");
		const checkout = money(site, "2026-12-06T10:10:00Z", {
			amount_minor: 1705,
			...ids(s),
		});
		await post(checkout, new Date("2026-12-06T10:10:30Z"));
		await post(
			money(site, "2026-12-07T10:10:00Z", {
				type: "dispute",
				provider_object_id: fresh("dp"),
				payment_object_id: checkout.provider_object_id,
				amount_minor: 1706,
			}),
			new Date("2026-12-07T10:10:30Z"),
		);
		const mine = await moneyOf(site, { user });
		expect(mine.map((i) => [i.type, i.amount_minor])).toEqual([
			["payment", 1701],
			["refund", 1703],
		]);
		const theirs = await moneyOf(site, { visitor: s.visitor });
		expect(theirs.map((i) => [i.type, i.amount_minor])).toEqual([
			["payment", 1705],
			["dispute", 1706],
		]);
	});

	it("leaves a first invoice that holds its checkout session off every journey until the hold ends", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const s = await session(site, "2026-12-10T10:00:00Z");
		const invoice = money(site, "2026-12-10T10:10:00Z", { amount_minor: 1801 });
		await post(invoice, new Date("2026-12-10T10:10:30Z"));
		// What the Stripe adapter stores for a lone first invoice (#277).
		await scratch().pool.query(
			"update revenue_events set held_session_id = $1 where provider_object_id = $2",
			[s.id, invoice.provider_object_id],
		);
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
		// The pass ends the hold and moves the session into its place.
		await scratch().pool.query(
			`update revenue_events set session_id = held_session_id, held_session_id = null
			where provider_object_id = $1`,
			[invoice.provider_object_id],
		);
		expect(amounts(await moneyOf(site, { visitor: s.visitor }))).toEqual([
			1801,
		]);
	});
});

describe("money that is resolved late (#210, #24)", () => {
	it("puts money that named nobody on the user's journey once a repeat names the account", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		await session(site, "2026-12-10T10:00:00Z", { user });
		const paid = money(site, "2026-12-10T10:10:00Z", { amount_minor: 1901 });
		await post(paid, new Date("2026-12-10T10:10:30Z"));
		expect(await moneyOf(site, { user })).toEqual([]);
		await post({ ...paid, user_id: user }, new Date("2026-12-11T10:00:00Z"));
		const shown = await moneyOf(site, { user });
		expect(amounts(shown)).toEqual([1901]);
		expect(shown[0]?.attribution_state).toBe("attributed");
	});

	it("moves a checkout's money from the visitor to the user a link names, and never shows it on both", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-10T10:00:00Z");
		await post(
			money(site, "2026-12-10T10:10:00Z", { amount_minor: 2001, ...ids(s) }),
			new Date("2026-12-10T10:10:30Z"),
		);
		expect(amounts(await moneyOf(site, { visitor: s.visitor }))).toEqual([
			2001,
		]);
		expect(await moneyOf(site, { user })).toEqual([]);
		expect(
			await linker.linkStoredSession({
				session: {
					id: s.id,
					siteId: site.id,
					visitorId: s.visitor,
					lastActivityAt: s.at,
				},
				userId: user,
				proof: "backend",
				at: new Date("2026-12-11T09:00:00Z"),
			}),
		).toBe("linked");
		expect(amounts(await moneyOf(site, { user }))).toEqual([2001]);
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
	});

	it("shows money once with its new state after a recompute attributes it, and on no visitor's journey", async () => {
		const site = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		const paid = money(site, "2026-11-02T10:10:00Z", {
			user_id: user,
			amount_minor: 2101,
		});
		await post(paid, new Date("2026-11-02T10:11:00Z"));
		const before = await moneyOf(site, { user });
		expect(before.map((i) => [i.amount_minor, i.attribution_state])).toEqual([
			[2101, "no_web_session"],
		]);
		// A session from before the money, linked later with no trigger, then
		// the explicit recompute.
		const s = await session(site, "2026-11-02T10:00:00Z");
		await linkInTable(site, s, user, "2026-12-11T08:00:00Z");
		const done = await send(
			"POST",
			`/v1/sites/${site.id}/revenue/recompute`,
			{ confirm: true },
			headers.manage,
		);
		expect(done.body).toMatchObject({ applied: true, changed: 1 });
		const res = await journey(site, { user });
		const shown = (res.body.items as Item[]).filter(
			(i) => i.kind === "revenue",
		);
		expect(shown).toHaveLength(1);
		expect(shown[0]).toMatchObject({
			revenue_id: before[0]?.revenue_id,
			attribution_state: "attributed",
		});
		expect(await moneyOf(site, { visitor: s.visitor })).toEqual([]);
	});
});

describe("walls, modes and pages (#210)", () => {
	it("never shows another site's money, and answers 404 to a key restricted to another site", async () => {
		const site = await newSite();
		const other = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		await received(other, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		await post(
			money(other, "2026-12-10T10:10:00Z", {
				user_id: user,
				amount_minor: 2201,
			}),
			new Date("2026-12-10T10:10:30Z"),
		);
		expect(await moneyOf(site, { user })).toEqual([]);
		expect(amounts(await moneyOf(other, { user }))).toEqual([2201]);
		const walled = await testKey(keys, { scopes: ["read"], siteId: other.id });
		const refused = await journey(site, { user }, {}, walled.headers);
		expect(refused.status).toBe(404);
	});

	it("leaves test money out unless the mode asks for it, and binds a cursor to its mode", async () => {
		const site = await newSite();
		await received(site, "2026-12-10T09:00:00Z");
		const user = fresh("acct");
		await post(
			money(site, "2026-12-10T10:10:00Z", {
				user_id: user,
				amount_minor: 2301,
			}),
			new Date("2026-12-10T10:10:30Z"),
		);
		await post(
			money(site, "2026-12-10T10:20:00Z", {
				user_id: user,
				amount_minor: 2302,
				livemode: false,
			}),
			new Date("2026-12-10T10:20:30Z"),
		);
		await post(
			money(site, "2026-12-10T10:30:00Z", {
				user_id: user,
				amount_minor: 2303,
				livemode: false,
			}),
			new Date("2026-12-10T10:30:30Z"),
		);
		expect(amounts(await moneyOf(site, { user }))).toEqual([2301]);
		expect(amounts(await moneyOf(site, { user }, { mode: "live" }))).toEqual([
			2301,
		]);
		expect(amounts(await moneyOf(site, { user }, { mode: "test" }))).toEqual([
			2302, 2303,
		]);
		const first = await journey(site, { user }, { mode: "test", limit: 1 });
		expect(first.body.next_cursor).not.toBeNull();
		expect(first.body.mode).toBe("test");
		const crossed = await journey(
			site,
			{ user },
			{ limit: 1, cursor: first.body.next_cursor },
		);
		expect(crossed.status).toBe(400);
		const kept = await journey(
			site,
			{ user },
			{ mode: "test", limit: 1, cursor: first.body.next_cursor },
		);
		expect(amounts(kept.body.items)).toEqual([2303]);
	});

	it("places money by when it moved, after a session and a server event of the same instant, and pages it with nothing missing and nothing repeated", async () => {
		const site = await newSite();
		await received(site, "2026-12-09T09:00:00Z");
		const user = fresh("acct");
		const t = "2026-12-10T10:00:00.000Z";
		const s = await session(site, t, { user });
		const server = await received(site, t, user);
		// Two payments at the same instant as the session, and one after.
		await post(
			money(site, t, { user_id: user, amount_minor: 2401 }),
			new Date("2026-12-10T10:00:30Z"),
		);
		await post(
			money(site, t, { user_id: user, amount_minor: 2402 }),
			new Date("2026-12-10T10:00:30Z"),
		);
		await post(
			money(site, "2026-12-10T11:00:00Z", {
				user_id: user,
				amount_minor: 2403,
			}),
			new Date("2026-12-10T11:00:30Z"),
		);
		const whole = await journey(site, { user });
		const keyOf = (i: Item) =>
			i.kind === "session"
				? `s ${i.session_id}`
				: i.kind === "server_event"
					? `x ${i.event_id}`
					: `r ${i.revenue_id}`;
		const keys = (whole.body.items as Item[]).map(keyOf);
		const same = (whole.body.items as Item[])
			.filter((i) => i.kind === "revenue" && i.amount_minor !== 2403)
			.map((i) => i.revenue_id as string);
		expect(same).toHaveLength(2);
		expect(keys).toEqual([
			`s ${s.id}`,
			`x ${server}`,
			...[...same].sort().map((id) => `r ${id}`),
			expect.stringMatching(/^r /),
		]);
		expect(amounts((whole.body.items as Item[]).slice(4))).toEqual([2403]);
		// One thing a page.
		const paged: string[] = [];
		let cursor: string | null = null;
		let pages = 0;
		do {
			const res = await journey(
				site,
				{ user },
				{ limit: 1, ...(cursor === null ? {} : { cursor }) },
			);
			expect(res.status).toBe(200);
			paged.push(...(res.body.items as Item[]).map(keyOf));
			cursor = res.body.next_cursor;
			pages++;
		} while (cursor !== null && pages < 20);
		expect(paged).toEqual(keys);
	});
});

describe("one rule for the actor of a revenue row (#210, #310)", () => {
	/** Every row of the list of revenue rows over the range, in one mode. */
	async function listed(site: Site, mode: "live" | "test") {
		const rows: {
			id: string;
			actor: { type: "user" | "visitor"; id: string } | null;
		}[] = [];
		let cursor: string | undefined;
		do {
			const res = await send(
				"POST",
				`/v1/sites/${site.id}/query/revenue/rows`,
				{
					range: { from: "2026-11-25", to: "2026-12-11" },
					mode,
					limit: 5,
					...(cursor === undefined ? {} : { cursor }),
				},
				headers.read,
			);
			expect(res.status).toBe(200);
			rows.push(...res.body.rows);
			cursor = res.body.next_cursor ?? undefined;
		} while (cursor !== undefined);
		return rows;
	}

	it("links every row of the list to the one journey that shows it, in both modes, and every row it does not link is on no journey", async () => {
		const site = await newSite();
		await received(site, "2026-11-26T09:00:00Z");
		const users = [fresh("acct"), fresh("acct"), fresh("acct")];
		const [u, other, linked] = users as [string, string, string];
		const ref = fresh("cus");
		const signedIn = await session(site, "2026-11-27T10:00:00Z", {
			user: linked,
		});
		const v = await session(site, "2026-11-27T11:00:00Z");
		const w = await session(site, "2026-11-27T12:00:00Z");
		const held = await session(site, "2026-11-27T13:00:00Z");
		let minute = 0;
		const at = () =>
			new Date(Date.UTC(2026, 10, 28, 10, minute++)).toISOString();
		const write = async (extra: Record<string, unknown>) => {
			const body = money(site, at(), extra);
			await post(body, new Date(new Date(body.occurred_at).getTime() + 30_000));
			return body;
		};
		for (const livemode of [true, false]) {
			// 1. An account id, and a refund of it that names another user.
			const paid = await write({ user_id: u, customer_ref: ref, livemode });
			await write({
				type: "refund",
				provider_object_id: fresh("re"),
				payment_object_id: paid.provider_object_id,
				user_id: other,
				livemode,
			});
			// 2. A checkout session linked to a user.
			await write({ ...ids(signedIn), livemode });
			// 3. A visitor's checkout session, and a dispute and its reversal
			// that name nothing.
			const checkout = await write({ ...ids(v), livemode });
			const dispute = fresh("dp");
			for (const type of ["dispute", "dispute_reversed"]) {
				await write({
					type,
					provider_object_id: dispute,
					payment_object_id: checkout.provider_object_id,
					livemode,
				});
			}
			// 4. A checkout session of a visitor id shared later, and a refund
			// of it that names nothing.
			const shared = await write({ ...ids(w), livemode });
			await write({
				type: "refund",
				provider_object_id: fresh("re"),
				payment_object_id: shared.provider_object_id,
				livemode,
			});
			// 5. A renewal tied only through its customer, and anonymous money.
			await write({ type: "renewal", customer_ref: ref, livemode });
			await write({ livemode });
			// 6. A refund that names nothing, of an account's payment.
			await write({
				type: "refund",
				provider_object_id: fresh("re"),
				payment_object_id: paid.provider_object_id,
				livemode,
			});
			// 7. A first invoice that holds its checkout session.
			const invoice = await write({ livemode });
			await scratch().pool.query(
				"update revenue_events set held_session_id = $1 where provider_object_id = $2",
				[held.id, invoice.provider_object_id],
			);
		}
		await markShared(site, w.visitor, "2026-11-29T00:00:00Z");
		const actors: Actor[] = [
			...users.map((user) => ({ user })),
			...[signedIn, v, w, held].map((s) => ({ visitor: s.visitor })),
		];
		const key = (a: Actor) =>
			"user" in a ? `user ${a.user}` : `visitor ${a.visitor.toString("hex")}`;
		for (const mode of ["live", "test"] as const) {
			const rows = await listed(site, mode);
			expect(rows).toHaveLength(12);
			// Where each row is shown, over every actor of the fixture.
			const shownOn = new Map<string, string[]>();
			for (const actor of actors) {
				let cursor: string | undefined;
				do {
					const res = await journey(site, actor, {
						mode,
						limit: 3,
						...(cursor === undefined ? {} : { cursor }),
					});
					expect(res.status).toBe(200);
					for (const item of res.body.items as Item[]) {
						if (item.kind !== "revenue") continue;
						const list = shownOn.get(item.revenue_id as string) ?? [];
						list.push(key(actor));
						shownOn.set(item.revenue_id as string, list);
					}
					cursor = res.body.next_cursor ?? undefined;
				} while (cursor !== undefined);
			}
			const linkedRows = rows.filter((row) => row.actor !== null);
			for (const row of rows) {
				const expected =
					row.actor === null
						? []
						: [
								row.actor.type === "user"
									? `user ${row.actor.id}`
									: `visitor ${row.actor.id}`,
							];
				expect(shownOn.get(row.id) ?? [], `${mode} ${row.id}`).toEqual(
					expected,
				);
			}
			// The fixture has rows of each kind: the account's payment, the
			// refund naming another user, the linked session, the visitor's
			// checkout, dispute and reversal, and the account's refund that
			// names nothing.
			expect(linkedRows).toHaveLength(7);
		}
	});
});
