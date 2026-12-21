import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createLateResolution } from "./late-resolution.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeLinkStore } from "./store/pg-stripe-link-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import type { Site } from "./store/site-store.js";
import { sealStripeSecret } from "./store/stripe-secret-store.js";
import {
	captureLogger,
	get,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "./test-helpers.js";
import {
	fakeCheckoutSession,
	fakeEvent,
	fakeInvoice,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Attribution (#18) on a real database: money resolved to an account, the
 * first touch and last touch copied onto the customer, renewals and refunds
 * inheriting them, and the walls that keep money from the wrong account.
 *
 * Sessions, links and shared marks are written straight into the tables, so
 * every answer below is worked out by hand from the fixture at the top of
 * each test. The site's lookback window is 30 days unless a test sets it.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

let port = 0;
let close: () => Promise<void> = async () => {};
let revenueHeaders: { authorization: string };
let readHeaders: { authorization: string };
let sites: PgSiteStore;
let a: Site;
let b: Site;
/**
 * A site with a Stripe endpoint and a lookback of 7 days (#36), for the
 * tests that send the same money through both doors.
 */
let c: Site;
/**
 * A site that sells subscriptions (#264), with a lookback of 7 days and the
 * account id in checkout metadata under `account`.
 */
let d: Site;
/** Sites that read the account id from subscription metadata, and none (review of #264). */
let e: Site;
let f: Site;
const encryptionKey = testEncryptionKey();
const stripeSecret = newSigningSecret();
/** The server's clock. A test moves it. */
let clock = new Date("2026-12-12T12:00:00.000Z");

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const owners = new PgOwnerStore(scratch().pool);
	sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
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
	c = await sites.create({
		...base,
		slug: "c",
		name: "C",
		hostnames: ["c.test"],
		settings: {
			analytics_mode: "extended",
			attribution_lookback_days: 7,
			stripe: {
				account_id_from: "client_reference_id",
				account_id_key: null,
				require_site_tag: false,
				products: [],
			},
		},
	});
	d = await sites.create({
		...base,
		slug: "d",
		name: "D",
		hostnames: ["d.test"],
		settings: {
			analytics_mode: "extended",
			attribution_lookback_days: 7,
			stripe: {
				account_id_from: "checkout_metadata",
				account_id_key: "account",
				require_site_tag: false,
				products: [],
			},
		},
	});
	e = await sites.create({
		...base,
		slug: "e",
		name: "E",
		hostnames: ["e.test"],
		settings: {
			analytics_mode: "extended",
			attribution_lookback_days: 7,
			stripe: {
				account_id_from: "subscription_metadata",
				account_id_key: "account",
				require_site_tag: false,
				products: [],
			},
		},
	});
	f = await sites.create({
		...base,
		slug: "f",
		name: "F",
		hostnames: ["f.test"],
		settings: { analytics_mode: "extended", attribution_lookback_days: 7 },
	});
	const stripeSecrets = new PgStripeSecretStore(scratch().pool);
	for (const site of [c, d, e, f]) {
		await stripeSecrets.put(
			site.id,
			true,
			sealStripeSecret(
				createSecretBox(encryptionKey),
				site.id,
				true,
				stripeSecret,
			),
			clock,
		);
	}
	const keys = new PgKeyStore(scratch().pool);
	revenueHeaders = (await testKey(keys, { scopes: ["revenue"] })).headers;
	readHeaders = (await testKey(keys, { scopes: ["read"] })).headers;
	const store = new PgEventStore(scratch().pool);
	const app = createApp(
		testOptions({
			owners,
			keys,
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			store,
			visitors: createVisitorResolver({ store }),
			revenue: new PgRevenueStore(scratch().pool),
			stripeSecrets,
			stripeLinks: new PgStripeLinkStore(scratch().pool),
			encryptionKey,
			now: () => clock,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

async function send(path: string, body: unknown, headers: object) {
	const text = JSON.stringify(body);
	const res = await get(port, path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
			...headers,
		},
		body: text,
	});
	return {
		status: res.status,
		body: JSON.parse(res.body.toString() || "null"),
	};
}

/** Runs `work` with the server's clock at `time`, then puts the clock back. */
async function whenReceived<T>(time: string, work: () => Promise<T>) {
	const before = clock;
	clock = new Date(time);
	try {
		return await work();
	} finally {
		clock = before;
	}
}

/**
 * Posts one revenue event and reads back what the row holds. The answer says
 * only the state and the basis (review of #18), so the touches are read from
 * the table: `stored` is the row's attribution in the shape the tests write.
 */
async function post(body: {
	provider_object_id: string;
	type: string;
	[key: string]: unknown;
}) {
	const res = await send("/v1/revenue", body, revenueHeaders);
	return {
		...res,
		stored:
			res.status === 200
				? await readAttribution(body.provider_object_id, body.type)
				: undefined,
	};
}

/** A row's attribution, from its columns, in the shape of the old answer. */
async function readAttribution(objectId: string, type: string) {
	const { rows } = await scratch().pool.query(
		`select attribution_state, attribution_basis,
			first_channel, first_source, first_campaign, first_landing_page, first_session_id,
			last_channel, last_source, last_campaign, last_landing_page, last_session_id
		from revenue_events where provider_object_id = $1 and type = $2`,
		[objectId, type],
	);
	const row = rows[0];
	if (row === undefined || row.attribution_state === null) return null;
	const touch = (side: "first" | "last") =>
		row[`${side}_channel`] === null
			? null
			: {
					channel: row[`${side}_channel`],
					source: row[`${side}_source`],
					campaign: row[`${side}_campaign`],
					landing_page: row[`${side}_landing_page`],
					session_id: row[`${side}_session_id`],
				};
	return {
		state: row.attribution_state,
		basis: row.attribution_basis,
		first_touch: touch("first"),
		last_touch: touch("last"),
	};
}

/**
 * The answer with the stored attribution in place of the answered one, after
 * a check that the answer said the stored state and basis and nothing else.
 */
function answered(res: Awaited<ReturnType<typeof post>>) {
	const said = res.body.attribution;
	if (said !== null) {
		expect(Object.keys(said).sort()).toEqual(["basis", "state"]);
		expect(said).toEqual({
			state: res.stored?.state,
			basis: res.stored?.basis,
		});
	}
	return { ...res.body, attribution: res.stored };
}

let serial = 0;
/** A unique word for this run, so tests never share a user or a customer. */
const fresh = (what: string) => `${what}_${++serial}`;

/** A live payment on a site at a time, with an object id of its own. */
const payment = (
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

interface SessionFixture {
	site?: Site;
	at: string;
	channel: string | null;
	source?: string | null;
	campaign?: string | null;
	landing?: string | null;
	visitor?: Buffer;
	user?: string;
}

/** Writes one session, and its link when it names a user. Gives its ids. */
async function session(fixture: SessionFixture) {
	const site = fixture.site ?? a;
	const id = randomUUID();
	const visitor = fixture.visitor ?? randomBytes(16);
	const at = new Date(fixture.at);
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce,
			channel, source, utm_campaign, landing_page, rules_version)
		values ($1, $2, $3, $4, $4, $5, $5, 1, 1, 0, true, $6, $7, $8, $5, $9)`,
		[
			id,
			site.id,
			visitor,
			at,
			fixture.landing ?? null,
			fixture.channel,
			fixture.source ?? null,
			fixture.campaign ?? null,
			fixture.channel === null ? null : 2,
		],
	);
	if (fixture.user !== undefined) {
		await scratch().pool.query(
			`insert into identity_links (session_id, site_id, visitor_id, user_id, linked_at, proof)
			values ($1, $2, $3, $4, $5, 'backend')`,
			[id, site.id, visitor, fixture.user, at],
		);
	}
	return { id, visitor, hex: visitor.toString("hex") };
}

async function markShared(site: Site, visitor: Buffer) {
	await scratch().pool.query(
		"insert into shared_visitors (site_id, visitor_id, marked_at) values ($1, $2, $3)",
		[site.id, visitor, new Date("2026-09-01T00:00:00Z")],
	);
}

/** The touch the answer carries for one session of the fixture. */
const touch = (
	channel: string,
	source: string | null,
	sessionId: string | null,
	campaign: string | null = null,
	landing: string | null = null,
) => ({
	channel,
	source,
	campaign,
	landing_page: landing,
	session_id: sessionId,
});

/** The stored attribution of one revenue row. */
async function storedRow(site: Site, objectId: string) {
	const { rows } = await scratch().pool.query(
		`select session_id, attribution_state, attribution_basis,
			first_channel, first_source, first_session_id,
			last_channel, last_source, last_session_id
		from revenue_events where site_id = $1 and provider_object_id = $2`,
		[site.id, objectId],
	);
	return rows[0];
}

async function storedCustomer(site: Site, ref: string, livemode = true) {
	const { rows } = await scratch().pool.query(
		`select attribution_state, attribution_basis,
			first_channel, first_source, first_campaign, first_landing_page, first_session_id,
			last_channel, last_source, last_campaign, last_landing_page, last_session_id
		from customers where site_id = $1 and customer_ref = $2 and livemode = $3`,
		[site.id, ref, livemode],
	);
	return rows[0];
}

/**
 * The account of most tests. Its linked sessions, by hand:
 *   s1 2026-08-01 search, Google, landing /blog    the first touch
 *   s2 2026-08-20 direct
 *   s3 2026-09-05 social, Twitter, campaign launch  the last touch at 30 days
 *   s4 2026-09-10 direct                            the last touch at 5 days
 *   s5 2026-09-20 paid, after the payment           never a touch of it
 * A payment on 2026-09-12 has a 30 day window from 2026-08-13, which holds
 * s2, s3 and s4. The latest that is not Direct is s3.
 */
async function account(site: Site = a) {
	const user = fresh("acct");
	const s1 = await session({
		site,
		at: "2026-08-01T09:00:00Z",
		channel: "search",
		source: "Google",
		landing: "/blog",
		user,
	});
	const s2 = await session({
		site,
		at: "2026-08-20T09:00:00Z",
		channel: "direct",
		user,
	});
	const s3 = await session({
		site,
		at: "2026-09-05T09:00:00Z",
		channel: "social",
		source: "Twitter",
		campaign: "launch",
		landing: "/launch",
		user,
	});
	const s4 = await session({
		site,
		at: "2026-09-10T09:00:00Z",
		channel: "direct",
		user,
	});
	await session({
		site,
		at: "2026-09-20T09:00:00Z",
		channel: "paid",
		source: "Google",
		user,
	});
	return { user, s1, s2, s3, s4 };
}

const PAID_AT = "2026-09-12T10:00:00Z";
const UNATTRIBUTED = {
	state: "unattributed",
	basis: null,
	first_touch: null,
	last_touch: null,
};

describe("resolving money to an account (#18)", () => {
	it("attributes a payment that only carries the account id, with no visitor ids at all", async () => {
		const { user, s1, s3 } = await account();
		const body = payment(a, PAID_AT, { user_id: user });
		const res = await post(body);
		expect(res.status).toBe(200);
		expect(answered(res)).toEqual({
			outcome: "stored",
			attribution: {
				state: "attributed",
				basis: "user",
				first_touch: touch("search", "Google", s1.id, null, "/blog"),
				last_touch: touch("social", "Twitter", s3.id, "launch", "/launch"),
			},
		});
		expect(await storedRow(a, body.provider_object_id)).toMatchObject({
			session_id: null,
			attribution_state: "attributed",
			attribution_basis: "user",
			first_session_id: s1.id,
			last_session_id: s3.id,
		});
	});

	it("attributes through the user with the earlier sessions when both the user and the checkout's ids are sent, and links the checkout session", async () => {
		const user = fresh("acct");
		// t1 is the user's own, from a newsletter. t2 is the checkout, Direct, and
		// not linked to anyone yet.
		const t1 = await session({
			at: "2026-08-25T09:00:00Z",
			channel: "email",
			source: "newsletter",
			user,
		});
		const t2 = await session({ at: "2026-09-12T09:50:00Z", channel: "direct" });
		const body = payment(a, PAID_AT, {
			user_id: user,
			visitor_id: t2.hex,
			session_id: t2.id,
		});
		// Received two hours after the money, so the session is in the window.
		const res = await whenReceived("2026-09-12T12:00:00Z", () => post(body));
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "user",
			first_touch: touch("email", "newsletter", t1.id),
			// t2 is Direct, so the newsletter session inside the window wins.
			last_touch: touch("email", "newsletter", t1.id),
		});
		const { rows } = await scratch().pool.query(
			"select user_id, proof from identity_links where session_id = $1",
			[t2.id],
		);
		expect(rows).toEqual([{ user_id: user, proof: "backend" }]);
		expect(await storedRow(a, body.provider_object_id)).toMatchObject({
			session_id: t2.id,
		});
	});

	it("counts the checkout session itself when the user has no earlier session", async () => {
		const user = fresh("acct");
		const checkout = await session({
			at: "2026-09-12T09:50:00Z",
			channel: "paid",
			source: "Google",
		});
		const res = await post(
			payment(a, PAID_AT, {
				user_id: user,
				visitor_id: checkout.hex,
				session_id: checkout.id,
			}),
		);
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "user",
			first_touch: touch("paid", "Google", checkout.id),
			last_touch: touch("paid", "Google", checkout.id),
		});
	});

	it("attributes a payment with the checkout's ids only to that session, and never to another session of the same visitor id", async () => {
		const visitor = randomBytes(16);
		// Earlier the same day, the same hash, from a referral. The hash is not an
		// identity, so this session must not be the first touch.
		await session({
			at: "2026-09-12T07:00:00Z",
			channel: "referral",
			source: "blog.example",
			visitor,
		});
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
			source: "Google",
			campaign: "brand",
			visitor,
		});
		const res = await post(
			payment(a, PAID_AT, {
				visitor_id: checkout.hex,
				session_id: checkout.id,
			}),
		);
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "session",
			first_touch: touch("paid", "Google", checkout.id, "brand"),
			last_touch: touch("paid", "Google", checkout.id, "brand"),
		});
	});

	it("attributes through the user a checkout session that an identify linked, when only the ids are sent", async () => {
		const { user, s1, s3 } = await account();
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "direct",
			user,
		});
		const res = await post(
			payment(a, PAID_AT, {
				visitor_id: checkout.hex,
				session_id: checkout.id,
			}),
		);
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "user",
			first_touch: touch("search", "Google", s1.id, null, "/blog"),
			last_touch: touch("social", "Twitter", s3.id, "launch", "/launch"),
		});
	});

	it("stores money that nothing resolves as unattributed, with no basis and no snapshot on the customer", async () => {
		const customer = fresh("cus");
		const res = await post(payment(a, PAID_AT, { customer_ref: customer }));
		expect(res.stored).toEqual(UNATTRIBUTED);
		expect(await storedCustomer(a, customer)).toMatchObject({
			attribution_state: null,
		});
	});

	it("resolves a stored row when a repeat brings the account id later", async () => {
		const { user, s1, s3 } = await account();
		const body = payment(a, PAID_AT);
		expect((await post(body)).stored).toEqual(UNATTRIBUTED);
		const res = await post({ ...body, user_id: user });
		expect(answered(res)).toEqual({
			outcome: "updated",
			attribution: {
				state: "attributed",
				basis: "user",
				first_touch: touch("search", "Google", s1.id, null, "/blog"),
				last_touch: touch("social", "Twitter", s3.id, "launch", "/launch"),
			},
		});
		// A duplicate answers what is stored and changes nothing.
		expect((await post({ ...body, user_id: user })).body).toEqual({
			...res.body,
			outcome: "duplicate",
		});
	});

	it("puts an account with no session before the money in no web session, with the user as its basis (#24)", async () => {
		const user = fresh("acct");
		await session({ at: "2026-10-01T09:00:00Z", channel: "search", user });
		const res = await post(payment(a, PAID_AT, { user_id: user }));
		expect(res.stored).toEqual({
			...UNATTRIBUTED,
			state: "no_web_session",
			basis: "user",
		});
	});

	it("keeps an account whose sessions before the money have no label unattributed, not no web session (#24)", async () => {
		const user = fresh("acct");
		await session({ at: "2026-09-01T09:00:00Z", channel: null, user });
		const res = await post(payment(a, PAID_AT, { user_id: user }));
		expect(res.stored).toEqual({ ...UNATTRIBUTED, basis: "user" });
	});
});

describe("the snapshot on the customer and what inherits it (#18)", () => {
	it("copies the first payment's touches onto the customer, and a renewal three months later inherits them", async () => {
		const { user, s1, s3 } = await account();
		const customer = fresh("cus");
		await post(payment(a, PAID_AT, { user_id: user, customer_ref: customer }));
		expect(await storedCustomer(a, customer)).toEqual({
			attribution_state: "attributed",
			attribution_basis: "user",
			first_channel: "search",
			first_source: "Google",
			first_campaign: null,
			first_landing_page: "/blog",
			first_session_id: s1.id,
			last_channel: "social",
			last_source: "Twitter",
			last_campaign: "launch",
			last_landing_page: "/launch",
			last_session_id: s3.id,
		});
		// A new session from a referral before the renewal. The renewal does not
		// resolve again, so it is not the last touch.
		await session({
			at: "2026-12-01T09:00:00Z",
			channel: "referral",
			source: "news.example",
			user,
		});
		const renewal = payment(a, "2026-12-12T10:00:00Z", {
			type: "renewal",
			user_id: user,
			customer_ref: customer,
		});
		const res = await post(renewal);
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "customer",
			first_touch: touch("search", "Google", s1.id, null, "/blog"),
			last_touch: touch("social", "Twitter", s3.id, "launch", "/launch"),
		});
	});

	it("gives a refund the same source as its payment, so it nets against it", async () => {
		const { user, s1, s3 } = await account();
		const paid = payment(a, PAID_AT, { user_id: user });
		await post(paid);
		const refund = {
			...payment(a, "2026-09-20T10:00:00Z"),
			type: "refund",
			amount_minor: 1000,
			payment_object_id: paid.provider_object_id,
		};
		const res = await post(refund);
		expect(answered(res)).toEqual({
			outcome: "stored",
			payment_known: true,
			attribution: {
				state: "attributed",
				basis: "payment",
				first_touch: touch("search", "Google", s1.id, null, "/blog"),
				last_touch: touch("social", "Twitter", s3.id, "launch", "/launch"),
			},
		});
	});

	it("gives a refund of an unknown payment the customer's snapshot", async () => {
		const { user, s3 } = await account();
		const customer = fresh("cus");
		await post(payment(a, PAID_AT, { user_id: user, customer_ref: customer }));
		const refund = {
			...payment(a, "2026-09-20T10:00:00Z"),
			type: "refund",
			customer_ref: customer,
			payment_object_id: fresh("in_unknown"),
		};
		const res = await post(refund);
		expect(res.body.payment_known).toBe(false);
		expect(res.stored).toMatchObject({
			state: "attributed",
			basis: "customer",
			last_touch: { session_id: s3.id },
		});
	});

	it("keeps the stored labels when the source rules change after the first payment", async () => {
		const { user, s1, s3 } = await account();
		const customer = fresh("cus");
		const paid = payment(a, PAID_AT, { user_id: user, customer_ref: customer });
		await post(paid);
		// A later rules version, or a recompute of the sessions (#111), labels
		// the sessions anew. The money keeps what it copied.
		await scratch().pool.query(
			"update sessions set channel = 'ai_assistant', source = 'ChatGPT', utm_campaign = null, rules_version = 3 where id = any($1)",
			[[s1.id, s3.id]],
		);
		expect(await storedRow(a, paid.provider_object_id)).toMatchObject({
			first_channel: "search",
			first_source: "Google",
			last_channel: "social",
			last_source: "Twitter",
		});
		expect(await storedCustomer(a, customer)).toMatchObject({
			first_channel: "search",
			last_channel: "social",
			last_campaign: "launch",
		});
		const renewal = payment(a, "2026-10-12T10:00:00Z", {
			type: "renewal",
			customer_ref: customer,
		});
		expect((await post(renewal)).stored).toMatchObject({
			first_touch: { channel: "search", source: "Google" },
			last_touch: { channel: "social", source: "Twitter", campaign: "launch" },
		});
	});

	it("leaves one snapshot when two first payments of one customer arrive at once, the one of the smaller id (#284)", async () => {
		for (let round = 0; round < 10; round++) {
			const customer = fresh("cus");
			const one = fresh("acct");
			const two = fresh("acct");
			const own = new Map<string, string>();
			own.set(
				one,
				(
					await session({
						at: "2026-09-01T09:00:00Z",
						channel: "search",
						source: "Google",
						user: one,
					})
				).id,
			);
			own.set(
				two,
				(
					await session({
						at: "2026-09-02T09:00:00Z",
						channel: "social",
						source: "Reddit",
						user: two,
					})
				).id,
			);
			// Every other round the customer is stored already, with no
			// snapshot, from money nothing resolved. In both kinds of round the
			// customer upsert of a first post already serializes the two, so
			// this test does not see the `for update` of `resolve`. The repeat
			// test below does.
			if (round % 2 === 1) {
				await post(payment(a, PAID_AT, { customer_ref: customer }));
			}
			const first = payment(a, PAID_AT, {
				user_id: one,
				customer_ref: customer,
			});
			const second = payment(a, PAID_AT, {
				user_id: two,
				customer_ref: customer,
			});
			const answers = await Promise.all([post(first), post(second)]);
			for (const answer of answers) expect(answer.status).toBe(200);
			const held = await storedCustomer(a, customer);
			expect(held.attribution_state).toBe("attributed");
			// Each keeps the touches of its own sessions, and the customer holds
			// the snapshot of the smaller provider object id (#284).
			for (const body of [first, second]) {
				const row = await storedRow(a, body.provider_object_id);
				expect(row.attribution_basis).toBe("user");
				expect(row.first_session_id).toBe(own.get(body === first ? one : two));
			}
			const winner =
				first.provider_object_id < second.provider_object_id ? first : second;
			expect(held.first_session_id).toBe(own.get(winner === first ? one : two));
		}
	});
});

describe("the lookback window (#18)", () => {
	it("changes last touch when the site's window is set twice", async () => {
		const { user, s3, s4 } = await account();
		const site = await sites.update(a.id, {
			settings: { attribution_lookback_days: 30 },
		});
		expect(site?.settings.attribution_lookback_days).toBe(30);
		const wide = await post(payment(a, PAID_AT, { user_id: user }));
		expect(wide.stored?.last_touch).toEqual(
			touch("social", "Twitter", s3.id, "launch", "/launch"),
		);
		// Five days from 2026-09-07 holds s4 only, which is Direct.
		await sites.update(a.id, { settings: { attribution_lookback_days: 5 } });
		const narrow = await post(payment(a, PAID_AT, { user_id: user }));
		expect(narrow.stored?.last_touch).toEqual(touch("direct", null, s4.id));
		// One day from 2026-09-11 holds no session, so last touch falls back to
		// Direct with no session.
		await sites.update(a.id, { settings: { attribution_lookback_days: 1 } });
		const none = await post(payment(a, PAID_AT, { user_id: user }));
		expect(none.stored?.last_touch).toEqual(touch("direct", null, null));
		await sites.update(a.id, { settings: { attribution_lookback_days: 30 } });
	});
});

describe("the walls around money (#18)", () => {
	it("never attributes through a visitor id that is marked as shared", async () => {
		const visitor = randomBytes(16);
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
			source: "Google",
			visitor,
		});
		await markShared(a, visitor);
		const only = payment(a, PAID_AT, {
			visitor_id: checkout.hex,
			session_id: checkout.id,
		});
		const res = await post(only);
		expect(res.status).toBe(200);
		expect(res.stored).toEqual(UNATTRIBUTED);
		expect(await storedRow(a, only.provider_object_id)).toMatchObject({
			session_id: null,
		});
		// With an account as well, the money goes through the account's own
		// sessions, and the shared session is neither counted nor linked.
		const user = fresh("acct");
		const own = await session({
			at: "2026-09-01T09:00:00Z",
			channel: "search",
			source: "Bing",
			user,
		});
		const both = payment(a, PAID_AT, {
			user_id: user,
			visitor_id: checkout.hex,
			session_id: checkout.id,
		});
		expect((await post(both)).stored).toEqual({
			state: "attributed",
			basis: "user",
			first_touch: touch("search", "Bing", own.id),
			last_touch: touch("search", "Bing", own.id),
		});
		const { rows } = await scratch().pool.query(
			"select 1 from identity_links where session_id = $1",
			[checkout.id],
		);
		expect(rows).toEqual([]);
	});

	it("does not credit an account with a checkout session that another user's link holds", async () => {
		const other = fresh("acct");
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
			source: "Google",
			user: other,
		});
		const user = fresh("acct");
		const res = await post(
			payment(a, PAID_AT, {
				user_id: user,
				visitor_id: checkout.hex,
				session_id: checkout.id,
			}),
		);
		// No session of the account counts, so it is "no web session" (#24).
		expect(res.stored).toEqual({
			...UNATTRIBUTED,
			state: "no_web_session",
			basis: "user",
		});
		// The link stays the other user's.
		const { rows } = await scratch().pool.query(
			"select user_id from identity_links where session_id = $1",
			[checkout.id],
		);
		expect(rows).toEqual([{ user_id: other }]);
	});

	it("ignores ids that name no session of the site, or a session under another visitor id", async () => {
		const elsewhere = await session({
			site: b,
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
		});
		const onB = await post(
			payment(a, PAID_AT, {
				visitor_id: elsewhere.hex,
				session_id: elsewhere.id,
			}),
		);
		expect(onB.status).toBe(200);
		expect(onB.stored).toEqual(UNATTRIBUTED);
		const here = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
		});
		const wrongVisitor = await post(
			payment(a, PAID_AT, {
				visitor_id: randomBytes(16).toString("hex"),
				session_id: here.id,
			}),
		);
		expect(wrongVisitor.stored).toEqual(UNATTRIBUTED);
	});

	it("never resolves through another site's links", async () => {
		const { user } = await account(a);
		const res = await post(payment(b, PAID_AT, { user_id: user }));
		// No session of the account counts, so it is "no web session" (#24).
		expect(res.stored).toEqual({
			...UNATTRIBUTED,
			state: "no_web_session",
			basis: "user",
		});
	});

	it("keeps test money's customer apart from live money's", async () => {
		const { user, s3 } = await account();
		const customer = fresh("cus");
		await post(payment(a, PAID_AT, { user_id: user, customer_ref: customer }));
		const test = await post(
			payment(a, PAID_AT, { customer_ref: customer, livemode: false }),
		);
		expect(test.stored).toEqual(UNATTRIBUTED);
		expect((await storedCustomer(a, customer, true)).last_session_id).toBe(
			s3.id,
		);
		expect((await storedCustomer(a, customer, false)).attribution_state).toBe(
			null,
		);
	});
});

describe("the paid filter of the actors list (#18)", () => {
	it("keeps the users and the visitors who paid, and leaves out test money and refunds", async () => {
		const site = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
			slug: "paid",
			name: "Paid",
			hostnames: ["paid.test"],
		});
		const payer = fresh("acct");
		await session({
			site,
			at: "2026-12-01T09:00:00Z",
			channel: "search",
			user: payer,
		});
		const browser = await session({
			site,
			at: "2026-12-02T09:00:00Z",
			channel: "paid",
		});
		const refunded = fresh("acct");
		await session({
			site,
			at: "2026-12-03T09:00:00Z",
			channel: "direct",
			user: refunded,
		});
		const tester = fresh("acct");
		await session({
			site,
			at: "2026-12-04T09:00:00Z",
			channel: "direct",
			user: tester,
		});
		const idle = await session({
			site,
			at: "2026-12-05T09:00:00Z",
			channel: "direct",
		});
		const at = "2026-12-06T10:00:00Z";
		await post(payment(site, at, { user_id: payer }));
		await post(
			payment(site, at, { visitor_id: browser.hex, session_id: browser.id }),
		);
		// Only a refund names this user, which is not a payment.
		await post({
			...payment(site, at, { user_id: refunded }),
			type: "refund",
			payment_object_id: fresh("in_gone"),
		});
		await post(payment(site, at, { user_id: tester, livemode: false }));
		// The list counts what was stored before its first page.
		clock = new Date(clock.getTime() + 60_000);
		const list = async (paid: boolean) => {
			const res = await send(
				`/v1/sites/${site.id}/query/actors`,
				{ range: { from: "2026-12-01", to: "2026-12-10" }, paid },
				readHeaders,
			);
			expect(res.status).toBe(200);
			return res.body.rows.map((row: { actor: string }) => row.actor).sort();
		};
		expect(await list(true)).toEqual([browser.hex, payer].sort());
		expect(await list(false)).toEqual([idle.hex, refunded, tester].sort());
	});
});

/** When the money the customer's snapshot came from moved, or null. */
async function snapshotFrom(site: Site, ref: string): Promise<string | null> {
	const { rows } = await scratch().pool.query(
		"select snapshot_occurred_at from customers where site_id = $1 and customer_ref = $2 and livemode",
		[site.id, ref],
	);
	const at = rows[0]?.snapshot_occurred_at as Date | null | undefined;
	return at === null || at === undefined ? null : at.toISOString();
}

async function linkOf(sessionId: string) {
	const { rows } = await scratch().pool.query(
		"select user_id from identity_links where session_id = $1",
		[sessionId],
	);
	return rows;
}

/**
 * The account of the order tests. A search session on 2026-08-01 and a
 * Reddit session on 2026-10-01. The first payment on 2026-09-12 has a 30 day
 * window from 2026-08-13, which holds no session, so its last touch is Direct
 * with no session. The renewal on 2026-10-05 has the Reddit session in its
 * window, nineteen days after the first payment.
 */
async function lateSessions() {
	const user = fresh("acct");
	const early = await session({
		at: "2026-08-01T09:00:00Z",
		channel: "search",
		source: "Google",
		user,
	});
	const late = await session({
		at: "2026-10-01T09:00:00Z",
		channel: "social",
		source: "Reddit",
		user,
	});
	return { user, early, late };
}

const FIRST_AT = "2026-09-12T10:00:00Z";
const RENEWED_AT = "2026-10-05T10:00:00Z";

describe("money that is stored out of order (review of #18)", () => {
	it("never gives a payment a snapshot taken from money that moved after it, when the renewal is stored first", async () => {
		const { user, early, late } = await lateSessions();
		const customer = fresh("cus");
		const renewalBody = payment(a, RENEWED_AT, {
			type: "renewal",
			user_id: user,
			customer_ref: customer,
		});
		const renewal = await post(renewalBody);
		expect(renewal.stored).toMatchObject({
			basis: "user",
			last_touch: { session_id: late.id },
		});
		expect(await snapshotFrom(a, customer)).toBe("2026-10-05T10:00:00.000Z");
		const first = await post(
			payment(a, FIRST_AT, { user_id: user, customer_ref: customer }),
		);
		// Resolved from its own sessions, never from the renewal's snapshot.
		expect(first.stored).toEqual({
			state: "attributed",
			basis: "user",
			first_touch: touch("search", "Google", early.id),
			last_touch: touch("direct", null, null),
		});
		// The customer's snapshot is now the one of its earliest money.
		expect(await snapshotFrom(a, customer)).toBe("2026-09-12T10:00:00.000Z");
		expect(await storedCustomer(a, customer)).toMatchObject({
			first_session_id: early.id,
			last_channel: "direct",
			last_session_id: null,
		});
		// The renewal stored first keeps what it had.
		expect(
			await readAttribution(renewalBody.provider_object_id, "renewal"),
		).toEqual(renewal.stored);
		const next = await post(
			payment(a, "2026-11-05T10:00:00Z", {
				type: "renewal",
				customer_ref: customer,
			}),
		);
		expect(next.stored).toMatchObject({
			basis: "customer",
			last_touch: { channel: "direct", session_id: null },
		});
	});

	it("lets a renewal stored after the first payment inherit it, in the usual order", async () => {
		const { user, early } = await lateSessions();
		const customer = fresh("cus");
		await post(payment(a, FIRST_AT, { user_id: user, customer_ref: customer }));
		const renewal = await post(
			payment(a, RENEWED_AT, {
				type: "renewal",
				user_id: user,
				customer_ref: customer,
			}),
		);
		expect(renewal.stored).toEqual({
			state: "attributed",
			basis: "customer",
			first_touch: touch("search", "Google", early.id),
			last_touch: touch("direct", null, null),
		});
		expect(await snapshotFrom(a, customer)).toBe("2026-09-12T10:00:00.000Z");
	});

	it("never gives a refund a snapshot taken from money that moved after it", async () => {
		const { user, early } = await lateSessions();
		const customer = fresh("cus");
		await post(
			payment(a, RENEWED_AT, {
				type: "renewal",
				user_id: user,
				customer_ref: customer,
			}),
		);
		// A refund of the first payment, which is not stored yet.
		const refund = await post({
			...payment(a, "2026-09-20T10:00:00Z", { customer_ref: customer }),
			type: "refund",
			payment_object_id: fresh("in_first"),
		});
		expect(refund.stored).toEqual(UNATTRIBUTED);
		await post(payment(a, FIRST_AT, { user_id: user, customer_ref: customer }));
		// A later refund copies the customer's snapshot, the first payment's.
		const later = await post({
			...payment(a, "2026-10-20T10:00:00Z", { customer_ref: customer }),
			type: "refund",
			payment_object_id: fresh("in_gone"),
		});
		expect(later.stored).toEqual({
			state: "attributed",
			basis: "customer",
			first_touch: touch("search", "Google", early.id),
			last_touch: touch("direct", null, null),
		});
	});

	it("gives a refund the snapshot of a customer whose first payment came before it, in the usual order", async () => {
		const { user, early } = await lateSessions();
		const customer = fresh("cus");
		await post(payment(a, FIRST_AT, { user_id: user, customer_ref: customer }));
		const refund = await post({
			...payment(a, "2026-09-20T10:00:00Z", { customer_ref: customer }),
			type: "refund",
			payment_object_id: fresh("in_other"),
		});
		expect(refund.stored).toMatchObject({
			basis: "customer",
			first_touch: { session_id: early.id },
		});
	});
});

describe("a customer named by a repeat (review of #18)", () => {
	it("gets the snapshot of the resolved row the repeat names it on, and its renewals inherit it", async () => {
		const { user, s1, s3 } = await account();
		const customer = fresh("cus");
		const body = payment(a, PAID_AT, { user_id: user });
		expect((await post(body)).stored?.basis).toBe("user");
		const filled = await post({ ...body, customer_ref: customer });
		expect(filled.body.outcome).toBe("updated");
		expect(await storedCustomer(a, customer)).toMatchObject({
			attribution_state: "attributed",
			attribution_basis: "user",
			first_session_id: s1.id,
			last_session_id: s3.id,
		});
		expect(await snapshotFrom(a, customer)).toBe("2026-09-12T10:00:00.000Z");
		const renewal = await post(
			payment(a, "2026-12-12T10:00:00Z", {
				type: "renewal",
				customer_ref: customer,
			}),
		);
		expect(renewal.stored).toMatchObject({
			state: "attributed",
			basis: "customer",
			last_touch: { session_id: s3.id },
		});
	});

	it("replaces a customer's snapshot from later money with the one of an earlier row the repeat names it on", async () => {
		const { user, early, late } = await lateSessions();
		const customer = fresh("cus");
		const first = payment(a, FIRST_AT, { user_id: user });
		await post(first);
		await post(
			payment(a, RENEWED_AT, {
				type: "renewal",
				user_id: user,
				customer_ref: customer,
			}),
		);
		expect(await storedCustomer(a, customer)).toMatchObject({
			last_session_id: late.id,
		});
		await post({ ...first, customer_ref: customer });
		expect(await storedCustomer(a, customer)).toMatchObject({
			first_session_id: early.id,
			last_session_id: null,
		});
		expect(await snapshotFrom(a, customer)).toBe("2026-09-12T10:00:00.000Z");
	});
});

describe("what a repeat resolves (review of #18)", () => {
	it("leaves a row with no basis as it is when the repeat only adds a settled amount", async () => {
		const { user } = await account();
		const customer = fresh("cus");
		const orphan = payment(a, PAID_AT, { customer_ref: customer });
		expect((await post(orphan)).stored).toEqual(UNATTRIBUTED);
		// The customer gets a snapshot from other money.
		await post(payment(a, PAID_AT, { user_id: user, customer_ref: customer }));
		const settled = await post({
			...orphan,
			settled_amount_minor: 4500,
			settled_currency: "EUR",
		});
		expect(settled.body.outcome).toBe("updated");
		expect(settled.stored).toEqual(UNATTRIBUTED);
	});

	it("keeps a row resolved through the checkout session when the user arrives later, as a row with a basis is fixed", async () => {
		const { user } = await account();
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
			source: "Google",
		});
		const body = payment(a, PAID_AT, {
			visitor_id: checkout.hex,
			session_id: checkout.id,
		});
		expect((await post(body)).stored?.basis).toBe("session");
		const later = await post({ ...body, user_id: user });
		expect(later.body.outcome).toBe("updated");
		expect(later.stored).toMatchObject({
			basis: "session",
			first_touch: { session_id: checkout.id },
		});
	});
});

describe("what a revenue key can do to identity (review of #18)", () => {
	it("leaves no link and no shared mark behind for test money, which still resolves through the checkout session", async () => {
		const other = fresh("acct");
		const visitor = randomBytes(16);
		await session({
			at: "2026-09-12T08:00:00Z",
			channel: "direct",
			visitor,
			user: other,
		});
		const checkout = await session({
			at: "2026-09-12T09:30:00Z",
			channel: "paid",
			source: "Google",
			visitor,
		});
		const user = fresh("acct");
		const res = await post(
			payment(a, PAID_AT, {
				livemode: false,
				user_id: user,
				visitor_id: checkout.hex,
				session_id: checkout.id,
			}),
		);
		expect(res.status).toBe(200);
		expect(res.stored).toMatchObject({
			state: "attributed",
			basis: "user",
			first_touch: { session_id: checkout.id },
		});
		expect(await linkOf(checkout.id)).toEqual([]);
		const { rows } = await scratch().pool.query(
			"select 1 from shared_visitors where site_id = $1 and visitor_id = $2",
			[a.id, visitor],
		);
		expect(rows).toEqual([]);
	});

	it("counts and stores a checkout session that started before the lookback window, and links nothing", async () => {
		// 31 days before the money, as with invoice terms or a trial.
		const old = await session({
			at: "2026-08-12T09:00:00Z",
			channel: "paid",
			source: "Google",
		});
		const body = payment(a, PAID_AT, {
			visitor_id: old.hex,
			session_id: old.id,
		});
		const res = await whenReceived("2026-09-12T12:00:00Z", () => post(body));
		expect(res.stored).toEqual({
			state: "attributed",
			basis: "session",
			first_touch: touch("paid", "Google", old.id),
			last_touch: touch("direct", null, null),
		});
		expect(await storedRow(a, body.provider_object_id)).toMatchObject({
			session_id: old.id,
		});
		// With a user as well it counts for the user, and is still not linked.
		const user = fresh("acct");
		const both = payment(a, PAID_AT, {
			user_id: user,
			visitor_id: old.hex,
			session_id: old.id,
		});
		const withUser = await whenReceived("2026-09-12T12:00:00Z", () =>
			post(both),
		);
		expect(withUser.stored).toMatchObject({
			basis: "user",
			first_touch: { session_id: old.id },
		});
		expect(await linkOf(old.id)).toEqual([]);
	});

	it("never links a session older than the window before the server received the money, whatever occurred_at says", async () => {
		const other = fresh("acct");
		const visitor = randomBytes(16);
		await session({
			at: "2026-03-01T08:00:00Z",
			channel: "direct",
			visitor,
			user: other,
		});
		const old = await session({
			at: "2026-03-01T09:00:00Z",
			channel: "paid",
			source: "Google",
			visitor,
		});
		// Live money backdated to five minutes after the old session.
		const res = await whenReceived("2026-12-12T12:00:00Z", () =>
			post(
				payment(a, "2026-03-01T09:05:00Z", {
					amount_minor: 0,
					user_id: fresh("acct"),
					visitor_id: old.hex,
					session_id: old.id,
				}),
			),
		);
		expect(res.status).toBe(200);
		expect(await linkOf(old.id)).toEqual([]);
		const { rows } = await scratch().pool.query(
			"select 1 from shared_visitors where site_id = $1 and visitor_id = $2",
			[a.id, visitor],
		);
		expect(rows).toEqual([]);
	});

	it("links a recent checkout session for honest live money", async () => {
		const recent = await session({
			at: "2026-12-12T11:00:00Z",
			channel: "paid",
			source: "Google",
		});
		const user = fresh("acct");
		await whenReceived("2026-12-12T12:00:00Z", () =>
			post(
				payment(a, "2026-12-12T11:30:00Z", {
					user_id: user,
					visitor_id: recent.hex,
					session_id: recent.id,
				}),
			),
		);
		expect(await linkOf(recent.id)).toEqual([{ user_id: user }]);
	});

	it("tells a revenue key nothing about the user it names beyond the state and the basis", async () => {
		const { user, s1, s3 } = await account();
		const res = await post(
			payment(a, PAID_AT, { user_id: user, livemode: false }),
		);
		expect(res.body.attribution).toEqual({
			state: "attributed",
			basis: "user",
		});
		const text = JSON.stringify(res.body);
		for (const secret of [
			s1.id,
			s3.id,
			"Google",
			"Twitter",
			"launch",
			"/blog",
		]) {
			expect(text).not.toContain(secret);
		}
	});
});

describe("the lock on the customer for repeats (review of #18)", () => {
	it("leaves one snapshot when two repeats bring two users to two rows of one customer at once, the one of the smaller id (#284)", async () => {
		for (let round = 0; round < 12; round++) {
			const customer = fresh("cus");
			const one = fresh("acct");
			const two = fresh("acct");
			const ownOne = await session({
				at: "2026-09-01T09:00:00Z",
				channel: "search",
				source: "Google",
				user: one,
			});
			const ownTwo = await session({
				at: "2026-09-02T09:00:00Z",
				channel: "social",
				source: "Reddit",
				user: two,
			});
			// Two rows of the customer that nothing resolves, at the same time.
			const first = payment(a, PAID_AT, { customer_ref: customer });
			const second = payment(a, PAID_AT, { customer_ref: customer });
			await post(first);
			await post(second);
			const answers = await Promise.all([
				post({ ...first, user_id: one }),
				post({ ...second, user_id: two }),
			]);
			for (const answer of answers) expect(answer.body.outcome).toBe("updated");
			const held = await storedCustomer(a, customer);
			expect(held.attribution_state).toBe("attributed");
			// Each row keeps its own sessions, and the customer holds the
			// snapshot of the smaller provider object id (#284).
			const own = (body: typeof first) =>
				body === first ? ownOne.id : ownTwo.id;
			for (const body of [first, second]) {
				const row = await storedRow(a, body.provider_object_id);
				expect(row.first_session_id, `round ${round}`).toBe(own(body));
			}
			const winner =
				first.provider_object_id < second.provider_object_id ? first : second;
			expect(held.first_session_id, `round ${round}`).toBe(own(winner));
		}
	});
});

describe("money through the Stripe webhook takes the same write as POST /v1/revenue (#36)", () => {
	/**
	 * A live checkout of site c delivered by the fake Stripe, signed at the
	 * server's clock. Its account id is in `client_reference_id` and its
	 * checkout ids in metadata, as site c's setting reads them.
	 */
	async function deliver(input: {
		paymentIntent: string;
		user: string;
		checkout: { id: string; hex: string };
		at: string;
	}) {
		const body = serializeEvent(
			fakeEvent({
				type: "checkout.session.completed",
				livemode: true,
				created: Date.parse(input.at) / 1000,
				object: fakeCheckoutSession({
					livemode: true,
					payment_intent: input.paymentIntent,
					client_reference_id: input.user,
					metadata: {
						mm_visitor_id: input.checkout.hex,
						mm_session_id: input.checkout.id,
					},
					amount_total: 2400,
					total_details: { amount_tax: 400 },
					currency: "eur",
				}),
			}),
		);
		const res = await get(port, `/v1/integrations/stripe/${c.id}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
				"stripe-signature": signatureHeader(body, [stripeSecret], {
					at: clock,
				}),
			},
			body,
		});
		return { status: res.status, body: JSON.parse(res.body.toString()) };
	}

	/** The same money as the route takes it. */
	const posted = (input: {
		paymentIntent: string;
		user: string;
		checkout: { id: string; hex: string };
		at: string;
	}) => ({
		site: c.siteKey,
		provider: "stripe",
		provider_object_id: input.paymentIntent,
		type: "payment",
		occurred_at: input.at,
		amount_minor: 2000,
		currency: "EUR",
		livemode: true,
		user_id: input.user,
		visitor_id: input.checkout.hex,
		session_id: input.checkout.id,
	});

	/**
	 * One account's history on site c, made fresh for each door: a search
	 * session 20 days before the money, a social session 5 days before and
	 * the checkout session (paid, Google) an hour before, not yet linked.
	 */
	async function history(
		checkoutAt: string,
		socialAt = "2026-09-07T09:00:00Z",
	) {
		const user = fresh("acct");
		const search = await session({
			site: c,
			at: "2026-08-23T09:00:00Z",
			channel: "search",
			source: "Google",
			user,
		});
		const social = await session({
			site: c,
			at: socialAt,
			channel: "social",
			source: "Twitter",
			user,
		});
		const checkout = await session({
			site: c,
			at: checkoutAt,
			channel: "paid",
			source: "Google",
		});
		return { user, search, social, checkout };
	}

	/** A stored row with its session ids named by their role in the history. */
	async function shape(
		objectId: string,
		roles: Awaited<ReturnType<typeof history>>,
	) {
		const row = await storedRow(c, objectId);
		const named = new Map([
			[roles.search.id, "search"],
			[roles.social.id, "social"],
			[roles.checkout.id, "checkout"],
		]);
		const { rows } = await scratch().pool.query(
			"select amount_minor, currency, user_id from revenue_events where site_id = $1 and provider_object_id = $2",
			[c.id, objectId],
		);
		return {
			...row,
			session_id: named.get(row.session_id) ?? row.session_id,
			first_session_id: named.get(row.first_session_id) ?? row.first_session_id,
			last_session_id: named.get(row.last_session_id) ?? row.last_session_id,
			amount: Number(rows[0].amount_minor),
			currency: rows[0].currency,
			user: rows[0].user_id === roles.user ? "the account" : rows[0].user_id,
			link: (await linkOf(roles.checkout.id)).map((link) =>
				link.user_id === roles.user ? "the account" : link.user_id,
			),
		};
	}

	it("attributes and links the same money the same way through both doors", async () => {
		const at = "2026-09-12T10:00:00Z";
		const route = await history("2026-09-12T09:00:00Z");
		const hook = await history("2026-09-12T09:00:00Z");
		const viaRoute = { paymentIntent: fresh("pi"), at, ...route };
		const viaHook = { paymentIntent: fresh("pi"), at, ...hook };
		await whenReceived("2026-09-12T12:00:00Z", async () => {
			const res = await send("/v1/revenue", posted(viaRoute), revenueHeaders);
			expect(res.status).toBe(200);
			const delivered = await deliver(viaHook);
			expect(delivered.status).toBe(200);
			expect(delivered.body).toEqual({ result: "recorded" });
		});
		const fromRoute = await shape(viaRoute.paymentIntent, route);
		const fromHook = await shape(viaHook.paymentIntent, hook);
		expect(fromHook).toEqual(fromRoute);
		// Worked out by hand. Site c looks back 7 days, so the search session
		// is the first touch and not the last, and the checkout session is
		// linked to the account because the money is live and recent.
		expect(fromRoute).toMatchObject({
			attribution_state: "attributed",
			attribution_basis: "user",
			first_session_id: "search",
			last_channel: "paid",
			last_session_id: "checkout",
			session_id: "checkout",
			amount: 2000,
			currency: "EUR",
			user: "the account",
			link: ["the account"],
		});
	});

	it("links no checkout session that started before the site's lookback, and looks back as far as the site says, through either door", async () => {
		const at = "2026-09-12T10:00:00Z";
		// The checkout session eight days before the server received the
		// money, past site c's 7, and the social session eleven days before.
		const route = await history("2026-09-04T09:00:00Z", "2026-09-01T09:00:00Z");
		const hook = await history("2026-09-04T09:00:00Z", "2026-09-01T09:00:00Z");
		const viaRoute = { paymentIntent: fresh("pi"), at, ...route };
		const viaHook = { paymentIntent: fresh("pi"), at, ...hook };
		await whenReceived("2026-09-12T12:00:00Z", async () => {
			await send("/v1/revenue", posted(viaRoute), revenueHeaders);
			await deliver(viaHook);
		});
		const fromRoute = await shape(viaRoute.paymentIntent, route);
		const fromHook = await shape(viaHook.paymentIntent, hook);
		expect(fromHook).toEqual(fromRoute);
		expect(fromRoute.link).toEqual([]);
		// No session started in the 7 days before the money, so the last
		// touch is Direct with no session. With 30 days it would be the
		// checkout session.
		expect(fromRoute).toMatchObject({
			last_channel: "direct",
			last_session_id: null,
			first_session_id: "search",
		});
	});
});

describe("a subscription's money through the Stripe webhook, in either order (#264)", () => {
	/** Sends one live event of site d, signed at the server's clock. */
	async function sendD(type: string, object: Record<string, unknown>) {
		const body = serializeEvent(fakeEvent({ type, livemode: true, object }));
		const res = await get(port, `/v1/integrations/stripe/${d.id}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
				"stripe-signature": signatureHeader(body, [stripeSecret], {
					at: clock,
				}),
			},
			body,
		});
		expect(res.status).toBe(200);
		return JSON.parse(res.body.toString()) as { result: string };
	}

	/**
	 * One account's history on site d: a search session 20 days before the
	 * money and the checkout session (paid, Google) an hour before, not yet
	 * linked. A subscription and its customer of its own.
	 */
	async function history() {
		const user = fresh("acct");
		const search = await session({
			site: d,
			at: "2026-08-23T09:00:00Z",
			channel: "search",
			source: "Google",
			user,
		});
		const checkout = await session({
			site: d,
			at: "2026-09-12T09:00:00Z",
			channel: "paid",
			source: "Google",
		});
		const subscription = fresh("sub");
		const customer = fresh("cus");
		const events = {
			checkout: fakeCheckoutSession({
				livemode: true,
				mode: "subscription",
				payment_intent: null,
				subscription,
				customer,
				metadata: {
					account: user,
					mm_visitor_id: checkout.hex,
					mm_session_id: checkout.id,
				},
			}),
			first: fakeInvoice(
				{
					subscription,
					customer,
					paidAt: "2026-09-12T10:00:00Z",
				},
				{ livemode: true },
			),
			renewal: fakeInvoice(
				{
					subscription,
					customer,
					billingReason: "subscription_cycle",
					paidAt: "2026-10-12T10:00:00Z",
				},
				{ livemode: true },
			),
		};
		return { user, search, checkout, customer, events };
	}

	/** A stored row with its session ids named by their role in the history. */
	async function shape(
		objectId: unknown,
		roles: Awaited<ReturnType<typeof history>>,
	) {
		const row = await storedRow(d, String(objectId));
		const named = new Map([
			[roles.search.id, "search"],
			[roles.checkout.id, "checkout"],
		]);
		const { rows } = await scratch().pool.query(
			"select type, amount_minor, user_id from revenue_events where site_id = $1 and provider_object_id = $2",
			[d.id, String(objectId)],
		);
		return {
			...row,
			session_id: named.get(row.session_id) ?? row.session_id,
			first_session_id: named.get(row.first_session_id) ?? row.first_session_id,
			last_session_id: named.get(row.last_session_id) ?? row.last_session_id,
			type: rows[0].type,
			amount: Number(rows[0].amount_minor),
			user: rows[0].user_id === roles.user ? "the account" : rows[0].user_id,
			link: (await linkOf(roles.checkout.id)).map((link) =>
				link.user_id === roles.user ? "the account" : link.user_id,
			),
		};
	}

	it("attributes and links the first payment the same whether the checkout or the invoice comes first, and the renewal inherits", async () => {
		const ordered = await history();
		const reversed = await history();
		await whenReceived("2026-09-12T12:00:00Z", async () => {
			expect(
				await sendD("checkout.session.completed", ordered.events.checkout),
			).toEqual({ result: "counted" });
			expect(await sendD("invoice.paid", ordered.events.first)).toEqual({
				result: "recorded",
			});
			expect(await sendD("invoice.paid", reversed.events.first)).toEqual({
				result: "recorded",
			});
			expect(
				await sendD("checkout.session.completed", reversed.events.checkout),
			).toEqual({ result: "recorded" });
		});
		await whenReceived("2026-10-12T12:00:00Z", async () => {
			await sendD("invoice.paid", ordered.events.renewal);
			await sendD("invoice.paid", reversed.events.renewal);
		});
		const first = await shape(ordered.events.first.id, ordered);
		expect(await shape(reversed.events.first.id, reversed)).toEqual(first);
		// Worked out by hand. The account's search session is the first touch,
		// the checkout session, an hour before, is the last, and it is linked
		// to the account because the money is live and recent.
		expect(first).toMatchObject({
			type: "payment",
			amount: 2000,
			attribution_state: "attributed",
			attribution_basis: "user",
			first_session_id: "search",
			last_session_id: "checkout",
			session_id: "checkout",
			user: "the account",
			link: ["the account"],
		});
		const renewal = await shape(ordered.events.renewal.id, ordered);
		expect(await shape(reversed.events.renewal.id, reversed)).toEqual(renewal);
		// The renewal carries no account and no ids, and copies the customer.
		expect(renewal).toMatchObject({
			type: "renewal",
			user: null,
			session_id: null,
			attribution_basis: "customer",
			first_session_id: "search",
			last_session_id: "checkout",
		});
		expect(await storedCustomer(d, ordered.customer)).toMatchObject({
			attribution_basis: "user",
			first_session_id: ordered.search.id,
		});
	});

	it("stores a first invoice whose checkout never comes as unattributed, a visible row", async () => {
		const lonely = await history();
		await whenReceived("2026-09-12T12:00:00Z", async () => {
			await sendD("invoice.paid", lonely.events.first);
		});
		expect(await shape(lonely.events.first.id, lonely)).toMatchObject({
			type: "payment",
			amount: 2000,
			attribution_state: "unattributed",
			attribution_basis: null,
			user: null,
			link: [],
		});
	});

	it("keeps a renewal delivered before its first payment unattributed, for late resolution (#24)", async () => {
		const early = await history();
		await whenReceived("2026-10-12T12:00:00Z", async () => {
			await sendD("invoice.paid", early.events.renewal);
		});
		await whenReceived("2026-10-12T12:05:00Z", async () => {
			await sendD("checkout.session.completed", early.events.checkout);
			await sendD("invoice.paid", early.events.first);
		});
		// The first payment is attributed as in any order. The renewal found no
		// customer snapshot when it was stored, and #18 never resolves a row
		// again on a later write that names nothing new, so it waits for #24.
		expect(await shape(early.events.first.id, early)).toMatchObject({
			attribution_basis: "user",
			user: "the account",
		});
		expect(await shape(early.events.renewal.id, early)).toMatchObject({
			type: "renewal",
			attribution_state: "unattributed",
			attribution_basis: null,
		});
	});
});

describe("the first payment ends the same in both orders, for each source of the account id (review of #264)", () => {
	async function sendTo(
		site: Site,
		type: string,
		object: Record<string, unknown>,
	) {
		const body = serializeEvent(fakeEvent({ type, livemode: true, object }));
		const res = await get(port, `/v1/integrations/stripe/${site.id}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
				"stripe-signature": signatureHeader(body, [stripeSecret], {
					at: clock,
				}),
			},
			body,
		});
		expect(res.status).toBe(200);
		return JSON.parse(res.body.toString()).result as string;
	}

	/**
	 * A history made as the recipe makes it: the account id and the checkout
	 * ids in the checkout's metadata and in the subscription's. `account:
	 * false` leaves the account id out of both, and `ids` names other ids
	 * than the checkout session's (#277).
	 */
	async function history(
		site: Site,
		options: {
			account?: boolean;
			ids?: { hex: string; id: string };
			checkoutIds?: { hex: string; id: string };
		} = {},
	) {
		const user = fresh("acct");
		const search = await session({
			site,
			at: "2026-08-23T09:00:00Z",
			channel: "search",
			source: "Google",
			user,
		});
		const checkout = await session({
			site,
			at: "2026-09-12T09:00:00Z",
			channel: "paid",
			source: "Google",
		});
		const subscription = fresh("sub");
		const customer = fresh("cus");
		const ids = options.ids ?? checkout;
		const metadata = {
			...(options.account === false ? {} : { account: user }),
			mm_visitor_id: ids.hex,
			mm_session_id: ids.id,
		};
		// The checkout's own ids, when a test names other ones than the
		// subscription's (#277).
		const theirs = options.checkoutIds ?? ids;
		const checkoutMetadata = {
			...metadata,
			mm_visitor_id: theirs.hex,
			mm_session_id: theirs.id,
		};
		return {
			user,
			search,
			checkout,
			customer,
			session: fakeCheckoutSession({
				livemode: true,
				mode: "subscription",
				payment_intent: null,
				subscription,
				customer,
				metadata: checkoutMetadata,
			}),
			invoice: fakeInvoice(
				{ subscription, customer, paidAt: "2026-09-12T10:00:00Z", metadata },
				{ livemode: true },
			),
		};
	}

	async function outcome(site: Site, h: Awaited<ReturnType<typeof history>>) {
		const row = await storedRow(site, String(h.invoice.id));
		const named = (id: string | null) =>
			id === h.search.id ? "search" : id === h.checkout.id ? "checkout" : id;
		const customer = await storedCustomer(site, h.customer);
		return {
			basis: row.attribution_basis,
			state: row.attribution_state,
			first: [row.first_channel, named(row.first_session_id)],
			last: [row.last_channel, named(row.last_session_id)],
			session: named(row.session_id),
			link: (await linkOf(h.checkout.id)).map((l) =>
				l.user_id === h.user ? "the account" : l.user_id,
			),
			customer: {
				basis: customer.attribution_basis,
				first: named(customer.first_session_id),
				last: named(customer.last_session_id),
			},
		};
	}

	for (const [label, pick] of [
		["checkout_metadata", () => d],
		["subscription_metadata", () => e],
		["none", () => f],
	] as const) {
		it(`gives the same basis, touches, link and customer snapshot in both orders with ${label}`, async () => {
			const site = pick();
			const inOrder = await history(site);
			const reversed = await history(site);
			await whenReceived("2026-09-12T12:00:00Z", async () => {
				await sendTo(site, "checkout.session.completed", inOrder.session);
				await sendTo(site, "invoice.paid", inOrder.invoice);
				await sendTo(site, "invoice.paid", reversed.invoice);
				await sendTo(site, "checkout.session.completed", reversed.session);
			});
			const expected = await outcome(site, inOrder);
			expect(await outcome(site, reversed)).toEqual(expected);
			// With an account the search session 20 days back is the first
			// touch. With none, the checkout session alone.
			expect(expected).toMatchObject(
				label === "none"
					? { basis: "session", first: ["paid", "checkout"], link: [] }
					: {
							basis: "user",
							first: ["search", "search"],
							last: ["paid", "checkout"],
							link: ["the account"],
						},
			);
		});
	}

	/**
	 * A lone first invoice (#277). With `checkout_metadata` the invoice holds
	 * the session its own ids name aside, read by no rule, until its checkout
	 * fills it or the hold of four days ends and the pass resolves it.
	 */
	const late = () =>
		createLateResolution({
			sites,
			store: new PgRevenueStore(scratch().pool),
			logger: captureLogger().logger,
		});
	const RECEIVED = "2026-09-12T12:00:00Z";
	const HOLD_ENDS = new Date("2026-09-16T12:00:00Z");

	async function held(site: Site, objectId: string) {
		const { rows } = await scratch().pool.query(
			`select held_session_id, session_id, amount_minor, currency, user_id
			from revenue_events where site_id = $1 and provider_object_id = $2`,
			[site.id, objectId],
		);
		return rows[0];
	}

	it("holds a lone first invoice's own session aside, resolves nothing on it while its checkout can come, and resolves it on it once the hold ends (#277)", async () => {
		const lone = await history(d);
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "invoice.paid", lone.invoice);
		});
		const id = String(lone.invoice.id);
		expect(await held(d, id)).toMatchObject({
			held_session_id: lone.checkout.id,
			session_id: null,
			user_id: null,
		});
		const waiting = await outcome(d, lone);
		expect(waiting).toMatchObject({ state: "unattributed", basis: null });
		// A pass inside the hold changes nothing.
		await late().settle({ now: new Date("2026-09-16T11:59:00Z") });
		expect(await outcome(d, lone)).toEqual(waiting);
		expect((await held(d, id)).held_session_id).toBe(lone.checkout.id);
		// Once the hold ends, the pass resolves it on the session, as a
		// checkout with the ids and no account would have in order.
		await late().settle({ now: HOLD_ENDS });
		expect(await held(d, id)).toMatchObject({
			held_session_id: null,
			session_id: lone.checkout.id,
		});
		const anonymous = await history(d, { account: false });
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "checkout.session.completed", anonymous.session);
			await sendTo(d, "invoice.paid", anonymous.invoice);
		});
		const expected = await outcome(d, anonymous);
		expect(expected).toMatchObject({
			state: "attributed",
			basis: "session",
			first: ["paid", "checkout"],
			session: "checkout",
			link: [],
		});
		expect(await outcome(d, lone)).toEqual(expected);
	});

	it("ends the same when a pass inside the hold comes between the invoice and its checkout (#277)", async () => {
		const inOrder = await history(d);
		const reversed = await history(d);
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "checkout.session.completed", inOrder.session);
			await sendTo(d, "invoice.paid", inOrder.invoice);
			await sendTo(d, "invoice.paid", reversed.invoice);
		});
		await late().settle({ now: new Date("2026-09-12T13:00:00Z") });
		await whenReceived("2026-09-12T14:00:00Z", async () => {
			await sendTo(d, "checkout.session.completed", reversed.session);
		});
		const expected = await outcome(d, inOrder);
		expect(expected).toMatchObject({ basis: "user", link: ["the account"] });
		expect(await outcome(d, reversed)).toEqual(expected);
		expect((await held(d, String(reversed.invoice.id))).held_session_id).toBe(
			null,
		);
	});

	it("links the account to the session the row resolved on, in both orders, when the checkout's ids name another session (#277)", async () => {
		// The subscription's ids name the checkout session S, and the
		// checkout's own ids name T, a stored session of another visitor. In
		// order the invoice's own ids go before the link's, so the row and the
		// link are S's, and nothing links T.
		const elsewhere = () =>
			session({ site: d, at: "2026-09-12T08:00:00Z", channel: "email" });
		const tIn = await elsewhere();
		const tReversed = await elsewhere();
		const inOrder = await history(d, { checkoutIds: tIn });
		const reversed = await history(d, { checkoutIds: tReversed });
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "checkout.session.completed", inOrder.session);
			await sendTo(d, "invoice.paid", inOrder.invoice);
			await sendTo(d, "invoice.paid", reversed.invoice);
			await sendTo(d, "checkout.session.completed", reversed.session);
		});
		const expected = await outcome(d, inOrder);
		expect(expected).toMatchObject({
			basis: "user",
			session: "checkout",
			first: ["search", "search"],
			last: ["paid", "checkout"],
			link: ["the account"],
			customer: { basis: "user", first: "search", last: "checkout" },
		});
		expect(await outcome(d, reversed)).toEqual(expected);
		expect(await linkOf(tIn.id)).toEqual([]);
		expect(await linkOf(tReversed.id)).toEqual([]);
	});

	/** The whole stored row and its customer, the ids named by role. */
	async function whole(site: Site, h: Awaited<ReturnType<typeof history>>) {
		const row = await held(site, String(h.invoice.id));
		return {
			...(await outcome(site, h)),
			held: row.held_session_id === null ? null : "held",
			user: row.user_id === h.user ? "the account" : row.user_id,
			amount: Number(row.amount_minor),
			currency: row.currency,
		};
	}

	it("ends the whole row the same in both orders when the held session's visitor is marked shared, or the session is gone, before the checkout (#277)", async () => {
		// In order the invoice's own ids are checked when it is written, after
		// the change, and name no session. Reversed the held session is checked
		// again when the checkout ends the hold, so it is dropped the same way.
		for (const change of ["shared", "gone"] as const) {
			const apply = async (h: Awaited<ReturnType<typeof history>>) => {
				if (change === "shared") await markShared(d, h.checkout.visitor);
				else {
					await scratch().pool.query("delete from sessions where id = $1", [
						h.checkout.id,
					]);
				}
			};
			const inOrder = await history(d);
			const reversed = await history(d);
			await whenReceived(RECEIVED, async () => {
				await sendTo(d, "checkout.session.completed", inOrder.session);
				await apply(inOrder);
				await sendTo(d, "invoice.paid", inOrder.invoice);
				await sendTo(d, "invoice.paid", reversed.invoice);
				await apply(reversed);
				await sendTo(d, "checkout.session.completed", reversed.session);
			});
			const expected = await whole(d, inOrder);
			expect(expected).toMatchObject({
				basis: "user",
				session: null,
				held: null,
				link: [],
				user: "the account",
			});
			expect(await whole(d, reversed)).toEqual(expected);
		}
	});

	it("drops a held session whose visitor was marked shared, or that is gone, when the hold ends with no checkout, and resolves nothing on it (#277)", async () => {
		for (const change of ["shared", "gone"] as const) {
			const lone = await history(d);
			await whenReceived(RECEIVED, async () => {
				await sendTo(d, "invoice.paid", lone.invoice);
			});
			if (change === "shared") await markShared(d, lone.checkout.visitor);
			else {
				await scratch().pool.query("delete from sessions where id = $1", [
					lone.checkout.id,
				]);
			}
			await late().settle({ now: HOLD_ENDS });
			expect(await held(d, String(lone.invoice.id))).toMatchObject({
				held_session_id: null,
				session_id: null,
			});
			expect(await outcome(d, lone)).toMatchObject({
				state: "unattributed",
				basis: null,
				session: null,
			});
		}
	});

	it("records a checkout that comes after the pass resolved its invoice, with no conflict and no change to the money or its attribution (#277)", async () => {
		const lone = await history(d);
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "invoice.paid", lone.invoice);
		});
		await late().settle({ now: HOLD_ENDS });
		const id = String(lone.invoice.id);
		const before = await outcome(d, lone);
		const money = await held(d, id);
		expect(before).toMatchObject({ state: "attributed", basis: "session" });
		const result = await whenReceived("2026-09-17T12:00:00Z", () =>
			sendTo(d, "checkout.session.completed", lone.session),
		);
		expect(result).toBe("recorded");
		const after = await outcome(d, lone);
		expect({ ...after, link: [] }).toEqual({ ...before, link: [] });
		expect(await held(d, id)).toMatchObject({
			amount_minor: money.amount_minor,
			currency: money.currency,
			session_id: lone.checkout.id,
			held_session_id: null,
			user_id: lone.user,
		});
	});

	it("holds nothing for ids that name another site's session or no session, and the pass resolves nothing on them (#277)", async () => {
		const elsewhere = await session({
			site: a,
			at: "2026-09-12T09:00:00Z",
			channel: "paid",
			source: "Google",
		});
		const histories = [
			await history(d, { ids: elsewhere }),
			await history(d, {
				ids: { hex: randomBytes(16).toString("hex"), id: randomUUID() },
			}),
		];
		await whenReceived(RECEIVED, async () => {
			for (const h of histories) await sendTo(d, "invoice.paid", h.invoice);
		});
		await late().settle({ now: HOLD_ENDS });
		for (const h of histories) {
			expect(await held(d, String(h.invoice.id))).toMatchObject({
				held_session_id: null,
				session_id: null,
			});
			expect(await outcome(d, h)).toMatchObject({
				state: "unattributed",
				basis: null,
				session: null,
			});
		}
	});

	/** Waits until `count` statements of this database wait for a lock. */
	async function waiting(count: number) {
		for (let i = 0; i < 200; i++) {
			const { rows } = await scratch().pool.query(
				`select count(*)::int as n from pg_stat_activity
				where datname = current_database() and wait_event_type = 'Lock'`,
			);
			if (rows[0].n >= count) return;
			await new Promise((done) => setTimeout(done, 5));
		}
		throw new Error(`fewer than ${count} statements waited for a lock`);
	}

	/** What a row ends with, once the pass or the checkout went first. */
	const ENDS = {
		pass: {
			state: "attributed",
			basis: "session",
			first: ["paid", "checkout"],
			customer: { basis: "session", first: "checkout" },
		},
		checkout: {
			state: "attributed",
			basis: "user",
			first: ["search", "search"],
			last: ["paid", "checkout"],
			customer: { basis: "user", first: "search" },
		},
	};

	it("ends a lone invoice that the pass and its checkout reach at once as either would alone, with no deadlock (#277)", async () => {
		// Each round makes the two meet. With the customer held, the pass takes
		// the row and waits for the customer while the checkout waits for the
		// row, so the pass goes first. With the row held, the pass leaves it
		// and the checkout waits for it, so the checkout goes first.
		for (let round = 0; round < 6; round++) {
			const first = round % 2 === 0 ? "pass" : "checkout";
			const lone = await history(d);
			await whenReceived(RECEIVED, async () => {
				await sendTo(d, "invoice.paid", lone.invoice);
			});
			const blocker = await scratch().pool.connect();
			try {
				await blocker.query("begin");
				await blocker.query(
					first === "pass"
						? "select 1 from customers where site_id = $1 and customer_ref = $2 for update"
						: "select 1 from revenue_events where site_id = $1 and provider_object_id = $2 for update",
					[d.id, first === "pass" ? lone.customer : String(lone.invoice.id)],
				);
				const [settled, result] = await whenReceived(
					HOLD_ENDS.toISOString(),
					async () => {
						const pass = late().settle({ now: HOLD_ENDS });
						if (first === "pass") await waiting(1);
						else await pass;
						const checkout = sendTo(
							d,
							"checkout.session.completed",
							lone.session,
						);
						await waiting(first === "pass" ? 2 : 1);
						await blocker.query("commit");
						return await Promise.all([pass, checkout]);
					},
				);
				expect(settled.complete).toBe(true);
				expect(result).toBe("recorded");
			} finally {
				blocker.release();
			}
			// A pass after both changes nothing.
			const got = await outcome(d, lone);
			await late().settle({ now: HOLD_ENDS });
			expect(await outcome(d, lone)).toEqual(got);
			expect(got).toMatchObject(ENDS[first]);
			expect(await held(d, String(lone.invoice.id))).toMatchObject({
				held_session_id: null,
				session_id: lone.checkout.id,
				user_id: lone.user,
			});
		}
	});

	it("sums a held row in the revenue breakdown under the state its first resolve gave it, never under a channel, until the hold ends (#277)", async () => {
		// The reports of #65 read the stored state and never the held session.
		interface Entry {
			value?: string;
			state?: string;
			purchases: number;
			currencies: { currency: string; gross_revenue: number }[];
		}
		const sums = async () => {
			const res = await send(
				`/v1/sites/${d.id}/query/revenue/breakdown`,
				{
					range: { from: "2026-09-12", to: "2026-09-12" },
					dimension: "channel",
				},
				readHeaders,
			);
			expect(res.status).toBe(200);
			expect(res.body.has_more).toBe(false);
			const out = new Map<string, { purchases: number; eur: number }>();
			for (const e of [...res.body.rows, ...res.body.unexplained] as Entry[]) {
				out.set(String(e.value ?? e.state), {
					purchases: e.purchases,
					eur:
						e.currencies.find((c) => c.currency === "EUR")?.gross_revenue ?? 0,
				});
			}
			return out;
		};
		const zero = { purchases: 0, eur: 0 };
		const before = await sums();
		const lone = await history(d);
		await whenReceived(RECEIVED, async () => {
			await sendTo(d, "invoice.paid", lone.invoice);
		});
		const amount = Number(
			(await held(d, String(lone.invoice.id))).amount_minor,
		);
		const plus = (key: string) => {
			const was = before.get(key) ?? zero;
			return { purchases: was.purchases + 1, eur: was.eur + amount };
		};
		const waiting = await sums();
		expect((await held(d, String(lone.invoice.id))).held_session_id).toBe(
			lone.checkout.id,
		);
		expect(waiting.get("unattributed")).toEqual(plus("unattributed"));
		for (const key of new Set([...before.keys(), ...waiting.keys()])) {
			if (key === "unattributed") continue;
			expect(waiting.get(key) ?? zero).toEqual(before.get(key) ?? zero);
		}
		// Once the hold ends the pass resolves it, and it moves to its channel.
		await late().settle({ now: HOLD_ENDS });
		const after = await sums();
		expect(after.get("unattributed") ?? zero).toEqual(
			before.get("unattributed") ?? zero,
		);
		expect(after.get("paid")).toEqual(plus("paid"));
	});
});

describe("money of one customer at one instant is decided by the data (#284)", () => {
	let t: Site | undefined;
	/** A site of its own, so the pass below reads only these rows. */
	async function site(): Promise<Site> {
		t ??= await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" as const },
			slug: "tie",
			name: "Tie",
			hostnames: ["tie.test"],
		});
		return t;
	}

	const CHANNELS = ["search", "social", "email"] as const;

	/**
	 * A customer and `n` payers, each with one labelled session of its own,
	 * and the provider object ids of their payments in byte order: payer 0
	 * holds the smallest.
	 */
	async function instant(n: number) {
		const s = await site();
		const run = fresh("tie");
		const customer = fresh("cus");
		const payers: { user: string; session: string; id: string }[] = [];
		for (let i = 0; i < n; i++) {
			const user = fresh("acct");
			const own = await session({
				site: s,
				at: `2026-09-0${i + 1}T09:00:00Z`,
				channel: CHANNELS[i] ?? "direct",
				source: `S${i}`,
				user,
			});
			payers.push({ user, session: own.id, id: `${run}_${"abc"[i]}` });
		}
		const body = (i: number) =>
			payment(s, PAID_AT, {
				provider_object_id: payers[i]?.id,
				user_id: payers[i]?.user,
				customer_ref: customer,
			});
		return { s, customer, payers, body };
	}

	type Instant = Awaited<ReturnType<typeof instant>>;

	/** Every stored row of the customer and the customer, sessions named by payer. */
	async function shape(x: Instant) {
		const role = (id: string | null) => {
			const i = x.payers.findIndex((p) => p.session === id);
			return i < 0 ? id : `payer ${i}`;
		};
		const { rows } = await scratch().pool.query(
			`select provider_object_id, type, user_id, session_id, attribution_state,
				attribution_basis, first_channel, first_session_id, last_channel,
				last_session_id, amount_minor
			from revenue_events where site_id = $1 and customer_ref = $2
			order by provider_object_id`,
			[x.s.id, x.customer],
		);
		const customer = await storedCustomer(x.s, x.customer);
		return {
			rows: rows.map((r) => ({
				object: r.provider_object_id.slice(
					r.provider_object_id.lastIndexOf("_"),
				),
				type: r.type,
				user: x.payers.findIndex((p) => p.user === r.user_id),
				session: r.session_id,
				state: r.attribution_state,
				basis: r.attribution_basis,
				first: [r.first_channel, role(r.first_session_id)],
				last: [r.last_channel, role(r.last_session_id)],
				amount: r.amount_minor,
			})),
			customer: {
				state: customer.attribution_state,
				basis: customer.attribution_basis,
				first: [customer.first_channel, role(customer.first_session_id)],
				last: [customer.last_channel, role(customer.last_session_id)],
				from: await snapshotFrom(x.s, x.customer),
			},
		};
	}

	/** Every order of the numbers below `n`. */
	function orders(n: number): number[][] {
		if (n === 1) return [[0]];
		return orders(n - 1).flatMap((rest) =>
			Array.from({ length: n }, (_, at) => [
				...rest.slice(0, at),
				n - 1,
				...rest.slice(at),
			]),
		);
	}

	/** Each payer's own touches, and the customer holds payer 0's. */
	function expected(n: number) {
		return {
			rows: Array.from({ length: n }, (_, i) => ({
				state: "attributed",
				basis: "user",
				first: [CHANNELS[i], `payer ${i}`],
				last: [CHANNELS[i], `payer ${i}`],
			})),
			customer: {
				state: "attributed",
				basis: "user",
				first: ["search", "payer 0"],
				last: ["search", "payer 0"],
				from: new Date(PAID_AT).toISOString(),
			},
		};
	}

	it("ends two payments of one second with the same rows and the same customer snapshot in both orders", async () => {
		const results = [];
		for (const order of orders(2)) {
			const x = await instant(2);
			for (const i of order) expect((await post(x.body(i))).status).toBe(200);
			results.push(await shape(x));
		}
		expect(results[0]).toMatchObject(expected(2));
		for (const result of results) expect(result).toEqual(results[0]);
	});

	it("ends three payments of one second the same in all six orders", async () => {
		const results = [];
		for (const order of orders(3)) {
			const x = await instant(3);
			for (const i of order) expect((await post(x.body(i))).status).toBe(200);
			results.push(await shape(x));
		}
		expect(results).toHaveLength(6);
		expect(results[0]).toMatchObject(expected(3));
		for (const result of results) expect(result).toEqual(results[0]);
	});

	it("gives a renewal a second later, stored after both payments, the winner's snapshot in both orders", async () => {
		const results = [];
		for (const order of orders(2)) {
			const x = await instant(2);
			for (const i of order) expect((await post(x.body(i))).status).toBe(200);
			const renewal = payment(x.s, "2026-09-12T10:00:01Z", {
				provider_object_id: `${x.payers[0]?.id}_renewal`,
				type: "renewal",
				customer_ref: x.customer,
			});
			expect((await post(renewal)).status).toBe(200);
			results.push(await shape(x));
		}
		expect(results[0]?.rows.find((r) => r.type === "renewal")).toMatchObject({
			basis: "customer",
			first: ["search", "payer 0"],
		});
		for (const result of results) expect(result).toEqual(results[0]);
	});

	it("keeps what a renewal copied when it was stored between the two payments, as an attributed row never changes", async () => {
		// The known limit: the renewal copies the snapshot it finds and is
		// fixed. The payment that arrives after it wins the customer.
		const x = await instant(2);
		await post(x.body(1));
		await post(
			payment(x.s, "2026-09-12T10:00:01Z", {
				provider_object_id: `${x.payers[0]?.id}_renewal`,
				type: "renewal",
				customer_ref: x.customer,
			}),
		);
		await post(x.body(0));
		const got = await shape(x);
		expect(got.rows.find((r) => r.type === "renewal")).toMatchObject({
			basis: "customer",
			first: ["social", "payer 1"],
		});
		expect(got.customer).toMatchObject({ first: ["search", "payer 0"] });
	});

	it("explains an empty row of the instant by the snapshot with touches in both orders, once a pass has run, whatever its id (#24)", async () => {
		const late = createLateResolution({
			sites,
			store: new PgRevenueStore(scratch().pool),
			logger: captureLogger().logger,
		});
		const results = [];
		for (const emptyFirst of [true, false]) {
			const x = await instant(2);
			// Payer 0's payment carries no account, so it resolves to nothing,
			// and its id is the smallest.
			const empty = { ...x.body(0), user_id: undefined };
			const sends = emptyFirst ? [empty, x.body(1)] : [x.body(1), empty];
			for (const body of sends) expect((await post(body)).status).toBe(200);
			await late.settle({ now: clock });
			results.push(await shape(x));
		}
		expect(results[0]).toMatchObject({
			rows: [
				{
					basis: "customer",
					state: "attributed",
					first: ["social", "payer 1"],
				},
				{ basis: "user", state: "attributed", first: ["social", "payer 1"] },
			],
			customer: { first: ["social", "payer 1"] },
		});
		expect(results[1]).toEqual(results[0]);
	});

	it("ends two payments of one second that arrive at once as in order, with no deadlock", async () => {
		const results = [];
		for (let round = 0; round < 12; round++) {
			const x = await instant(2);
			const answers = await Promise.all(
				(round % 2 === 0 ? [0, 1] : [1, 0]).map((i) => post(x.body(i))),
			);
			for (const answer of answers) expect(answer.status).toBe(200);
			results.push(await shape(x));
		}
		expect(results[0]).toMatchObject(expected(2));
		for (const result of results) expect(result).toEqual(results[0]);
	});

	/**
	 * The review's case of #306, one customer at one instant. Payments `a`
	 * and `b` of payers 0 and 1 have touches of their own, `e` has no
	 * account, and `r` refunds a payment that is not stored. A pass runs after
	 * each delivery order.
	 */
	async function fourRows(order: number[]) {
		const x = await instant(2);
		const run = x.payers[0]?.id.slice(0, x.payers[0].id.lastIndexOf("_"));
		const rows = [
			x.body(0),
			x.body(1),
			payment(x.s, PAID_AT, {
				provider_object_id: `${run}_e`,
				customer_ref: x.customer,
			}),
			payment(x.s, PAID_AT, {
				provider_object_id: `${run}_r`,
				type: "refund",
				payment_object_id: `${run}_missing`,
				customer_ref: x.customer,
			}),
		];
		for (const i of order) {
			const body = rows[i];
			if (body === undefined) throw new Error("no such row");
			expect((await post(body)).status).toBe(200);
		}
		await createLateResolution({
			sites,
			store: new PgRevenueStore(scratch().pool),
			logger: captureLogger().logger,
		}).settle({ now: clock });
		return { x, got: await shape(x) };
	}

	it("ends both payers and the customer the same in all 24 orders of two payers, a payment with no account and a refund of an unknown payment", async () => {
		const results = [];
		for (const order of orders(4)) {
			const { got } = await fourRows(order);
			results.push({
				rows: got.rows.filter((r) => r.object === "_a" || r.object === "_b"),
				customer: got.customer,
			});
		}
		expect(results).toHaveLength(24);
		expect(results[0]).toMatchObject(expected(2));
		for (const result of results) expect(result).toEqual(results[0]);
	});

	it("documented limit (#309): a row of the instant that copies takes the snapshot the customer holds when it is stored, and keeps it", async () => {
		// Not the intended end state, the limit the docs state. A row that
		// copies is fixed once attributed, so it keeps whichever payer's
		// snapshot the customer held when it came, and a payer stored before
		// none takes the winner's through the pass.
		const seen = new Set<string>();
		for (const order of orders(4)) {
			const { got } = await fourRows(order);
			const held = (i: number) => {
				const before = order.slice(0, order.indexOf(i)).filter((j) => j < 2);
				return `payer ${before.length === 0 ? 0 : Math.min(...before)}`;
			};
			const e = got.rows.find((r) => r.object === "_e");
			const r = got.rows.find((r) => r.object === "_r");
			expect(e, order.join("")).toMatchObject({
				basis: "customer",
				first: [expect.any(String), held(2)],
			});
			expect(r, order.join("")).toMatchObject({
				basis: "customer",
				first: [expect.any(String), held(3)],
			});
			seen.add(`${e?.first[1]} ${r?.first[1]}`);
		}
		// All four pairs occur, which is the order still deciding.
		expect(seen.size).toBe(4);
	});
});
