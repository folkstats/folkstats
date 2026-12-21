import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { createIdentityLinker, type IdentityLinker } from "./identity-links.js";
import { lateResolutionJob } from "./jobs/schedules.js";
import {
	createLateResolution,
	type LateResolution,
} from "./late-resolution.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { RecomputeTooLong } from "./store/revenue-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Late resolution and the three kinds of unexplained money (#24) on a real
 * database. Money is posted through `POST /v1/revenue`, sessions, links and
 * events are written straight into their tables, and the three triggers are
 * driven with a clock the tests hold, a link through the identity linker, the
 * pass through the job, and the recompute through its route.
 *
 * Every answer below is worked out by hand from the fixture of its test. No
 * test reads the real clock to decide a result or waits in real time.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const logs = captureLogger();

let port = 0;
let close: () => Promise<void> = async () => {};
let sites: PgSiteStore;
let revenue: PgRevenueStore;
let late: LateResolution;
let linker: IdentityLinker;
let headers: {
	revenue: { authorization: string };
	read: { authorization: string };
	manage: { authorization: string };
};
/** The server's clock. A test moves it. */
let clock = new Date("2026-12-12T12:00:00.000Z");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	revenue = new PgRevenueStore(scratch().pool);
	const keys = new PgKeyStore(scratch().pool);
	headers = {
		revenue: (await testKey(keys, { scopes: ["revenue"] })).headers,
		read: (await testKey(keys, { scopes: ["read"] })).headers,
		manage: (await testKey(keys, { scopes: ["manage"] })).headers,
	};
	const store = new PgEventStore(scratch().pool);
	const visitors = createVisitorResolver({ store });
	late = createLateResolution({ sites, store: revenue, logger: logs.logger });
	// The linker an identify goes through, with the hook the server gives it.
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
			now: () => clock,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	// No trigger failed quietly.
	expect(
		logs.lines.filter((l) => l.includes("late_resolution_failed")),
	).toEqual([]);
});

let serial = 0;
const fresh = (what: string) => `${what}_${++serial}`;

async function newSite(settings: Record<string, number> = {}): Promise<Site> {
	const slug = `s${++serial}`;
	return await sites.create({
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { ...settings, analytics_mode: "extended" },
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

/** Posts money at the server's clock `at`, and gives back the answer's body. */
async function post(body: Record<string, unknown>, at = clock) {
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

/** One session, and its link when it names a user. */
async function session(
	site: Site,
	at: string,
	channel: string | null,
	user?: string,
) {
	const id = randomUUID();
	const visitor = randomBytes(16);
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, utm_campaign, landing_page, rules_version)
		values ($1, $2, $3, $4, $4, '/', '/', 1, 1, 0, true, $5, null, null, '/', $6)`,
		[id, site.id, visitor, new Date(at), channel, channel === null ? null : 2],
	);
	if (user !== undefined) await linkInTable(site, { id, visitor }, user, at);
	return { id, visitor, at: new Date(at) };
}

/** A link written straight into the table, as if no trigger ran for it. */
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

/** A link made through the identity linker, which runs the link trigger. */
async function linkNow(
	site: Site,
	s: { id: string; visitor: Buffer; at: Date },
	user: string,
	at: Date,
) {
	return await linker.linkStoredSession({
		session: {
			id: s.id,
			siteId: site.id,
			visitorId: s.visitor,
			lastActivityAt: s.at,
		},
		userId: user,
		proof: "backend",
		at,
	});
}

/** An event the site received, which starts its collecting. */
async function received(site: Site, at: string, user: string | null = null) {
	await scratch().pool.query(
		`insert into events (received_at, type, site_id, name, origin, user_id)
		values ($1, 'event', $2, 'signup', $3, $4)`,
		[new Date(at), site.id, user === null ? "browser" : "server", user],
	);
}

interface Stored {
	state: string | null;
	basis: string | null;
	first: string | null;
	last: string | null;
	firstSession: string | null;
	attributedAt: string | null;
}

async function row(site: Site, objectId: string): Promise<Stored> {
	const { rows } = await scratch().pool.query(
		`select attribution_state, attribution_basis, first_channel, last_channel,
			first_session_id, attributed_at
		from revenue_events where site_id = $1 and provider_object_id = $2`,
		[site.id, objectId],
	);
	const r = rows[0];
	return {
		state: r.attribution_state,
		basis: r.attribution_basis,
		first: r.first_channel,
		last: r.last_channel,
		firstSession: r.first_session_id,
		attributedAt: r.attributed_at?.toISOString() ?? null,
	};
}

async function customer(site: Site, ref: string) {
	const { rows } = await scratch().pool.query(
		`select attribution_state as state, attribution_basis as basis, first_channel as first
		from customers where site_id = $1 and customer_ref = $2`,
		[site.id, ref],
	);
	return rows[0];
}

/** Every revenue row of a site, whole, to compare two runs. */
async function snapshotOf(site: Site) {
	const { rows } = await scratch().pool.query(
		`select provider_object_id, type, attribution_state, attribution_basis,
			attributed_at, first_channel, first_session_id, last_channel, last_session_id
		from revenue_events where site_id = $1 order by provider_object_id, type`,
		[site.id],
	);
	return rows;
}

describe("a link resolves the money that came before it (#24)", () => {
	it("attributes money posted first when the identify comes an hour later", async () => {
		const site = await newSite();
		await received(site, "2026-12-12T09:00:00Z");
		const user = fresh("acct");
		// The person arrives from a newsletter, not identified yet.
		const s = await session(site, "2026-12-12T10:00:00Z", "email");
		const paid = money(site, "2026-12-12T10:10:00Z", { user_id: user });
		const answer = await post(paid, new Date("2026-12-12T10:10:30Z"));
		// The account is known and has no session yet.
		expect(answer.attribution).toEqual({
			state: "no_web_session",
			basis: "user",
		});
		// An hour later the site's backend identifies the person.
		const at = new Date("2026-12-12T11:10:00Z");
		expect(await linkNow(site, s, user, at)).toBe("linked");
		expect(await row(site, paid.provider_object_id)).toEqual({
			state: "attributed",
			basis: "user",
			first: "email",
			last: "email",
			firstSession: s.id,
			attributedAt: at.toISOString(),
		});
	});

	it("resolves a user's earlier money when a payment links its checkout session", async () => {
		const site = await newSite();
		await received(site, "2026-12-12T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-12T10:00:00Z", "social");
		const first = money(site, "2026-12-12T10:10:00Z", { user_id: user });
		await post(first, new Date("2026-12-12T10:10:30Z"));
		expect((await row(site, first.provider_object_id)).state).toBe(
			"no_web_session",
		);
		// The second payment names the checkout's ids, which links the session.
		await post(
			money(site, "2026-12-12T11:00:00Z", {
				user_id: user,
				visitor_id: s.visitor.toString("hex"),
				session_id: s.id,
			}),
			new Date("2026-12-12T11:00:30Z"),
		);
		expect(await row(site, first.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "user",
			first: "social",
		});
	});

	it("gives a renewal stored before its customer had touches the customer's touches on the same link", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		const ref = fresh("cus");
		const s = await session(site, "2026-12-02T10:00:00Z", "search");
		const first = money(site, "2026-12-02T10:10:00Z", {
			user_id: user,
			customer_ref: ref,
		});
		await post(first, new Date("2026-12-02T10:11:00Z"));
		const renewal = money(site, "2026-12-09T10:10:00Z", {
			type: "renewal",
			customer_ref: ref,
		});
		await post(renewal, new Date("2026-12-09T10:11:00Z"));
		// The renewal copied the customer's empty snapshot, and its kind.
		expect(await row(site, renewal.provider_object_id)).toMatchObject({
			state: "no_web_session",
			basis: "customer",
		});
		expect(await customer(site, ref)).toMatchObject({
			state: "no_web_session",
		});
		await linkNow(site, s, user, new Date("2026-12-10T08:00:00Z"));
		expect(await row(site, first.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "user",
			first: "search",
		});
		expect(await customer(site, ref)).toMatchObject({
			state: "attributed",
			first: "search",
		});
		expect(await row(site, renewal.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "customer",
			first: "search",
		});
	});

	it("leaves a row attributed through the checkout session alone as it is when the user arrives later", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		// An earlier session of the user, which would be the first touch through the user.
		await session(site, "2026-12-01T10:00:00Z", "paid", user);
		const s = await session(site, "2026-12-05T10:00:00Z", "referral");
		const paid = money(site, "2026-12-05T10:10:00Z", {
			visitor_id: s.visitor.toString("hex"),
			session_id: s.id,
		});
		await post(paid, new Date("2026-12-05T10:11:00Z"));
		const before = await row(site, paid.provider_object_id);
		expect(before).toMatchObject({ state: "attributed", basis: "session" });
		await linkNow(site, s, user, new Date("2026-12-05T11:00:00Z"));
		expect(await row(site, paid.provider_object_id)).toEqual(before);
	});
});

describe("the scheduled pass (#24)", () => {
	it("attributes money posted first when the link comes without a trigger", async () => {
		const site = await newSite();
		await received(site, "2026-12-12T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-12T10:00:00Z", "email");
		const paid = money(site, "2026-12-12T10:10:00Z", { user_id: user });
		await post(paid, new Date("2026-12-12T10:10:30Z"));
		await linkInTable(site, s, user, "2026-12-12T11:10:00Z");
		expect((await row(site, paid.provider_object_id)).state).toBe(
			"no_web_session",
		);
		const now = new Date("2026-12-12T12:00:00Z");
		await lateResolutionJob(late).run({ now });
		expect(await row(site, paid.provider_object_id)).toEqual({
			state: "attributed",
			basis: "user",
			first: "email",
			last: "email",
			firstSession: s.id,
			attributedAt: now.toISOString(),
		});
	});

	it("gives a refund stored before its payment the payment's touches", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		await session(site, "2026-12-02T10:00:00Z", "search", user);
		const objectId = fresh("in");
		const refund = money(site, "2026-12-04T10:00:00Z", {
			type: "refund",
			amount_minor: 1000,
			payment_object_id: objectId,
		});
		await post(refund, new Date("2026-12-04T10:01:00Z"));
		expect(await row(site, refund.provider_object_id)).toMatchObject({
			state: "unattributed",
			basis: null,
		});
		await post(
			{
				...money(site, "2026-12-03T10:00:00Z", { user_id: user }),
				provider_object_id: objectId,
			},
			new Date("2026-12-04T10:02:00Z"),
		);
		await late.settle({ now: new Date("2026-12-04T11:00:00Z") });
		expect(await row(site, refund.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "payment",
			first: "search",
		});
	});

	it("resolves only the rows received inside the settle window, and gives rows with no state one whatever their age", async () => {
		const site = await newSite({ attribution_settle_days: 2 });
		await received(site, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-11-02T10:00:00Z", "email");
		const old = money(site, "2026-11-02T10:10:00Z", { user_id: user });
		await post(old, new Date("2026-11-02T10:11:00Z"));
		const recent = money(site, "2026-11-09T10:10:00Z", { user_id: user });
		await post(recent, new Date("2026-11-09T10:11:00Z"));
		// A row stored before attribution existed, received long ago.
		const ancient = money(site, "2026-11-03T10:10:00Z", { user_id: user });
		await post(ancient, new Date("2026-11-03T10:11:00Z"));
		await scratch().pool.query(
			`update revenue_events set attribution_state = null, attribution_basis = null,
				attributed_at = null where provider_object_id = $1`,
			[ancient.provider_object_id],
		);
		await linkInTable(site, s, user, "2026-11-10T08:00:00Z");
		// Two days after the recent one was received, eight after the old one.
		const run = await late.settle({ now: new Date("2026-11-10T09:00:00Z") });
		expect(run.complete).toBe(true);
		expect((await row(site, recent.provider_object_id)).state).toBe(
			"attributed",
		);
		expect((await row(site, ancient.provider_object_id)).state).toBe(
			"attributed",
		);
		expect((await row(site, old.provider_object_id)).state).toBe(
			"no_web_session",
		);
	});

	it("works in batches of a given size, stops at its row limit and goes on from there in the next run", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-12-02T10:00:00Z", "email");
		const ids: string[] = [];
		for (let i = 0; i < 7; i++) {
			const paid = money(site, `2026-12-0${3 + (i % 5)}T10:00:00Z`, {
				user_id: user,
			});
			ids.push(paid.provider_object_id);
			await post(paid, new Date("2026-12-08T10:00:00Z"));
		}
		await linkInTable(site, s, user, "2026-12-08T11:00:00Z");
		const now = new Date("2026-12-08T12:00:00Z");
		// This test's site is not the only one, so the limit stops the run
		// somewhere. Runs go on until one completes, and each looks at no more
		// than its limit and a batch.
		let runs = 0;
		for (;;) {
			const run = await late.settle({ now, batchSize: 2, maxRows: 4 });
			runs++;
			expect(run.examined).toBeLessThanOrEqual(4 + 2);
			if (run.complete) break;
			expect(runs).toBeLessThan(100);
		}
		for (const id of ids) {
			expect((await row(site, id)).state).toBe("attributed");
		}
	});

	it("writes nothing on a pass with nothing to resolve", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const paid = money(site, "2026-12-02T10:00:00Z", {
			user_id: fresh("acct"),
		});
		await post(paid, new Date("2026-12-02T10:01:00Z"));
		await late.settle({ now: new Date("2026-12-02T11:00:00Z") });
		const before = await snapshotOf(site);
		const again = await late.settle({ now: new Date("2026-12-02T12:00:00Z") });
		expect(again.changed).toBe(0);
		expect(await snapshotOf(site)).toEqual(before);
	});

	it("gives the rows of one pass when two passes run at once and a repeat arrives between them, with no deadlock", async () => {
		for (let round = 0; round < 3; round++) {
			const site = await newSite();
			await received(site, "2026-12-01T09:00:00Z");
			const objects: Record<string, unknown>[] = [];
			const sessions: [Awaited<ReturnType<typeof session>>, string][] = [];
			for (let c = 0; c < 4; c++) {
				const user = fresh("acct");
				const ref = fresh("cus");
				sessions.push([
					await session(site, "2026-12-02T10:00:00Z", "email"),
					user,
				]);
				const first = money(site, "2026-12-03T10:00:00Z", {
					user_id: user,
					customer_ref: ref,
				});
				objects.push(first);
				await post(first, new Date("2026-12-03T10:01:00Z"));
				for (let r = 0; r < 3; r++) {
					await post(
						money(site, `2026-12-0${4 + r}T10:00:00Z`, {
							type: "renewal",
							customer_ref: ref,
						}),
						new Date("2026-12-07T10:00:00Z"),
					);
				}
			}
			for (const [s, user] of sessions) {
				await linkInTable(site, s, user, "2026-12-07T11:00:00Z");
			}
			const now = new Date("2026-12-07T12:00:00Z");
			const [one, two] = await Promise.all([
				late.settle({ now, batchSize: 3 }),
				late.settle({ now, batchSize: 3 }),
				// A repeat that adds a settled amount, in the middle of the passes.
				post(
					{
						...objects[0],
						settled_amount_minor: 4500,
						settled_currency: "EUR",
					},
					now,
				),
			]);
			// Each row changed once, by one of the two passes, or by a third pass
			// for a row the first two skipped while the repeat held it.
			const third = await late.settle({ now });
			expect(one.changed + two.changed + third.changed).toBe(16);
			const rows = await snapshotOf(site);
			expect(rows).toHaveLength(16);
			for (const r of rows) {
				expect(r.attribution_state).toBe("attributed");
				expect(r.first_channel).toBe("email");
				expect(r.attribution_basis).toBe(
					r.type === "payment" ? "user" : "customer",
				);
			}
		}
	});
});

describe("money a Stripe subscription stores before its story (#264)", () => {
	/** A site with an event, a user with a labelled session and a customer. */
	async function subscriber(site: Site, channel: string) {
		const user = fresh("acct");
		const s = await session(site, "2026-12-02T09:00:00Z", channel, user);
		return { user, s, ref: fresh("cus"), sub: fresh("sub") };
	}

	it("resolves a renewal that arrived before its first payment, once the payment is attributed, to what it would be in order", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		// In order: the first payment, then the renewal.
		const a = await subscriber(site, "email");
		await post(
			money(site, "2026-12-02T10:00:00Z", {
				user_id: a.user,
				customer_ref: a.ref,
				subscription_ref: a.sub,
			}),
			new Date("2026-12-02T10:01:00Z"),
		);
		const inOrder = money(site, "2026-12-09T10:00:00Z", {
			type: "renewal",
			customer_ref: a.ref,
			subscription_ref: a.sub,
		});
		await post(inOrder, new Date("2026-12-09T10:01:00Z"));
		// Out of order: the renewal's webhook comes first, with no basis.
		const b = await subscriber(site, "email");
		const early = money(site, "2026-12-09T10:00:00Z", {
			type: "renewal",
			customer_ref: b.ref,
			subscription_ref: b.sub,
		});
		await post(early, new Date("2026-12-09T10:00:30Z"));
		expect(await row(site, early.provider_object_id)).toMatchObject({
			state: "unattributed",
			basis: null,
		});
		await post(
			money(site, "2026-12-02T10:00:00Z", {
				user_id: b.user,
				customer_ref: b.ref,
				subscription_ref: b.sub,
			}),
			new Date("2026-12-09T10:02:00Z"),
		);
		await late.settle({ now: new Date("2026-12-09T11:00:00Z") });
		const want = await row(site, inOrder.provider_object_id);
		const got = await row(site, early.provider_object_id);
		expect(want).toMatchObject({
			state: "attributed",
			basis: "customer",
			firstSession: a.s.id,
		});
		expect({ ...got, firstSession: null, attributedAt: null }).toEqual({
			...want,
			firstSession: null,
			attributedAt: null,
		});
		expect(got.firstSession).toBe(b.s.id);
	});

	it("leaves a first invoice whose checkout never came unexplained, and a late fill of its account still resolves it", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const a = await subscriber(site, "social");
		const invoice = money(site, "2026-12-02T10:00:00Z", {
			customer_ref: a.ref,
			subscription_ref: a.sub,
		});
		await post(invoice, new Date("2026-12-02T10:01:00Z"));
		const stored = await row(site, invoice.provider_object_id);
		expect(stored).toMatchObject({ state: "unattributed", basis: null });
		const run = await late.settle({ now: new Date("2026-12-02T11:00:00Z") });
		expect(run.complete).toBe(true);
		expect(await row(site, invoice.provider_object_id)).toEqual(stored);
		// The checkout's account arrives as a fill of the stored row.
		await post(
			{ ...invoice, user_id: a.user },
			new Date("2026-12-02T12:00:00Z"),
		);
		expect(await row(site, invoice.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "user",
			firstSession: a.s.id,
		});
	});

	it("ends a row that a pass and a fill reach at the same time as either would alone", async () => {
		for (let round = 0; round < 4; round++) {
			const site = await newSite();
			await received(site, "2026-12-01T09:00:00Z");
			const a = await subscriber(site, "search");
			const renewal = money(site, "2026-12-09T10:00:00Z", {
				type: "renewal",
				customer_ref: a.ref,
				subscription_ref: a.sub,
			});
			await post(renewal, new Date("2026-12-09T10:00:30Z"));
			await post(
				money(site, "2026-12-02T10:00:00Z", {
					user_id: a.user,
					customer_ref: a.ref,
					subscription_ref: a.sub,
				}),
				new Date("2026-12-09T10:02:00Z"),
			);
			// The pass would copy the customer's snapshot, and so would a fill
			// that names the account, because the customer's rule comes first.
			const now = new Date("2026-12-09T11:00:00Z");
			await Promise.all([
				late.settle({ now }),
				post({ ...renewal, user_id: fresh("acct") }, now),
			]);
			expect(await row(site, renewal.provider_object_id)).toMatchObject({
				state: "attributed",
				basis: "customer",
				first: "search",
				firstSession: a.s.id,
			});
		}
	});
});

describe("money of one customer at the same instant (review of #24)", () => {
	const T = "2026-12-03T10:00:00Z";

	it("explains an empty row by the customer's snapshot once a sibling at its instant gives the customer touches, when the sibling names the customer late", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const ref = fresh("cus");
		const u2 = fresh("acct");
		const s2 = await session(site, "2026-12-02T09:00:00Z", "email", u2);
		// S, attributed, stored first without the customer.
		const sMoney = money(site, T, { user_id: u2 });
		await post(sMoney, new Date("2026-12-03T10:01:00Z"));
		// R, an account with no session, gives the customer an empty snapshot.
		const rMoney = money(site, T, {
			user_id: fresh("acct"),
			customer_ref: ref,
		});
		await post(rMoney, new Date("2026-12-03T10:02:00Z"));
		expect((await row(site, rMoney.provider_object_id)).state).toBe(
			"no_web_session",
		);
		// A repeat of S names the customer, which takes S's touches.
		await post(
			{ ...sMoney, customer_ref: ref },
			new Date("2026-12-03T10:03:00Z"),
		);
		expect(await customer(site, ref)).toMatchObject({ state: "attributed" });
		const now = new Date("2026-12-03T11:00:00Z");
		await late.settle({ now });
		expect(await row(site, rMoney.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "customer",
			firstSession: s2.id,
		});
		const before = await snapshotOf(site);
		await late.settle({ now: new Date("2026-12-03T12:00:00Z") });
		expect(await snapshotOf(site)).toEqual(before);
	});

	it("explains both rows when the empty one is stored first and its sibling with touches names the customer at once", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const ref = fresh("cus");
		const u2 = fresh("acct");
		const s2 = await session(site, "2026-12-02T09:00:00Z", "email", u2);
		const rMoney = money(site, T, {
			user_id: fresh("acct"),
			customer_ref: ref,
		});
		await post(rMoney, new Date("2026-12-03T10:01:00Z"));
		const sMoney = money(site, T, { user_id: u2, customer_ref: ref });
		await post(sMoney, new Date("2026-12-03T10:02:00Z"));
		// S reads its own sessions and does not copy the empty snapshot of its instant.
		expect(await row(site, sMoney.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "user",
			firstSession: s2.id,
		});
		expect(await customer(site, ref)).toMatchObject({ state: "attributed" });
		await late.settle({ now: new Date("2026-12-03T11:00:00Z") });
		expect(await row(site, rMoney.provider_object_id)).toMatchObject({
			state: "attributed",
			basis: "customer",
			firstSession: s2.id,
		});
	});

	it("keeps two empty rows of one instant as they are, and resolves both when one of them resolves", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const ref = fresh("cus");
		const first = { user: fresh("acct"), money: {} as Record<string, unknown> };
		const second = {
			user: fresh("acct"),
			money: {} as Record<string, unknown>,
		};
		first.money = money(site, T, { user_id: first.user, customer_ref: ref });
		await post(first.money, new Date("2026-12-03T10:01:00Z"));
		second.money = money(site, T, { user_id: second.user, customer_ref: ref });
		await post(second.money, new Date("2026-12-03T10:02:00Z"));
		for (const r of [first, second]) {
			expect(
				(await row(site, r.money.provider_object_id as string)).state,
			).toBe("no_web_session");
		}
		// The second empty row did not take the place of the first one's
		// snapshot, which was taken when the first was received.
		const taken = await scratch().pool.query(
			"select attributed_at from customers where site_id = $1 and customer_ref = $2",
			[site.id, ref],
		);
		expect(taken.rows[0].attributed_at.toISOString()).toBe(
			"2026-12-03T10:01:00.000Z",
		);
		// The row that resolves is the one a late resolution reaches last in
		// its order, so its sibling copies the touches only if a second sweep
		// runs after the customer's snapshot moved.
		const ids = await scratch().pool.query(
			"select id, provider_object_id from revenue_events where site_id = $1 order by id",
			[site.id],
		);
		const lastObject = ids.rows[ids.rows.length - 1].provider_object_id;
		const [r1, r2, u1] =
			lastObject === first.money.provider_object_id
				? [first.money, second.money, first.user]
				: [second.money, first.money, second.user];
		const before = await snapshotOf(site);
		const customerBefore = await customer(site, ref);
		for (const hour of [11, 12]) {
			const run = await late.settle({
				now: new Date(`2026-12-03T${hour}:00:00Z`),
			});
			expect(run.complete).toBe(true);
			expect(await snapshotOf(site)).toEqual(before);
			expect(await customer(site, ref)).toEqual(customerBefore);
		}
		const s1 = await session(site, "2026-12-02T09:00:00Z", "social");
		await linkNow(site, s1, u1, new Date("2026-12-03T13:00:00Z"));
		expect(await row(site, r1.provider_object_id as string)).toMatchObject({
			state: "attributed",
			basis: "user",
			firstSession: s1.id,
		});
		expect(await row(site, r2.provider_object_id as string)).toMatchObject({
			state: "attributed",
			basis: "customer",
			firstSession: s1.id,
		});
	});
});

describe("two late resolutions at once (#24)", () => {
	it("never deadlock when they take one site's customers in crossing orders", async () => {
		const site = await newSite();
		await received(site, "2026-12-01T09:00:00Z");
		const c1 = fresh("cus");
		const c2 = fresh("cus");
		// Four renewals, received in this order. The first pass takes the first
		// two and resolves c2's before c1's, by when the money moved. The second
		// takes the last two and resolves c1's before c2's.
		const plan: [string, string, string][] = [
			[c1, "2026-12-05T10:00:00Z", "2026-12-06T10:00:01Z"],
			[c2, "2026-12-04T10:00:00Z", "2026-12-06T10:00:02Z"],
			[c1, "2026-12-04T10:00:00Z", "2026-12-06T10:00:03Z"],
			[c2, "2026-12-05T10:00:00Z", "2026-12-06T10:00:04Z"],
		];
		const objects: string[] = [];
		for (const [ref, at, receivedAt] of plan) {
			const renewal = money(site, at, { type: "renewal", customer_ref: ref });
			objects.push(renewal.provider_object_id);
			await post(renewal, new Date(receivedAt));
		}
		const second = (
			await scratch().pool.query(
				"select id, received_at from revenue_events where provider_object_id = $1",
				[objects[1]],
			)
		).rows[0];
		// A third transaction holds both customers, so both passes stop at their
		// first customer, and then go on at the same moment.
		const holder = await scratch().pool.connect();
		try {
			await holder.query("begin");
			await holder.query(
				"select 1 from customers where site_id = $1 and customer_ref = any($2) for update",
				[site.id, [c1, c2]],
			);
			const batch = (after: { receivedAt: Date; id: string } | null) =>
				revenue.settleBatch({
					siteId: site.id,
					part: "window",
					since: new Date("2026-12-01T00:00:00Z"),
					after,
					batchSize: 2,
					lookbackDays: 30,
					at: new Date("2026-12-06T11:00:00Z"),
				});
			const runs = Promise.allSettled([
				batch(null),
				batch({ receivedAt: second.received_at, id: second.id }),
			]);
			// Both wait on a customer's lock before the holder lets go.
			for (let i = 0; ; i++) {
				const { rows } = await scratch().pool.query(
					`select count(*)::int as n from pg_stat_activity
					where datname = current_database() and wait_event_type = 'Lock'`,
				);
				if (rows[0].n >= 2) break;
				expect(i).toBeLessThan(500);
				await new Promise((done) => setTimeout(done, 10));
			}
			await holder.query("commit");
			const outcomes = await runs;
			expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "fulfilled"]);
		} finally {
			holder.release();
		}
	});
});

describe("the three kinds of unexplained money (#24)", () => {
	it("puts money of an account that signed up through the API and paid from a browser nobody identified in no web session", async () => {
		const site = await newSite();
		const agent = fresh("acct");
		// The agent signs up through the API, which leaves a server event and no session.
		await received(site, "2026-12-01T09:00:00Z", agent);
		// Someone browses, and nobody identifies them.
		await session(site, "2026-12-01T09:30:00Z", "search");
		const paid = money(site, "2026-12-01T10:00:00Z", { user_id: agent });
		const answer = await post(paid, new Date("2026-12-01T10:01:00Z"));
		expect(answer.attribution).toEqual({
			state: "no_web_session",
			basis: "user",
		});
		const run = await late.settle({ now: new Date("2026-12-01T11:00:00Z") });
		expect(run.complete).toBe(true);
		expect((await row(site, paid.provider_object_id)).state).toBe(
			"no_web_session",
		);
	});

	it("puts a customer who paid before the site's first event in before install, and its renewals too", async () => {
		const site = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		const ref = fresh("cus");
		const user = fresh("acct");
		// Money from before the install, sent late, with an account that has no session.
		const first = money(site, "2026-10-01T10:00:00Z", {
			customer_ref: ref,
			user_id: user,
		});
		expect(
			(await post(first, new Date("2026-12-01T10:00:00Z"))).attribution,
		).toEqual({ state: "before_install", basis: "user" });
		const renewal = money(site, "2026-12-01T10:00:00Z", {
			type: "renewal",
			customer_ref: ref,
		});
		await post(renewal, new Date("2026-12-01T10:01:00Z"));
		expect(await row(site, renewal.provider_object_id)).toMatchObject({
			state: "before_install",
			basis: "customer",
		});
	});

	it("calls no money before install until the site has received an event, and the pass then names it", async () => {
		const site = await newSite();
		const paid = money(site, "2026-12-01T10:00:00Z");
		await post(paid, new Date("2026-12-01T10:01:00Z"));
		expect((await row(site, paid.provider_object_id)).state).toBe(
			"unattributed",
		);
		await received(site, "2026-12-02T09:00:00Z");
		await late.settle({ now: new Date("2026-12-02T10:00:00Z") });
		expect((await row(site, paid.provider_object_id)).state).toBe(
			"before_install",
		);
		const { rows } = await scratch().pool.query(
			"select collecting_since from sites where id = $1",
			[site.id],
		);
		expect(rows[0].collecting_since.toISOString()).toBe(
			"2026-12-02T09:00:00.000Z",
		);
	});

	it("counts each state as a sum over the stored rows, never as what is left of a total", async () => {
		const site = await newSite();
		const other = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		await received(other, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		await session(site, "2026-11-02T10:00:00Z", "email", user);
		const at = new Date("2026-12-01T10:00:00Z");
		// Live money of the site, by hand: 2 attributed, 1 before install,
		// 3 no web session, 2 unattributed, and 1 with no state.
		for (let i = 0; i < 2; i++) {
			await post(money(site, "2026-11-03T10:00:00Z", { user_id: user }), at);
		}
		await post(money(site, "2026-10-01T10:00:00Z"), at);
		for (let i = 0; i < 3; i++) {
			await post(
				money(site, "2026-11-03T10:00:00Z", { user_id: fresh("acct") }),
				at,
			);
		}
		for (let i = 0; i < 2; i++) {
			await post(money(site, "2026-11-03T10:00:00Z"), at);
		}
		const none = money(site, "2026-11-03T10:00:00Z");
		await post(none, at);
		await scratch().pool.query(
			`update revenue_events set attribution_state = null, attribution_basis = null,
				attributed_at = null where provider_object_id = $1`,
			[none.provider_object_id],
		);
		// Test money of the site and money of another site, which no count of
		// the site's live money may hold.
		for (let i = 0; i < 4; i++) {
			await post(money(site, "2026-11-03T10:00:00Z", { livemode: false }), at);
			await post(money(other, "2026-11-03T10:00:00Z"), at);
		}
		const live = await send(
			"GET",
			`/v1/sites/${site.id}/revenue/states`,
			undefined,
			headers.read,
		);
		expect(live.status).toBe(200);
		expect(live.body).toEqual({
			site_id: site.id,
			livemode: true,
			states: [
				{ state: "attributed", rows: 2 },
				{ state: "before_install", rows: 1 },
				{ state: "no_web_session", rows: 3 },
				{ state: "unattributed", rows: 3 },
			],
			held: [],
		});
		const test = await send(
			"GET",
			`/v1/sites/${site.id}/revenue/states?mode=test`,
			undefined,
			headers.read,
		);
		expect(test.body.states).toEqual([
			{ state: "attributed", rows: 0 },
			{ state: "before_install", rows: 0 },
			{ state: "no_web_session", rows: 0 },
			{ state: "unattributed", rows: 4 },
		]);
	});
});

describe("the recompute (#24)", () => {
	it("says how many rows it would change and writes nothing without confirm, then changes them with it", async () => {
		const site = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		const ref = fresh("cus");
		const s = await session(site, "2026-11-02T10:00:00Z", "email");
		// Received long before the settle window, so no pass looks at them.
		const first = money(site, "2026-11-02T10:10:00Z", {
			user_id: user,
			customer_ref: ref,
		});
		await post(first, new Date("2026-11-02T10:11:00Z"));
		const renewal = money(site, "2026-11-20T10:10:00Z", {
			type: "renewal",
			customer_ref: ref,
		});
		await post(renewal, new Date("2026-11-20T10:11:00Z"));
		const lost = money(site, "2026-11-21T10:10:00Z");
		await post(lost, new Date("2026-11-21T10:11:00Z"));
		await linkInTable(site, s, user, "2026-12-11T08:00:00Z");
		const before = await snapshotOf(site);
		const path = `/v1/sites/${site.id}/revenue/recompute`;
		const dry = await send("POST", path, {}, headers.manage);
		expect(dry).toEqual({
			status: 200,
			body: { site_id: site.id, applied: false, examined: 3, changed: 2 },
		});
		const none = await send("POST", path, undefined, headers.manage);
		expect(none.body).toEqual(dry.body);
		expect(await snapshotOf(site)).toEqual(before);
		const done = await send("POST", path, { confirm: true }, headers.manage);
		expect(done.body).toEqual({
			site_id: site.id,
			applied: true,
			examined: 3,
			changed: 2,
		});
		expect((await row(site, renewal.provider_object_id)).state).toBe(
			"attributed",
		);
		const again = await send("POST", path, { confirm: true }, headers.manage);
		expect(again.body).toMatchObject({ examined: 1, changed: 0 });
	});

	it("ends by its deadline with nothing written while another transaction holds a row", async () => {
		const site = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		const s = await session(site, "2026-11-02T10:00:00Z", "email");
		const paid = money(site, "2026-11-02T10:10:00Z", { user_id: user });
		await post(paid, new Date("2026-11-02T10:11:00Z"));
		await linkInTable(site, s, user, "2026-12-11T08:00:00Z");
		const before = await snapshotOf(site);
		const holder = await scratch().pool.connect();
		try {
			await holder.query("begin");
			await holder.query(
				"select 1 from revenue_events where provider_object_id = $1 for update",
				[paid.provider_object_id],
			);
			// The deadline is shorter than the wait for a lock the store allows
			// otherwise (2 s), so only a bound taken from the time left ends it
			// this soon. The real clock times the call, with a wide margin.
			// The server's own pool, which hears a connection that Postgres
			// ended at the deadline and drops it quietly, as in production.
			const bounded = createPool(scratch().url);
			const store = new PgRevenueStore(bounded);
			const started = performance.now();
			const error = await store
				.recompute({
					siteId: site.id,
					apply: true,
					lookbackDays: 30,
					at: new Date("2026-12-11T09:00:00Z"),
					deadlineMs: 300,
				})
				.then(
					() => null,
					(caught: unknown) => caught,
				);
			const took = performance.now() - started;
			await bounded.end();
			expect(error).toBeInstanceOf(RecomputeTooLong);
			expect(took).toBeLessThan(1_500);
		} finally {
			await holder.query("rollback");
			holder.release();
		}
		expect(await snapshotOf(site)).toEqual(before);
	});

	it("is refused to a key without manage, and to a key restricted to another site", async () => {
		const site = await newSite();
		const elsewhere = await newSite();
		const keys = new PgKeyStore(scratch().pool);
		const restricted = await testKey(keys, {
			scopes: ["read", "manage"],
			siteId: elsewhere.id,
		});
		const path = `/v1/sites/${site.id}/revenue/recompute`;
		expect(
			(await send("POST", path, { confirm: true }, headers.read)).status,
		).toBe(403);
		expect(
			(await send("POST", path, { confirm: true }, restricted.headers)).status,
		).toBe(404);
		expect(
			(
				await send(
					"GET",
					`/v1/sites/${site.id}/revenue/states`,
					undefined,
					restricted.headers,
				)
			).status,
		).toBe(404);
		expect(
			(await send("POST", path, { confirm: "yes" }, headers.manage)).status,
		).toBe(400);
	});
});

describe("a filled snapshot is fixed (#24)", () => {
	it("is never overwritten by a link, the pass or the recompute", async () => {
		const site = await newSite();
		await received(site, "2026-11-01T09:00:00Z");
		const user = fresh("acct");
		await session(site, "2026-11-05T10:00:00Z", "social", user);
		const paid = money(site, "2026-11-06T10:00:00Z", { user_id: user });
		await post(paid, new Date("2026-11-06T10:01:00Z"));
		const before = await row(site, paid.provider_object_id);
		expect(before.state).toBe("attributed");
		// An earlier session turns up, which would be a new first touch.
		const earlier = await session(site, "2026-11-02T10:00:00Z", "search");
		await linkNow(site, earlier, user, new Date("2026-11-06T11:00:00Z"));
		await late.settle({ now: new Date("2026-11-06T12:00:00Z") });
		const res = await send(
			"POST",
			`/v1/sites/${site.id}/revenue/recompute`,
			{ confirm: true },
			headers.manage,
		);
		expect(res.body).toMatchObject({ examined: 0, changed: 0 });
		expect(await row(site, paid.provider_object_id)).toEqual(before);
	});
});

describe("a refund held for its payment (#265)", () => {
	it("is inside the pass's window with its payment when it is released, however long it waited, and is attributed with it", async () => {
		const site = await newSite();
		const user = fresh("acct");
		const pi = fresh("pi");
		const refundId = fresh("re");
		const base = {
			siteId: site.id,
			provider: "stripe",
			livemode: true,
			currency: "EUR",
			settledAmountMinor: null,
			settledCurrency: null,
			customerRef: null,
			subscriptionRef: null,
			productRef: null,
		};
		// The refund waits 60 days, far longer than the settle window of 7.
		const held = await revenue.record({
			...base,
			providerObjectId: refundId,
			type: "refund",
			paymentObjectId: pi,
			occurredAt: new Date("2026-10-05T10:00:00Z"),
			receivedAt: new Date("2026-10-05T10:00:00Z"),
			amountMinor: 1200,
			amountWithTaxMinor: 1200,
			scaled: true,
			userId: null,
		});
		expect(held.outcome).toBe("held");
		// The payment, from before its refund, comes now and releases it. Its
		// account has no session yet.
		await revenue.record({
			...base,
			providerObjectId: pi,
			type: "payment",
			paymentObjectId: null,
			occurredAt: new Date("2026-10-01T10:00:00Z"),
			receivedAt: new Date("2026-12-04T10:00:00Z"),
			amountMinor: 1000,
			amountWithTaxMinor: 1200,
			userId: user,
		});
		expect((await row(site, pi)).state).toBe("no_web_session");
		expect((await row(site, refundId)).basis).toBe("payment");
		// The account's session is found later, with no link trigger, so only
		// the hourly pass can attribute the payment.
		await session(site, "2026-09-30T10:00:00Z", "search", user);
		await revenue.settleBatch({
			siteId: site.id,
			part: "window",
			since: new Date("2026-11-29T11:00:00Z"),
			after: null,
			batchSize: 200,
			lookbackDays: 30,
			at: new Date("2026-12-06T11:00:00Z"),
		});
		expect(await row(site, pi)).toMatchObject({
			state: "attributed",
			basis: "user",
			first: "search",
		});
		expect(await row(site, refundId)).toMatchObject({
			state: "attributed",
			basis: "payment",
			first: "search",
		});
	});
});
