import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Scope } from "./auth/keys.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeRevenueStore,
	fakeSiteStore,
	ownerSession,
	testKey,
	testOptions,
} from "./test-helpers.js";

/**
 * `POST /v1/revenue` (#14) without a database: who may call it, what a body
 * that is refused gets back, and that the answer holds nothing from the
 * request. Uniqueness and the live and test split on Postgres are in
 * `revenue.itest.ts`.
 */

// Planted values. None of them may come back in an answer or a log line.
const OBJECT = "in_planted_7781";
const CUSTOMER = "cus_planted_7782";
const USER = "acct_planted_7783";

async function setup() {
	const sites = fakeSiteStore("extended");
	const keys = fakeKeyStore();
	const owners = fakeOwnerStore();
	const revenue = fakeRevenueStore();
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const old = await sites.create({
		...base,
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(old.id, { archived: true });
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			owners,
			logger,
			revenue,
			now: () => new Date("2026-12-10T12:00:00Z"),
		}),
	);
	const send = (body: unknown, headers: Record<string, string>) =>
		app.request(
			"/v1/revenue",
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json",
					...headers,
				},
				body: typeof body === "string" ? body : JSON.stringify(body),
			},
			{
				incoming: {
					url: "/v1/revenue",
					socket: { remoteAddress: "127.0.0.1" },
				},
				outgoing: {},
			},
		);
	const key = async (scopes: Scope[], siteId?: string) =>
		(await testKey(keys, { scopes, ...(siteId ? { siteId } : {}) })).headers;
	return { sites, keys, owners, revenue, lines, a, b, old, send, key };
}

/** Text with the ids the server made taken out, which may hold any digits. */
const withoutIds = (text: string) =>
	text.replace(
		/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
		"",
	);

type ErrorAnswer = { error: { code: string; fields?: string[] } };

const body = (site: Site | string, extra: Record<string, unknown> = {}) => ({
	site: typeof site === "string" ? site : site.siteKey,
	provider: "stripe",
	provider_object_id: OBJECT,
	type: "payment",
	occurred_at: "2026-12-01T10:00:00Z",
	amount_minor: 4900,
	currency: "USD",
	livemode: true,
	customer_ref: CUSTOMER,
	user_id: USER,
	...extra,
});

/**
 * What the fake store answers for every row: it resolves nothing. The rules
 * of attribution (#18) are tested on Postgres in `attribution.itest.ts`.
 */
/** Checkout ids in the server's shape, made at run time. */
const VISITOR = randomBytes(16).toString("hex");
const SESSION = randomUUID();

const UNATTRIBUTED = { state: "unattributed", basis: null };

describe("POST /v1/revenue", () => {
	it("requires canonical provider identities on a Polar-configured site", async () => {
		const t = await setup();
		const headers = await t.key(["revenue"]);
		await t.sites.update(t.a.id, {
			settings: {
				polar: {
					organization_id: randomUUID(),
					product_ids: [],
					require_site_tag: false,
					trust_external_customer_id: false,
				},
			},
		});
		const order = "aa03a534-5a9c-4699-951f-2e2779595c1f";
		const send = (extra: Record<string, unknown>) =>
			t.send(body(t.a, { provider: "polar", ...extra }), headers);
		expect(
			(await send({ provider_object_id: order.toUpperCase() })).status,
		).toBe(400);
		expect(
			(
				await send({
					provider_object_id: randomUUID(),
					type: "refund",
					payment_object_id: OBJECT,
				})
			).status,
		).toBe(400);
		expect((await send({ provider_object_id: order })).status).toBe(200);
		expect(
			(await t.send(body(t.b, { provider: "polar" }), headers)).status,
		).toBe(200);
	});
	it("takes a revenue key, stores the event and answers the outcome and nothing from the request", async () => {
		const t = await setup();
		const res = await t.send(body(t.a), await t.key(["revenue"]));
		expect(res.status).toBe(200);
		const answer = await res.text();
		expect(JSON.parse(answer)).toEqual({
			outcome: "stored",
			attribution: UNATTRIBUTED,
		});
		expect(t.revenue.rows).toHaveLength(1);
		expect(t.revenue.rows[0]).toMatchObject({
			siteId: t.a.id,
			provider: "stripe",
			providerObjectId: OBJECT,
			type: "payment",
			paymentObjectId: null,
			amountMinor: 4900,
			currency: "USD",
			settledAmountMinor: null,
			settledCurrency: null,
			livemode: true,
			customerRef: CUSTOMER,
			subscriptionRef: null,
			productRef: null,
			userId: USER,
		});
		expect(t.revenue.rows[0]?.occurredAt.toISOString()).toBe(
			"2026-12-01T10:00:00.000Z",
		);
		expect(t.revenue.rows[0]?.receivedAt.toISOString()).toBe(
			"2026-12-10T12:00:00.000Z",
		);
		const log = withoutIds(t.lines.join("\n"));
		for (const planted of [OBJECT, CUSTOMER, USER, t.a.siteKey, "4900"]) {
			expect(answer).not.toContain(planted);
			expect(log).not.toContain(planted);
		}
		expect(log).toContain('"route":"/v1/revenue"');
	});

	it("refuses an ingest key with 403 and writes nothing, and refuses read and manage too", async () => {
		const t = await setup();
		for (const scopes of [
			["ingest"],
			["read"],
			["manage"],
			["ingest", "read", "manage"],
		] as Scope[][]) {
			const res = await t.send(body(t.a), await t.key(scopes));
			expect(res.status, scopes.join(",")).toBe(403);
			expect(((await res.json()) as ErrorAnswer).error.code).toBe("forbidden");
		}
		expect(t.revenue.rows).toEqual([]);
	});

	it("refuses a key restricted to another site with 403, also for a site key that names no site, and takes one restricted to this site", async () => {
		const t = await setup();
		const onB = await t.key(["revenue"], t.b.id);
		expect((await t.send(body(t.a), onB)).status).toBe(403);
		expect((await t.send(body("mm_nothing_here"), onB)).status).toBe(403);
		expect(t.revenue.rows).toEqual([]);
		const own = await t.send(body(t.b), onB);
		expect(own.status).toBe(200);
		expect(t.revenue.rows.map((row) => row.siteId)).toEqual([t.b.id]);
	});

	it("answers 404 for a site key that names no site, and for an archived site", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		for (const site of ["mm_nothing_here", t.old]) {
			const res = await t.send(body(site), key);
			expect(res.status).toBe(404);
			expect(((await res.json()) as ErrorAnswer).error.code).toBe("not_found");
		}
		expect(t.revenue.rows).toEqual([]);
	});

	it("takes the owner's session with its CSRF token, and refuses it without one", async () => {
		const t = await setup();
		const session = await ownerSession(t.owners);
		expect((await t.send(body(t.a), session.headers)).status).toBe(200);
		const bare = await t.send(body(t.a, { provider_object_id: "in_2" }), {
			cookie: session.cookie,
		});
		expect(bare.status).toBe(403);
		expect(t.revenue.rows).toHaveLength(1);
	});

	it("answers duplicate for the same money object, and 409 for a different amount, writing nothing", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		await t.send(body(t.a), key);
		const again = await t.send(
			body(t.a, { occurred_at: "2026-12-02T00:00:00Z" }),
			key,
		);
		expect(again.status).toBe(200);
		expect(await again.json()).toEqual({
			outcome: "duplicate",
			attribution: UNATTRIBUTED,
		});
		const other = await t.send(body(t.a, { amount_minor: 4901 }), key);
		expect(other.status).toBe(409);
		const answer = await other.text();
		expect(JSON.parse(answer).error.code).toBe("conflict");
		expect(answer).not.toContain(OBJECT);
		expect(t.revenue.rows).toHaveLength(1);
	});

	it("says whether a refund's payment is known", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		const refund = (payment: string, id: string) =>
			body(t.a, {
				type: "refund",
				provider_object_id: id,
				payment_object_id: payment,
				amount_minor: 100,
			});
		const unknown = await t.send(refund("in_nowhere", "re_1"), key);
		expect(await unknown.json()).toEqual({
			outcome: "stored",
			payment_known: false,
			attribution: UNATTRIBUTED,
		});
		await t.send(body(t.a), key);
		const known = await t.send(refund(OBJECT, "re_2"), key);
		expect(await known.json()).toEqual({
			outcome: "stored",
			payment_known: true,
			attribution: UNATTRIBUTED,
		});
		expect(t.revenue.rows).toHaveLength(3);
	});

	it("refuses a body that does not match with 400, naming the fields and never a value", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		const cases: [unknown, string[]][] = [
			[body(t.a, { amount_minor: 49.5 }), ["amount_minor"]],
			[body(t.a, { amount_minor: -4900 }), ["amount_minor"]],
			[body(t.a, { amount_minor: "4900" }), ["amount_minor"]],
			[body(t.a, { amount_minor: 2 ** 53 }), ["amount_minor"]],
			[
				body(t.a, {
					type: "refund",
					amount_minor: -100,
					payment_object_id: "in_x",
				}),
				["amount_minor"],
			],
			[
				body(t.a, { settled_amount_minor: 1.25, settled_currency: "EUR" }),
				["settled_amount_minor"],
			],
			[body(t.a, { settled_amount_minor: 100 }), ["settled_currency"]],
			[body(t.a, { settled_currency: "EUR" }), ["settled_currency"]],
			[body(t.a, { currency: "usd" }), ["currency"]],
			[body(t.a, { currency: "XYZ" }), ["currency"]],
			[body(t.a, { type: "refund" }), ["payment_object_id"]],
			[body(t.a, { type: "refund_reversed" }), ["payment_object_id"]],
			[body(t.a, { type: "dispute" }), ["payment_object_id"]],
			[body(t.a, { payment_object_id: "in_other" }), ["payment_object_id"]],
			[body(t.a, { type: "chargeback" }), ["type"]],
			[body(t.a, { livemode: undefined }), ["livemode"]],
			[body(t.a, { livemode: "true" }), ["livemode"]],
			[body(t.a, { occurred_at: "2026-12-01 10:00" }), ["occurred_at"]],
			[body(t.a, { provider: "Stripe" }), ["provider"]],
			[
				body(t.a, { provider_object_id: `${OBJECT}<b>` }),
				["provider_object_id"],
			],
			[body(t.a, { customer_ref: `${CUSTOMER} x` }), ["customer_ref"]],
			[body(t.a, { user_id: `${USER}\u0000` }), ["user_id"]],
			// The checkout's ids (#18) come together, in the shape the server
			// makes them.
			[body(t.a, { visitor_id: VISITOR }), ["session_id"]],
			[body(t.a, { session_id: SESSION }), ["session_id"]],
			[
				body(t.a, { visitor_id: VISITOR.toUpperCase(), session_id: SESSION }),
				["visitor_id"],
			],
			[
				body(t.a, { visitor_id: VISITOR, session_id: `${SESSION}x` }),
				["session_id"],
			],
			// A misspelt money field is refused, not dropped. The key is not
			// named, and a fixed word stands in its place (#305).
			[body(t.a, { amount: 4900 }), ["(unknown)"]],
		];
		for (const [sent, fields] of cases) {
			const res = await t.send(sent, key);
			const label = JSON.stringify(fields);
			expect(res.status, label).toBe(400);
			const answer = await res.text();
			const error = JSON.parse(answer).error;
			expect(error.code, label).toBe("validation_failed");
			expect([...(error.fields ?? [])].sort(), label).toEqual(
				[...fields].sort(),
			);
			for (const planted of [OBJECT, CUSTOMER, USER, "4900"]) {
				expect(withoutIds(answer)).not.toContain(planted);
			}
		}
		expect((await t.send("{not json", key)).status).toBe(400);
		expect(t.revenue.rows).toEqual([]);
		const log = t.lines.join("\n");
		for (const planted of [OBJECT, CUSTOMER, USER]) {
			expect(log).not.toContain(planted);
		}
	});

	it("takes an amount of 0, a payment's largest whole amount, and every type", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		const sent = [
			body(t.a, { provider_object_id: "in_zero", amount_minor: 0 }),
			body(t.a, {
				provider_object_id: "in_big",
				amount_minor: Number.MAX_SAFE_INTEGER,
			}),
			body(t.a, { provider_object_id: "in_renew", type: "renewal" }),
			body(t.a, {
				provider_object_id: "re_1",
				type: "refund",
				payment_object_id: "in_zero",
			}),
			body(t.a, {
				provider_object_id: "re_1",
				type: "refund_reversed",
				payment_object_id: "in_zero",
			}),
			body(t.a, {
				provider_object_id: "dp_1",
				type: "dispute",
				payment_object_id: "in_big",
			}),
			body(t.a, {
				provider_object_id: "dp_1",
				type: "dispute_reversed",
				payment_object_id: "in_big",
			}),
		];
		for (const event of sent) {
			const res = await t.send(event, key);
			expect(res.status, event.provider_object_id).toBe(200);
		}
		expect(t.revenue.rows).toHaveLength(7);
	});

	it("refuses an occurred_at before 2000 or more than five minutes ahead of the server's clock, naming the field only", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		// The clock of the app is 2026-12-10T12:00:00Z.
		const refused = [
			"1999-12-31T23:59:59Z",
			"0001-01-01T00:00:00Z",
			"0000-01-01T00:00:00+01:00",
			"9999-12-31T23:59:59Z",
			"2026-12-10T12:05:01Z",
			"2026-12-10T13:05:01+01:00",
		];
		for (const [n, occurred_at] of refused.entries()) {
			const res = await t.send(
				body(t.a, { occurred_at, provider_object_id: `in_bad_${n}` }),
				key,
			);
			expect(res.status, occurred_at).toBe(400);
			const error = ((await res.json()) as ErrorAnswer).error;
			expect(error.code).toBe("validation_failed");
			expect(error.fields).toEqual(["occurred_at"]);
		}
		expect(t.revenue.rows).toEqual([]);
		const taken = [
			"2000-01-01T00:00:00Z",
			"2026-12-10T12:05:00Z",
			"2026-12-10T13:05:00+01:00",
		];
		for (const [n, occurred_at] of taken.entries()) {
			const res = await t.send(
				body(t.a, { occurred_at, provider_object_id: `in_ok_${n}` }),
				key,
			);
			expect(res.status, occurred_at).toBe(200);
		}
	});

	it("answers updated for a repeat that fills what the row lacks", async () => {
		const t = await setup();
		const key = await t.key(["revenue"]);
		const bare = body(t.a, { customer_ref: undefined, user_id: undefined });
		await t.send(bare, key);
		const filled = await t.send(
			{ ...bare, settled_amount_minor: 4512, settled_currency: "EUR" },
			key,
		);
		expect(filled.status).toBe(200);
		expect(await filled.json()).toEqual({
			outcome: "updated",
			attribution: UNATTRIBUTED,
		});
		expect(t.revenue.rows[0]).toMatchObject({
			settledAmountMinor: 4512,
			settledCurrency: "EUR",
		});
		const changed = await t.send(
			{ ...bare, settled_amount_minor: 4600, settled_currency: "EUR" },
			key,
		);
		expect(changed.status).toBe(409);
	});
});
