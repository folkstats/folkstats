import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { dumpDatabase } from "../testing/dump-database.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const now = new Date("2026-12-13T10:00:00Z");
const url = "https://stats.example.test";
const fixture = (name: string) =>
	JSON.parse(
		readFileSync(
			new URL(
				`../../../../packages/core/src/testing/polar-${name}.json`,
				import.meta.url,
			),
			"utf8",
		),
	);
const order = fixture("order"),
	refund = fixture("refund");
const settings = {
	organization_id: refund.organization_id,
	product_ids: [],
	require_site_tag: true,
	trust_external_customer_id: false,
};
const fresh = () => `whsec_${randomBytes(32).toString("base64")}`;
type Headers = Record<string, string>;
let sites: PgSiteStore, keys: PgKeyStore, app: ReturnType<typeof createApp>;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	keys = new PgKeyStore(pool);
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			publicUrl: url,
			sites,
			keys,
			logger,
			polar: pool,
			queryStore: new PgEventStore(pool),
			revenue: new PgRevenueStore(pool),
			now: () => now,
		}),
	);
});
async function make(
	slug: string,
	opts: {
		privacy?: boolean;
		trust?: boolean;
		tag?: boolean;
		products?: string[];
		org?: string;
	} = {},
) {
	const polar = {
		...settings,
		organization_id: opts.org ?? settings.organization_id,
		require_site_tag: opts.tag ?? true,
		trust_external_customer_id: opts.trust ?? false,
		product_ids: opts.products ?? [],
	};
	const site = await sites.create({
		slug,
		name: slug,
		timeZone: "UTC",
		baseCurrency: "EUR",
		hostnames: [`${slug}.test`],
		settings: opts.privacy
			? { analytics_mode: "privacy" }
			: { analytics_mode: "extended", polar },
	});
	const headers = (
		await testKey(keys, {
			siteId: site.id,
			scopes: ["read", "manage", "revenue"],
		})
	).headers;
	return { site, headers, polar };
}
type Target = Awaited<ReturnType<typeof make>>;
const path = (site: Site, mode = "test") =>
	`/v1/integrations/polar/${site.id}/${mode}`;
function call(path: string, headers: Headers, method: string, body?: unknown) {
	return requestFromPeer(app, "127.0.0.1", path, {
		method,
		headers: { "content-type": "application/json", ...headers },
		...(body === undefined
			? {}
			: { body: typeof body === "string" ? body : JSON.stringify(body) }),
	});
}
const get = (t: Target, headers = t.headers) =>
	call(`/v1/sites/${t.site.id}/polar`, headers, "GET");
function put(
	t: Target,
	secret: string,
	overrides: Record<string, unknown> = {},
	mode = "test",
	headers = t.headers,
) {
	return call(`/v1/sites/${t.site.id}/polar/${mode}`, headers, "PUT", {
		secret,
		confirm: true,
		revision: null,
		webhook_url: url + path(t.site, mode),
		settings: t.polar,
		...overrides,
	});
}
const disconnect = (t: Target, revision: string, headers = t.headers) =>
	call(`/v1/sites/${t.site.id}/polar/test`, headers, "DELETE", {
		confirm: true,
		revision,
	});
async function ok(r: Promise<Response>) {
	const res = await r;
	expect(res.status).toBe(200);
	return (await res.json()) as {
		test: {
			revision: string;
			secret_held: boolean;
			secret_opens: boolean;
			last_result: string | null;
		};
		live: { revision: string | null };
		result: string;
	};
}
function signed(
	secret: string,
	data: unknown,
	type = "order.paid",
	age = 0,
	version = "2026-10",
) {
	const body = JSON.stringify({
		type,
		api_version: version,
		timestamp: now.toISOString(),
		data,
	});
	const id = randomUUID(),
		stamp = Math.trunc(now.getTime() / 1000) - age;
	const sig = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
		.update(`${id}.${stamp}.${body}`)
		.digest("base64");
	return {
		headers: {
			"webhook-id": id,
			"webhook-api-version": version,
			"webhook-timestamp": String(stamp),
			"webhook-signature": `v1,${sig}`,
		},
		body,
	};
}
const deliver = (
	t: Target,
	request: { headers: Headers; body: string },
	mode = "test",
) => call(path(t.site, mode), request.headers, "POST", request.body);
const tagged = (t: Target, extra: Record<string, unknown> = {}) => ({
	...order,
	metadata: { mm_site: t.site.siteKey },
	...extra,
});
const rows = async (t: Target) =>
	(
		await scratch().pool.query(
			"select type,amount_minor::int as amount,livemode,user_id from revenue_events where site_id=$1 order by livemode,type,amount_minor",
			[t.site.id],
		)
	).rows;

it("previews, connects twice, rotates and revokes locally with exact scope, site, mode, address and revision", async () => {
	const a = await make("preview"),
		b = await make("sibling"),
		privacy = await make("private", { privacy: true });
	const secret = fresh(),
		other = fresh();
	expect((await ok(get(a))).test).toMatchObject({
		secret_held: false,
		secret_opens: false,
		webhook_url: url + path(a.site),
		revision: null,
	});
	for (const scope of ["manage", "revenue", "read"] as const) {
		const { headers } = await testKey(keys, {
			siteId: a.site.id,
			scopes: [scope],
		});
		expect((await put(a, secret, {}, "test", headers)).status).toBe(403);
		expect((await disconnect(a, randomUUID(), headers)).status).toBe(403);
	}
	expect((await get(a, b.headers)).status).toBe(404);
	expect((await put(a, secret, {}, "test", b.headers)).status).toBe(404);
	expect((await get(privacy)).status).toBe(403);
	expect((await put(privacy, secret)).status).toBe(403);
	expect((await deliver(privacy, signed(secret, tagged(privacy)))).status).toBe(
		400,
	);
	expect((await put(a, secret, { confirm: false })).status).toBe(400);
	expect(
		(await put(a, secret, { webhook_url: url + path(b.site) })).status,
	).toBe(409);
	expect(
		(
			await put(a, secret, {
				settings: { ...settings, require_site_tag: false },
			})
		).status,
	).toBe(409);
	expect((await put(a, "bad")).status).toBe(400);
	const saved = await ok(put(a, secret));
	expect(saved.test).toMatchObject({
		secret_held: true,
		secret_opens: true,
		last_result: null,
	});
	expect(JSON.stringify(saved).includes(secret)).toBe(false);
	const revision = saved.test.revision;
	expect((await ok(put(a, secret, { revision }))).test.revision).toBe(revision);
	expect((await put(a, secret, {}, "live")).status).toBe(409);
	expect((await put(b, secret)).status).toBe(409);
	const rotated = await ok(put(a, other, { revision }));
	expect(rotated.test.revision).not.toBe(revision);
	expect((await disconnect(a, revision)).status).toBe(409);
	expect((await deliver(a, signed(secret, tagged(a)))).status).toBe(400);
	expect(
		(await ok(disconnect(a, rotated.test.revision))).test.secret_held,
	).toBe(false);
	expect((await put(b, other)).status).toBe(409);
	expect((await deliver(a, signed(other, tagged(a)))).status).toBe(400);
	const reconnect = await ok(put(a, other));
	const patch = () =>
		call(`/v1/sites/${a.site.id}`, a.headers, "PATCH", {
			settings: { polar: { ...settings, trust_external_customer_id: true } },
		});
	expect((await patch()).status).toBe(409);
	expect((await ok(get(a))).test.secret_held).toBe(true);
	await ok(disconnect(a, reconnect.test.revision));
	await ok(patch());
	expect((await ok(get(a))).test.secret_held).toBe(false);
	expect((await deliver(a, signed(other, tagged(a)))).status).toBe(400);
	for (const content of [await dumpDatabase(scratch()), JSON.stringify(lines)])
		expect([secret, other].some((s) => content.includes(s))).toBe(false);
});

it("serializes shared-organization scope, permits disjoint products and refuses unsafe overlap", async () => {
	const org = randomUUID(),
		products = [randomUUID()];
	const a = await make("org-a", { org, products, tag: false }),
		b = await make("org-b", { org, products }),
		c = await make("org-c", { org, products: [randomUUID()], tag: false });
	const replies = await Promise.all([put(a, fresh()), put(b, fresh())]);
	expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
	await ok(put(c, fresh()));
});

it("refuses a signed preview and never maps a preview relabeled with the pinned header", async () => {
	const target = await make("preview-delivery");
	const secret = fresh();
	await ok(put(target, secret));
	const request = signed(secret, tagged(target), "order.paid", 0, "2027-01");
	expect((await deliver(target, request)).status).toBe(400);
	expect((await ok(get(target))).test.last_result).toBeNull();
	request.headers["webhook-api-version"] = "2026-10";
	expect((await ok(deliver(target, request))).result).toBe("unsupported");
	expect(await rows(target)).toEqual([]);
});

it("authenticates exact bytes, timestamp, version, endpoint and mode before mapping and keeps private data out", async () => {
	const a = await make("verify"),
		b = await make("other");
	const secret = fresh(),
		live = fresh(),
		other = fresh();
	await ok(put(a, secret));
	await ok(put(a, live, {}, "live"));
	await ok(put(b, other));
	const data = tagged(a, { id: randomUUID() }),
		req = signed(secret, data);
	const missingVersion: Headers = { ...req.headers };
	delete missingVersion["webhook-api-version"];
	for (const wrong of [
		{ ...req, headers: missingVersion },
		{ ...req, body: `${req.body} ` },
		signed(secret, data, "order.paid", 301),
		signed(secret, data, "order.paid", -301),
		{ ...req, headers: { ...req.headers, "webhook-id": randomUUID() } },
		{ ...req, headers: { ...req.headers, "webhook-api-version": "2026-09" } },
		signed(other, data),
	]) {
		expect((await deliver(a, wrong)).status).toBe(400);
	}
	expect((await deliver(a, req, "live")).status).toBe(400);
	expect((await deliver(b, req)).status).toBe(400);
	expect((await ok(get(a))).test.last_result).toBeNull();
	expect((await ok(deliver(a, signed(secret, order)))).result).toBe(
		"unsupported",
	);
	expect((await ok(deliver(b, signed(other, data)))).result).toBe("foreign");
	expect(await rows(a)).toEqual([]);
	expect((await ok(deliver(a, req))).result).toBe("recorded");
	expect((await ok(deliver(a, req))).result).toBe("duplicate");
	expect((await ok(deliver(a, signed(live, data), "live"))).result).toBe(
		"recorded",
	);
	expect(
		(await ok(deliver(b, signed(other, tagged(b, { id: data.id }))))).result,
	).toBe("foreign");
	expect(await rows(b)).toEqual([]);
	expect(await rows(a)).toEqual(
		[false, true].map((livemode) => ({
			type: "payment",
			amount: 2000,
			livemode,
			user_id: null,
		})),
	);
	for (const content of [
		await dumpDatabase(scratch()),
		JSON.stringify(lines),
		JSON.stringify(await ok(get(a))),
	])
		expect(
			[
				secret,
				req.headers["webhook-signature"],
				order.customer.email,
				order.customer.name,
			].some((s) => content.includes(s)),
		).toBe(false);
});

it("waits for a signed order, deduplicates partial refunds and accepts a renewal before initial purchase", async () => {
	const a = await make("movements"),
		secret = fresh();
	await ok(put(a, secret));
	const purchase = signed(secret, tagged(a));
	const sendRefund = (data: unknown, type = "refund.created") =>
		deliver(a, signed(secret, data, type));
	expect((await sendRefund(refund)).status).toBe(503);
	expect((await ok(get(a))).test.last_result).toBe("pending");
	expect(await rows(a)).toEqual([]);
	await ok(deliver(a, purchase));
	for (const patch of [
		{ customer_id: randomUUID() },
		{ currency: "usd" },
		{ subscription_id: randomUUID() },
	]) {
		expect((await ok(sendRefund({ ...refund, ...patch }))).result).toBe(
			"foreign",
		);
	}
	expect((await ok(sendRefund(refund))).result).toBe("recorded");
	expect((await ok(sendRefund(refund, "refund.updated"))).result).toBe(
		"duplicate",
	);
	const second = { ...refund, id: randomUUID(), amount: 900, tax_amount: 150 };
	await ok(sendRefund(second));
	await ok(sendRefund(second));
	await ok(deliver(a, signed(secret, tagged(a), "order.refunded")));
	const subscription_id = randomUUID();
	const subscription = {
		id: subscription_id,
		customer_id: order.customer_id,
		product_id: order.product_id,
	};
	for (const billing_reason of ["subscription_cycle", "subscription_create"]) {
		const event = signed(
			secret,
			tagged(a, {
				id: randomUUID(),
				billing_reason,
				subscription_id,
				subscription,
			}),
		);
		expect((await ok(deliver(a, event))).result).toBe("recorded");
		expect((await ok(deliver(a, event))).result).toBe("duplicate");
	}
	expect((await rows(a)).map((r) => [r.type, r.amount])).toEqual([
		["payment", 2000],
		["payment", 2000],
		["refund", 500],
		["refund", 900],
		["renewal", 2000],
	]);
	expect((await dumpDatabase(scratch())).includes(refund.metadata.note)).toBe(
		false,
	);
});

it("deduplicates with POST /v1/revenue but only a verified order proves refund ownership", async () => {
	const a = await make("generic"),
		b = await make("sibling-refund"),
		secret = fresh(),
		other = fresh();
	await ok(put(a, secret));
	await ok(put(b, other));
	const id = randomUUID(),
		data = tagged(a, { id }),
		ref = { ...refund, id: randomUUID(), order_id: id };
	const generic = {
		site: a.site.siteKey,
		provider: "polar",
		livemode: false,
		type: "payment",
		provider_object_id: id,
		occurred_at: new Date(order.created_at).toISOString(),
		amount_minor: 2000,
		amount_with_tax_minor: 2400,
		currency: "EUR",
		product_ref: order.product_id,
		customer_ref: order.customer_id,
	};
	expect(
		await ok(call("/v1/revenue", a.headers, "POST", generic)),
	).toMatchObject({ outcome: "stored" });
	expect((await deliver(a, signed(secret, ref, "refund.created"))).status).toBe(
		503,
	);
	expect((await ok(deliver(a, signed(secret, data)))).result).toBe("duplicate");
	// A verified one-off is positive evidence there is no subscription.
	// Generic fills must not turn a later signed refund into a foreign one.
	for (const patch of [
		{ subscription_ref: randomUUID() },
		{ product_ref: randomUUID() },
	]) {
		expect(
			(await call("/v1/revenue", a.headers, "POST", { ...generic, ...patch }))
				.status,
		).toBe(409);
	}
	expect(
		(
			await scratch().pool.query(
				"select subscription_ref from revenue_events where site_id=$1",
				[a.site.id],
			)
		).rows,
	).toEqual([{ subscription_ref: null }]);
	expect(
		(await ok(deliver(a, signed(secret, ref, "refund.created")))).result,
	).toBe("recorded");
	expect(
		(await ok(deliver(b, signed(other, ref, "refund.created")))).result,
	).toBe("foreign");
	expect(
		await ok(call("/v1/revenue", a.headers, "POST", generic)),
	).toMatchObject({ outcome: "duplicate" });
	expect(await rows(a)).toHaveLength(2);
	expect(await rows(b)).toHaveLength(0);
	// A generic order with a conflicting product must not authorize refunds.
	const conflict = randomUUID();
	await ok(
		call("/v1/revenue", a.headers, "POST", {
			...generic,
			product_ref: randomUUID(),
			provider_object_id: conflict,
		}),
	);
	expect(
		(await ok(deliver(a, signed(secret, tagged(a, { id: conflict }))))).result,
	).toBe("unsupported");
	expect(
		(
			await deliver(
				a,
				signed(
					secret,
					{ ...ref, id: randomUUID(), order_id: conflict },
					"refund.created",
				),
			)
		).status,
	).toBe(503);
});

it("requires both modes disconnected before changing selection and keeps old paid objects scoped through reconnect", async () => {
	const a = await make("scope"),
		secret = fresh(),
		id = randomUUID(),
		data = tagged(a, { id });
	const first = await ok(put(a, secret));
	const second = await ok(put(a, fresh(), {}, "live"));
	await ok(deliver(a, signed(secret, data)));
	const updated = { ...a.polar, product_ids: [randomUUID()] };
	const patch = () =>
		call(`/v1/sites/${a.site.id}`, a.headers, "PATCH", {
			settings: { polar: updated },
		});
	expect((await patch()).status).toBe(409);
	await ok(disconnect(a, first.test.revision));
	expect((await patch()).status).toBe(409);
	await ok(
		call(`/v1/sites/${a.site.id}/polar/live`, a.headers, "DELETE", {
			revision: second.live.revision,
			confirm: true,
		}),
	);
	await ok(patch());
	expect(await ok(get(a))).toMatchObject({
		test: { secret_held: false },
		live: { secret_held: false },
	});
	expect((await put(a, secret)).status).toBe(409);
	await ok(put(a, secret, { settings: updated }));
	expect((await ok(deliver(a, signed(secret, data)))).result).toBe("foreign");
	expect(
		(
			await ok(
				deliver(
					a,
					signed(
						secret,
						{ ...refund, id: randomUUID(), order_id: id },
						"refund.created",
					),
				),
			)
		).result,
	).toBe("foreign");
	await sites.update(a.site.id, { archived: true });
	expect((await get(a)).status).toBe(404);
	expect((await put(a, secret)).status).toBe(404);
	expect((await deliver(a, signed(secret, data))).status).toBe(400);
	expect(await rows(a)).toHaveLength(1);
});

it("rejects a stale verified delivery after revocation and rejects a copied seal", async () => {
	const a = await make("raced"),
		secret = fresh(),
		other = fresh();
	const { test } = await ok(put(a, secret));
	const original = sites.get.bind(sites);
	// Revoke between the signature and the monetary transaction.
	const lookup = vi.spyOn(sites, "get").mockImplementationOnce(async (id) => {
		const snapshot = await original(id);
		await ok(put(a, other, { revision: test.revision }));
		return snapshot;
	});
	try {
		expect(
			(await deliver(a, signed(secret, tagged(a, { id: randomUUID() }))))
				.status,
		).toBe(400);
	} finally {
		lookup.mockRestore();
	}
	expect(await rows(a)).toHaveLength(0);
	await ok(put(a, fresh(), {}, "live"));
	await scratch().pool.query(
		`update polar_connections t set ciphertext=s.ciphertext,nonce=s.nonce,tag=s.tag from polar_connections s
 where s.site_id=t.site_id and t.site_id=$1 and t.livemode and not s.livemode`,
		[a.site.id],
	);
	expect(await ok(get(a))).toMatchObject({
		test: { secret_opens: true },
		live: { secret_held: true, secret_opens: false },
	});
	expect(
		(await deliver(a, signed(other, tagged(a, { id: randomUUID() })), "live"))
			.status,
	).toBe(400);
});

it("refuses oversized or malformed deliveries and secret-bearing invalid keys with no echo", async () => {
	const a = await make("bounded"),
		secret = fresh();
	const invalid = await put(a, secret, { [secret]: "synthetic" });
	expect(invalid.status).toBe(400);
	expect((await invalid.text()).includes(secret)).toBe(false);
	await ok(put(a, secret));
	const req = signed(secret, tagged(a, { id: randomUUID() }));
	expect(
		(
			await deliver(
				a,
				signed(secret, { ...order, untrusted: "x".repeat(1024 * 1024) }),
			)
		).status,
	).toBe(400);
	expect(
		(
			await deliver(a, {
				...req,
				headers: {
					...req.headers,
					"webhook-signature": `v1,${"a".repeat(1100)}`,
				},
			})
		).status,
	).toBe(400);
	expect(
		(
			await deliver(a, {
				...req,
				headers: {
					...req.headers,
					"webhook-signature": `v1,${randomBytes(32).toString("base64")} ${req.headers["webhook-signature"]}`,
				},
			})
		).status,
	).toBe(200);
	expect(JSON.stringify(lines).includes(secret)).toBe(false);
});

it("remembers signed exclusions only for valid foreign orders in the same revision and retains health across later success", async () => {
	const a = await make("exclusions", { products: [randomUUID()] }),
		secret = fresh();
	const { test } = await ok(put(a, secret));
	const id = randomUUID(),
		bad = randomUUID(),
		send = (key: string, order_id: string) =>
			deliver(
				a,
				signed(
					key,
					{ ...refund, id: randomUUID(), order_id },
					"refund.created",
				),
			);
	expect((await ok(deliver(a, signed(secret, tagged(a, { id }))))).result).toBe(
		"foreign",
	);
	expect((await ok(send(secret, id))).result).toBe("foreign");
	expect(
		(
			await ok(
				deliver(a, signed(secret, tagged(a, { id: bad, total_amount: 0 }))),
			)
		).result,
	).toBe("unsupported");
	expect((await ok(get(a))).test).toMatchObject({
		last_problem: "unsupported",
		last_problem_at: now.toISOString(),
	});
	expect((await send(secret, bad)).status).toBe(503);
	await ok(
		deliver(
			a,
			signed(secret, tagged(a, { id: randomUUID() }), "order.refunded"),
		),
	);
	expect((await ok(get(a))).test).toMatchObject({
		last_problem: "pending",
		last_problem_at: now.toISOString(),
		last_result: "ignored",
	});
	const unpaid = randomUUID();
	expect(
		(
			await ok(
				deliver(
					a,
					signed(
						secret,
						tagged(a, { id: unpaid, paid: false, status: "pending" }),
					),
				),
			)
		).result,
	).toBe("ignored");
	expect((await send(secret, unpaid)).status).toBe(503);
	const replacement = fresh();
	expect(
		(await ok(put(a, replacement, { revision: test.revision }))).test,
	).toMatchObject({ last_problem: null, last_problem_at: null });
	expect((await send(replacement, id)).status).toBe(503);
	const dump = await dumpDatabase(scratch());
	expect([id, bad].some((value) => dump.includes(value))).toBe(false);
});

it("reconciles an independent EUR statement by site, provider, mode and half-open UTC window", async () => {
	const a = await make("statement"),
		b = await make("different-books"),
		secret = fresh(),
		id = randomUUID(),
		refundId = randomUUID();
	await ok(put(a, secret));
	await ok(deliver(a, signed(secret, tagged(a, { id }))));
	await ok(
		deliver(
			a,
			signed(
				secret,
				{ ...refund, id: refundId, order_id: id },
				"refund.created",
			),
		),
	);
	const movements = [
		{
			type: "payment",
			provider_object_id: id,
			payment_object_id: null,
			occurred_at: "2026-12-10T12:00:00.123Z",
			amount_minor: 2000,
			currency: "EUR",
		},
		{
			type: "refund",
			provider_object_id: refundId,
			payment_object_id: id,
			occurred_at: "2026-12-11T13:00:00.123Z",
			amount_minor: 500,
			currency: "EUR",
		},
	];
	const check = (t: Target, extra: Record<string, unknown> = {}) =>
		ok(
			call(
				`/v1/sites/${t.site.id}/query/revenue/reconcile`,
				t.headers,
				"POST",
				{
					site_id: t.site.id,
					source: "statement",
					provider: "polar",
					complete: true,
					mode: "test",
					since: "2026-12-10T12:00:00.123Z",
					until: "2026-12-12T00:00:00.000Z",
					movements,
					...extra,
				},
			),
		);
	const matches = (amount: number) => ({
		status: "match",
		currencies: [
			{
				currency: "EUR",
				provider_minor: amount,
				stored_minor: amount,
				difference_minor: 0,
			},
		],
	});
	expect(await check(a)).toMatchObject(matches(1500));
	expect(
		await check(a, {
			until: "2026-12-11T13:00:00.123Z",
			movements: movements.slice(0, 1),
		}),
	).toMatchObject(matches(2000));
	for (const report of [
		await check(b, { movements: [] }),
		await check(a, { mode: "live", movements: [] }),
		await check(a, { provider: undefined, movements: [] }),
	])
		expect(report).toMatchObject({ status: "match", currencies: [] });
});

it("credits the linked account, renewal and refund only under explicit trust of external IDs", async () => {
	const { pool } = scratch();
	for (const trust of [false, true]) {
		const a = await make(trust ? "trusted" : "cookieless", { trust }),
			secret = fresh(),
			session = randomUUID(),
			visitor = randomBytes(16),
			account = randomUUID(),
			at = "2026-12-09T12:00:00Z";
		// Same backend-proven session as the attribution fixtures (#18), even on
		// the site that must decline the provider's external account evidence.
		await pool.query(
			`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,pageviews,events,duration_seconds,bounce,channel,source,landing_page,rules_version)
 values($1,$2,$3,$4,$4,'/offer','/offer',1,1,0,true,'search','Google','/offer',2)`,
			[session, a.site.id, visitor, at],
		);
		await pool.query(
			`insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,$5,'backend')`,
			[session, a.site.id, visitor, account, at],
		);
		await ok(put(a, secret));
		const id = randomUUID(),
			subscription_id = randomUUID();
		const first = signed(
			secret,
			tagged(a, {
				id,
				subscription_id,
				billing_reason: "subscription_create",
				customer: { ...order.customer, external_id: account },
			}),
		);
		await ok(deliver(a, first));
		expect((await ok(deliver(a, first))).result).toBe("duplicate");
		await ok(
			deliver(
				a,
				signed(
					secret,
					tagged(a, {
						id: randomUUID(),
						subscription_id,
						billing_reason: "subscription_cycle",
						created_at: "2026-12-12T12:00:00Z",
					}),
				),
			),
		);
		await ok(
			deliver(
				a,
				signed(
					secret,
					{ ...refund, id: randomUUID(), order_id: id, subscription_id },
					"refund.created",
				),
			),
		);
		const facts = await pool.query(
			"select type,user_id,attribution_state,attribution_basis,last_source from revenue_events where site_id=$1 order by type",
			[a.site.id],
		);
		expect(facts.rows).toEqual(
			[
				["payment", "user"],
				["refund", "payment"],
				["renewal", "customer"],
			].map(([type, basis]) => ({
				type,
				user_id: trust && type === "payment" ? account : null,
				attribution_state: trust ? "attributed" : "unattributed",
				attribution_basis: trust ? basis : null,
				last_source: trust ? "Google" : null,
			})),
		);
	}
});
