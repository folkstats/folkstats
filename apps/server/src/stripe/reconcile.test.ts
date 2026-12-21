import { randomBytes } from "node:crypto";
import { run } from "@folkstats/cli";
import { afterEach, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { sealStripeSecret } from "../store/stripe-secret-store.js";
import {
	fakeKeyStore,
	fakeSiteStore,
	fakeStore,
	fakeStripeSecretStore,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import {
	fakeCheckoutSession,
	fakeDispute,
	fakeEvent,
	fakeInvoice,
	fakeInvoicePayment,
	fakeRefund,
	newSigningSecret,
} from "../testing/fake-stripe.js";
import { STRIPE_HANDLERS, stripeEventTypes } from "./handlers.js";
import { STRIPE_API_VERSION } from "./version.js";

const NOW = new Date("2026-12-12T12:00:00Z");
const paid = {
	provider_object_id: "pi_shop",
	type: "payment" as const,
	amount_minor: 2000,
	currency: "EUR",
	occurred_at: "2026-12-10T12:00:00.000Z",
	payment_object_id: null,
};
const close: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const f of close.splice(0)) await f();
});
async function setup(products: string[] = []) {
	vi.spyOn(Date, "now").mockReturnValue(NOW.getTime());
	const sites = fakeSiteStore("extended"),
		keys = fakeKeyStore(),
		store = fakeStore(),
		secrets = fakeStripeSecretStore();
	const shop = await sites.create({
		name: "Shop",
		slug: "shop",
		hostnames: ["shop.example"],
		baseCurrency: "EUR",
		timeZone: "UTC",
		settings: {
			stripe: {
				account_id_from: "none",
				account_id_key: null,
				require_site_tag: false,
				products,
			},
		},
	});
	const otherSite = await sites.create({
		name: "Other",
		slug: "other",
		hostnames: ["other.example"],
		baseCurrency: "EUR",
		timeZone: "UTC",
		settings: {},
	});
	const local = [{ ...paid }];
	store.reconciliationRows = async (_site, _live, _from, _to, provider) =>
		provider === "polar"
			? [
					{
						...paid,
						provider_object_id: "7166232f-5495-4db4-b4b2-e024357cb046",
					},
				]
			: local;
	const apiKey = (await testKey(keys, { scopes: ["read"], siteId: shop.id }))
		.key;
	const encryptionKey = testEncryptionKey();
	const stripeKey = ["rk", "test", randomBytes(16).toString("hex")].join("_");
	const endpoint = {
		id: "we_shop",
		url: `https://stats.example.com/v1/integrations/stripe/${shop.id}`,
		metadata: { molted_metrics_site: shop.id },
		enabled_events: stripeEventTypes(STRIPE_HANDLERS),
		status: "enabled",
		livemode: false,
		api_version: STRIPE_API_VERSION,
	};
	await secrets.put(
		shop.id,
		false,
		sealStripeSecret(
			createSecretBox(encryptionKey),
			shop.id,
			false,
			newSigningSecret(),
		),
		new Date("2026-11-05"),
		{ endpointId: endpoint.id, eventTypes: endpoint.enabled_events },
	);
	const server = await serveApp(
		createApp(
			testOptions({
				store,
				keys,
				sites,
				encryptionKey,
				stripeSecrets: secrets,
				publicUrl: "https://stats.example.com",
				dashboardOrigin: "http://127.0.0.1:9",
				now: () => NOW,
			}),
		),
	);
	close.push(server.close);
	const events = [
		fakeEvent({
			type: "checkout.session.completed",
			object: fakeCheckoutSession({ payment_intent: "pi_shop" }),
		}),
	];
	const submissions: string[] = [];
	const provider: string[] = [];
	const lists: Record<string, unknown[]> = { events };
	const individual: Record<string, unknown> = {};
	async function post(id: string, body: unknown) {
		const res = await fetch(
			`http://127.0.0.1:${server.port}/v1/sites/${id}/query/revenue/reconcile`,
			{
				method: "POST",
				headers: {
					authorization: "Bearer " + apiKey,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			},
		);
		return { status: res.status, json: await res.json() };
	}
	async function cli(
		options: {
			doctor?: boolean;
			missing?: boolean;
			denied?: boolean;
			more?: boolean;
			paged?: boolean;
			args?: string[];
			input?: string;
		} = {},
	) {
		const lines: string[] = [],
			err: string[] = [];
		const code = await run(
			[
				...(options.doctor
					? ["doctor"]
					: (options.args ?? [
							"reconcile",
							"shop",
							"--mode",
							"test",
							"--from",
							"2026-12-10",
							"--to",
							"2026-12-10",
						])),
				"--json",
			],
			{
				env: {
					METRICS_URL: `http://127.0.0.1:${server.port}`,
					METRICS_API_KEY: apiKey,
					...(options.missing ? {} : { METRICS_STRIPE_TEST_KEY: stripeKey }),
				},
				out: (s) => lines.push(s),
				err: (s) => err.push(s),
				input: async () => options.input ?? "",
				roundTrip: { waitMs: 0, pollMs: 1 },
				stripeApiUrl: "http://127.0.0.1:1",
				fetch: async (request) => {
					const url = new URL(request.url);
					if (url.hostname !== "127.0.0.1") throw Error("loopback only");
					if (url.port === String(server.port)) {
						if (url.pathname.endsWith("/reconcile"))
							submissions.push(await request.clone().text());
						return fetch(request);
					}
					provider.push(url.pathname);
					if (
						request.method !== "GET" ||
						request.headers.get("authorization") !== `Bearer ${stripeKey}`
					)
						return Response.json({}, { status: 403 });
					if (url.pathname.endsWith("/we_shop")) return Response.json(endpoint);
					if (options.denied)
						return Response.json(
							{ error: { message: "private-message" } },
							{ status: 403 },
						);
					const resource = url.pathname.slice(4);
					if (individual[resource]) return Response.json(individual[resource]);
					if (options.paged && resource === "events") {
						const after = url.searchParams.get("starting_after");
						if (!after)
							return Response.json({
								object: "list",
								has_more: true,
								data: events.slice(0, 1),
							});
						if (after !== events[0]?.id)
							return Response.json({}, { status: 400 });
						return Response.json({
							object: "list",
							has_more: false,
							data: events.slice(1),
						});
					}
					return Response.json({
						object: "list",
						has_more: !!options.more,
						data: lists[resource] ?? [],
					});
				},
			},
		);
		const out = lines.join("\n");
		for (const marker of [
			stripeKey,
			apiKey,
			"private-message",
			"jenny.rosen",
			"customer_details",
		])
			if ([out, err.join(""), ...submissions].some((s) => s.includes(marker)))
				throw Error("private provider fields escaped");
		return { code, body: out ? JSON.parse(out) : null };
	}
	return {
		cli,
		otherSite,
		post,
		lists,
		individual,
		local,
		events,
		provider,
		submissions,
		endpoint,
		shop,
	};
}
it("compares independent Stripe amounts, then catches deletion, an extra row and offsetting differences", async () => {
	const t = await setup();
	const match = await t.cli();
	expect(match.code).toBe(0);
	expect(match.body).toMatchObject({
		status: "match",
		source: "stripe_api",
		currencies: [
			{
				currency: "EUR",
				provider_minor: 2000,
				stored_minor: 2000,
				difference_minor: 0,
			},
		],
		missing_locally: [],
		missing_upstream: [],
		mismatched: [],
	});
	expect(t.provider).toContain("/v1/events");
	t.local.length = 0;
	const gone = await t.cli();
	expect(gone.code).toBe(1);
	expect(gone.body.missing_locally).toMatchObject([
		{ provider_object_id: "pi_shop" },
	]);
	expect(gone.body.currencies[0].difference_minor).toBe(2000);
	t.local.push({ ...paid, provider_object_id: "pi_extra" });
	const extra = await t.cli();
	expect(extra.body.currencies[0].difference_minor).toBe(0);
	expect(extra.body.missing_upstream).toMatchObject([
		{ provider_object_id: "pi_extra" },
	]);
	expect(extra.code).toBe(1);
	t.local[0] = { ...paid, amount_minor: 1999 };
	expect((await t.cli()).body.mismatched).toHaveLength(1);
});
it("checks seven days, never passes with no key, a denied read or a repeated page", async () => {
	const t = await setup();
	const outcome = async (options = {}) =>
		(await t.cli({ doctor: true, ...options })).body.find(
			(r: { id: string }) => r.id === "reconcile",
		);
	expect((await outcome()).status).toBe("pass");
	expect(JSON.parse(t.submissions[0] ?? "{}")).toMatchObject({
		since: "2026-12-05T12:00:00.000Z",
		until: "2026-12-12T12:00:00.000Z",
		mode: "test",
	});
	t.local.length = 0;
	expect((await outcome()).status).toBe("fail");
	for (const options of [{ missing: true }, { denied: true }, { more: true }])
		expect((await outcome(options)).status).toBe("blind");
});
it("takes failed refunds from current objects, scales dispute pairs and excludes other sites' movements", async () => {
	const t = await setup();
	const other = fakeCheckoutSession({
		payment_intent: "pi_foreign",
		metadata: { mm_site: "another" },
	});
	t.events.push(
		fakeEvent({ type: "checkout.session.completed", object: other }),
	);
	t.lists.refunds = [
		fakeRefund(
			{ paymentIntent: "pi_shop", amount: 600 },
			{ id: "re_shop", status: "failed" },
		),
		fakeRefund({ paymentIntent: "pi_foreign" }, { id: "re_foreign" }),
	];
	for (const back of [true, false])
		t.events.push(
			fakeEvent({
				type: back
					? "charge.dispute.funds_reinstated"
					: "charge.dispute.funds_withdrawn",
				created: Date.parse(paid.occurred_at) / 1000 + (back ? 3600 : 0),
				object: fakeDispute(
					{ paymentIntent: "pi_shop", amount: 606 },
					{ id: "du_shop", status: back ? "won" : "needs_response" },
				),
			}),
		);
	const { body } = await t.cli();
	expect(body.status).toBe("difference");
	expect(body.missing_locally).toHaveLength(4);
	expect(body.missing_locally).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ type: "refund", amount_minor: 500 }),
			expect.objectContaining({ type: "refund_reversed", amount_minor: 500 }),
			expect.objectContaining({ type: "dispute", amount_minor: 505 }),
			expect.objectContaining({
				type: "dispute_reversed",
				amount_minor: 505,
				occurred_at: "2026-12-10T13:00:00.000Z",
			}),
		]),
	);
	expect(body.currencies[0].difference_minor).toBe(0);
	expect(JSON.stringify([body, t.submissions])).not.toContain("foreign");
});
it("resolves an earlier invoice directly and refuses ambiguous links and unknown prior rounding", async () => {
	const t = await setup();
	const link = (invoice: string) =>
		fakeInvoicePayment({ invoice, paymentIntent: "pi_old" });
	t.lists.invoice_payments = [link("in_old")];
	t.individual["invoices/in_old"] = fakeInvoice(
		{
			subscription: "sub_old",
			customer: "cus_old",
			paidAt: "2026-07-01T10:00:00Z",
		},
		{ id: "in_old" },
	);
	t.lists.refunds = [fakeRefund({ paymentIntent: "pi_old", amount: 1200 })];
	expect((await t.cli()).body.missing_locally).toMatchObject([
		{ type: "refund", payment_object_id: "in_old", amount_minor: 1000 },
	]);
	t.lists.invoice_payments.push(link("in_extra"));
	expect((await t.cli()).body.status).toBe("blind");
	t.lists.invoice_payments.pop();
	t.lists.refunds = [fakeRefund({ paymentIntent: "pi_old", amount: 1 })];
	expect((await t.cli()).body.status).toBe("blind");
});
it("rejects foreign endpoint metadata and snapshots of another mode or major release", async () => {
	const t = await setup();
	t.endpoint.metadata.molted_metrics_site = "foreign";
	expect((await t.cli()).body.status).toBe("blind");
	t.endpoint.metadata.molted_metrics_site = t.shop.id;
	const event = t.events[0];
	if (!event) throw Error();
	event.livemode = true;
	expect((await t.cli()).body.status).toBe("blind");
	event.livemode = false;
	event.api_version = "2024-01-01.older";
	expect((await t.cli()).body.status).toBe("blind");
	expect(t.submissions).toEqual([]);
});
it("selects only the requested provider for Polar and legacy statements", async () => {
	const t = await setup();
	const movement = {
		...paid,
		provider_object_id: "7166232f-5495-4db4-b4b2-e024357cb046",
	};
	const request = {
		site_id: t.shop.id,
		mode: "test",
		source: "statement",
		since: "2026-12-01T00:00:00Z",
		until: "2026-12-11T00:00:00Z",
		complete: true,
	};
	const polar = { ...request, provider: "polar", movements: [movement] };
	const result = await t.post(t.shop.id, polar);
	expect(result.status).toBe(200);
	expect(result.json).toMatchObject({ provider: "polar", status: "match" });
	expect(
		(await t.post(t.shop.id, { ...request, movements: [paid] })).json,
	).toMatchObject({ status: "match" });
	expect(
		(
			await t.post(t.shop.id, {
				...polar,
				movements: [{ ...movement, amount_minor: 3700 }],
			})
		).json,
	).toMatchObject({
		status: "difference",
		currencies: [{ currency: "EUR", difference_minor: 1700 }],
	});
	expect(
		(await t.post(t.shop.id, { ...polar, movements: [] })).json,
	).toMatchObject({ status: "difference", missing_upstream: [movement] });
	expect(
		(await t.post(t.shop.id, { ...polar, movements: [paid] })).status,
	).toBe(400);
});
it("accepts a historical statement without a key, checking the site, completeness and period", async () => {
	const t = await setup();
	const statement = {
		source: "statement",
		mode: "test",
		site_id: t.shop.id,
		complete: true,
		since: "2026-12-01T00:00:00Z",
		until: "2026-12-11T00:00:00Z",
		movements: [paid],
	};
	const submit = (body: unknown) =>
		t.cli({
			args: ["reconcile", "shop", "--statement"],
			input: JSON.stringify(body),
			missing: true,
		});
	expect((await submit(statement)).body.status).toBe("match");
	expect(t.provider).toEqual([]);
	for (const patch of [
		{ source: "stripe_api" },
		{ complete: false },
		{ unknown: "customer" },
		{ movements: [paid, paid] },
		{ until: paid.occurred_at },
	])
		expect((await submit({ ...statement, ...patch })).code).toBe(2);
	expect(t.submissions).toHaveLength(1);
	const foreign = t.otherSite.id;
	expect(
		(await t.post(foreign, { ...statement, site_id: foreign })).status,
	).toBe(404);
	expect(
		(await t.post(t.shop.id, { ...statement, site_id: foreign })).status,
	).toBe(400);
	expect(
		(await t.post(t.shop.id, { ...statement, complete: false })).status,
	).toBe(400);
	const rows = Array.from({ length: 2000 }, (_, i) => ({
		...paid,
		provider_object_id: "pi_" + String(i).padStart(252, "a"),
	}));
	const post = (movements: unknown[]) =>
		t.post(t.shop.id, { ...statement, movements });
	expect((await post(rows)).status).toBe(200);
	expect((await post([...rows, paid])).status).toBe(400);
	expect(
		(
			await post([
				{ ...paid, amount_minor: Number.MAX_SAFE_INTEGER },
				{ ...paid, provider_object_id: "pi_two" },
			])
		).json,
	).toMatchObject({ status: "blind", reason: "total_out_of_range" });
	expect((await post([])).json).toMatchObject({
		status: "difference",
		missing_upstream: [paid],
	});
});
it("compares product-filtered invoices, honors an explicit foreign tag and splits currencies", async () => {
	const t = await setup(["prod_plan"]);
	const invoice = (id: string, metadata = {}) =>
		fakeInvoice(
			{
				subscription: "sub_shop",
				customer: "cus_shop",
				billingReason: "subscription_cycle",
				metadata,
			},
			{ id },
		);
	t.events.push(
		fakeEvent({ type: "invoice.paid", object: invoice("in_ours") }),
		fakeEvent({
			type: "invoice.paid",
			object: invoice("in_foreign", { mm_site: "another" }),
		}),
		fakeEvent({
			type: "checkout.session.async_payment_succeeded",
			object: fakeCheckoutSession({
				metadata: { mm_site: t.shop.siteKey },
				currency: "jpy",
				payment_intent: "pi_yen",
			}),
		}),
	);
	const { body } = await t.cli();
	expect(body.missing_upstream).toEqual([paid]);
	expect(body.missing_locally).toMatchObject([
		{
			provider_object_id: "in_ours",
			type: "renewal",
			occurred_at: "2026-12-10T11:59:00.000Z",
		},
		{ provider_object_id: "pi_yen", type: "payment" },
	]);
	expect(body.currencies).toMatchObject([
		{ currency: "EUR", difference_minor: 0 },
		{ currency: "JPY", difference_minor: 2000 },
	]);
	expect(JSON.stringify(t.submissions)).not.toContain("foreign");
});
it("fails closed on parent mode, a missing recent payment event or an incomplete snapshot", async () => {
	const t = await setup();
	t.lists.refunds = [fakeRefund({ paymentIntent: "pi_missing" })];
	const parent = fakeCheckoutSession({
		payment_intent: "pi_missing",
		livemode: true,
	});
	t.lists["checkout/sessions"] = [parent];
	expect((await t.cli()).body.status).toBe("blind");
	parent.livemode = false;
	expect((await t.cli()).body.status).toBe("blind");
	parent.created = Date.parse("2026-08-01T00:00:00Z") / 1000;
	delete parent.metadata;
	expect((await t.cli()).body.status).toBe("blind");
	expect(t.submissions).toEqual([]);
});
it("rejects periods before connection and accepts empty complete comparisons without a doctor pass", async () => {
	const t = await setup();
	t.events.length = 0;
	t.local.length = 0;
	const { body } = await t.cli({ doctor: true });
	expect(body.find((r: { id: string }) => r.id === "reconcile").status).toBe(
		"skip",
	);
	expect(
		(
			await t.cli({
				args: [
					"reconcile",
					"shop",
					"--mode",
					"test",
					"--from",
					"2025-01-01",
					"--to",
					"2025-01-02",
				],
			})
		).body.status,
	).toBe("blind");
});
it("follows the cursor and compares exact UTC bounds at millisecond precision", async () => {
	const t = await setup();
	const created = Date.parse(paid.occurred_at) / 1000;
	for (const delta of [-1, 0, 1])
		t.events.push(
			fakeEvent({
				type: "checkout.session.completed",
				created: created + delta,
				object: fakeCheckoutSession({
					payment_intent: "pi_page" + (delta + 1),
				}),
			}),
		);
	const { body } = await t.cli({
		paged: true,
		args: [
			"reconcile",
			"shop",
			"--mode",
			"test",
			"--since",
			"2026-12-10T11:59:59.999Z",
			"--until",
			"2026-12-10T12:00:01.000Z",
		],
	});
	expect(body?.missing_locally).toEqual([
		{ ...paid, provider_object_id: "pi_page1" },
	]);
	expect(t.provider.filter((p) => p === "/v1/events")).toHaveLength(2);
});
it.each(["parent", "pricing", "product", "payment", "paid time"])(
	"reports blind despite a matching row when %s evidence is missing",
	async (field) => {
		const t = await setup(["prod_plan"]);
		t.events[0] = fakeEvent({
			type: "checkout.session.completed",
			object: fakeCheckoutSession({
				payment_intent: "pi_shop",
				metadata: { mm_site: t.shop.siteKey },
			}),
		});
		if (field === "paid time") {
			t.lists.refunds = [
				fakeRefund({ paymentIntent: "pi_missing", amount: 1200 }),
			];
			t.lists["checkout/sessions"] = [
				fakeCheckoutSession({
					payment_intent: "pi_missing",
					created: Date.parse("2026-08-01T00:00:00Z") / 1000,
					metadata: { mm_site: "other" },
				}),
			];
		} else if (field === "payment") {
			t.events.push(
				fakeEvent({
					type: "invoice_payment.paid",
					object: fakeInvoicePayment(
						{ invoice: "in_shop", paymentIntent: "pi_missing" },
						{ payment: {} },
					),
				}),
			);
		} else {
			const line =
				field === "pricing"
					? {}
					: {
							pricing: {
								type: "price_details",
								price_details: { price: "price_other" },
							},
						};
			t.events.push(
				fakeEvent({
					type: "invoice.paid",
					object: fakeInvoice(
						{ subscription: "sub_shop", customer: "cus_shop" },
						field === "parent"
							? { parent: {} }
							: { lines: { data: [line], has_more: false } },
					),
				}),
			);
		}
		const { body } = await t.cli({ doctor: true });
		expect(body.find((r: { id: string }) => r.id === "reconcile").status).toBe(
			"blind",
		);
		expect(t.submissions).toEqual([]);
	},
);
