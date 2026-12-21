import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { run } from "./run.js";
import { siteFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

const organization = randomUUID(),
	product = randomUUID(),
	customer = randomUUID(),
	orderId = randomUUID();
const settings = {
	organization_id: organization,
	product_ids: [product],
	require_site_tag: true,
	trust_external_customer_id: false,
};
const site = {
	...siteFixture(),
	settings: { ...siteFixture().settings, polar: settings },
};
const poison = "never relay this customer note";
const order = {
	id: orderId,
	created_at: "2025-01-03T02:10:00.001200Z",
	currency: "eur",
	billing_reason: "purchase",
	status: "partially_refunded",
	paid: true,
	customer_id: customer,
	product_id: product,
	subscription_id: null,
	product: { id: product, organization_id: organization },
	customer: {
		id: customer,
		organization_id: organization,
		external_id: null,
		email: poison,
	},
	metadata: { mm_site: site.site_key, memo: poison },
	net_amount: 1000,
	tax_amount: 200,
	total_amount: 1200,
	applied_balance_amount: 0,
	refunded_amount: 300,
	refunded_tax_amount: 60,
};
const refund = {
	id: randomUUID(),
	order_id: orderId,
	customer_id: customer,
	organization_id: organization,
	subscription_id: null,
	status: "succeeded",
	created_at: "2025-01-04T00:00:00Z",
	currency: "eur",
	amount: 100,
	tax_amount: 20,
};
const reconcile = [
	"reconcile",
	"shop",
	"--provider",
	"polar",
	"--mode",
	"test",
	"--from",
	"2025-01-03",
	"--to",
	"2025-01-04",
];
const mode = ["--mode", "test"];
const polar = (action: string) => [
	"polar",
	action,
	"shop",
	...mode,
	"--confirm",
];
const list = (items: unknown[]) => ({
	items,
	pagination: {
		total_count: items.length,
		max_page: Math.ceil(items.length / 100),
	},
});
function fake() {
	const secret = ["whsec", randomBytes(32).toString("base64")].join("_");
	const token = randomBytes(25).toString("hex"),
		liveToken = randomBytes(30).toString("hex");
	const env = {
		HOME: "/nonexistent",
		METRICS_URL: "https://metrics.example",
		METRICS_API_KEY: fakeApiKey(),
		METRICS_POLAR_TEST_WEBHOOK_SECRET: secret,
		METRICS_POLAR_TEST_TOKEN: token,
		METRICS_POLAR_LIVE_TOKEN: liveToken,
	};
	const url = (mode: string) =>
		`${env.METRICS_URL}/v1/integrations/polar/${site.id}/${mode}`;
	const disconnected = {
		webhook_url: url("test"),
		secret_held: false,
		secret_opens: false,
		last_verified_at: null,
		last_result: null,
		last_problem: null,
		last_problem_at: null,
		revision: null as string | null,
	};
	const state = {
		site_id: site.id,
		settings,
		api_version: "2026-10",
		event_types: [
			"order.paid",
			"order.refunded",
			"refund.created",
			"refund.updated",
		],
		test: { ...disconnected },
		live: { ...disconnected, webhook_url: url("live") },
	};
	const calls: string[] = [],
		statements: Record<string, unknown>[] = [];
	let valid = true;
	const provider = {
		orders: (_page: number) => list([order]),
		refunds: (_page: number) =>
			list([
				refund,
				{ ...refund, id: randomUUID(), amount: 200, tax_amount: 40 },
			]),
		version: "2026-10",
		status: 200,
		reportStatus: "match",
		wrongScope: false,
	};
	const request = async (req: Request) => {
		const url = new URL(req.url);
		calls.push(`${req.method} ${url.origin}${url.pathname}`);
		if (
			url.origin === "https://sandbox-api.polar.sh" ||
			url.origin === "https://api.polar.sh"
		) {
			valid &&=
				req.method === "GET" &&
				req.redirect === "manual" &&
				req.headers.get("authorization") ===
					"Bearer " +
						(url.origin === "https://sandbox-api.polar.sh"
							? token
							: liveToken) &&
				req.headers.get("polar-version") === "2026-10" &&
				url.searchParams.get("organization_id") === organization &&
				url.searchParams.get("limit") === "100";
			const page = Number(url.searchParams.get("page"));
			const reply =
				url.pathname === "/v1/orders/"
					? provider.orders(page)
					: url.pathname === "/v1/refunds/"
						? provider.refunds(page)
						: null;
			return Response.json(reply, {
				status: provider.status,
				headers: {
					"Polar-Version": provider.version,
					Location: "https://unrelated.invalid/",
				},
			});
		}
		if (url.origin !== env.METRICS_URL) throw Error(poison);
		if (!["/health", "/api/event"].includes(url.pathname))
			valid &&=
				req.headers.get("authorization") === `Bearer ${env.METRICS_API_KEY}`;
		if (url.pathname === "/health")
			return Response.json({
				status: "ok",
				version: "0.0.0",
				database: true,
				dashboard: true,
			});
		if (url.pathname === "/v1/sites") return Response.json({ sites: [site] });
		const base = `/v1/sites/${site.id}`;
		if (url.pathname === base) return Response.json(site);
		if (url.pathname === `${base}/polar`) return Response.json(state);
		if (url.pathname === `${base}/polar/test`) {
			const b = (await req.json()) as {
				confirm: boolean;
				revision: string | null;
				secret?: string;
				webhook_url?: string;
				settings: typeof settings;
			};
			valid &&= b.confirm === true && b.revision === state.test.revision;
			if (req.method === "PUT") {
				valid &&=
					b.secret === secret &&
					b.webhook_url === state.test.webhook_url &&
					b.settings.organization_id === organization;
				state.test = {
					...state.test,
					secret_held: true,
					secret_opens: true,
					revision: state.test.revision ?? randomUUID(),
				};
			} else if (req.method === "DELETE") state.test = { ...disconnected };
			else throw Error(poison);
			return Response.json({ ...state, secret });
		}
		if (url.pathname === `${base}/query/revenue/reconcile`) {
			const b = (await req.json()) as Record<string, unknown>;
			statements.push(b);
			return Response.json({
				site_id: site.id,
				mode: b.mode,
				source: b.source,
				provider: provider.wrongScope ? "stripe" : b.provider,
				status: provider.reportStatus,
				since: b.since,
				until: b.until,
				currencies: [
					{
						currency: "EUR",
						provider_minor: 700,
						stored_minor: 700,
						difference_minor: 0,
					},
				],
				missing_locally: [],
				missing_upstream: [],
				mismatched: [],
			});
		}
		throw Error(poison);
	};
	const cli = async (args: string[], input = "") => {
		const output: string[] = [];
		const code = await run([...args, "--json"], {
			env,
			fetch: request,
			input: async () => input,
			out: (t) => output.push(t),
			err: (t) => output.push(t),
		});
		const text = output.join("\n");
		expect(
			[secret, token, liveToken, env.METRICS_API_KEY, poison, customer].some(
				(x) => text.includes(x),
			),
		).toBe(false);
		expect(valid).toBe(true);
		return { code, text };
	};
	return { cli, calls, env, state, statements, provider };
}

describe("Polar CLI (#453)", () => {
	it("previews, confirms twice, reports local health and removes only this mode", async () => {
		const { cli, state, calls } = fake();
		const preview = await cli(["polar", "preview", "shop", ...mode]);
		expect(preview.code).toBe(0);
		expect(preview.text).toContain(state.test.webhook_url);
		expect(preview.text).toContain("order.paid");
		expect((await cli(["polar", "connect", "shop", ...mode])).code).toBe(2);
		expect(state.test.secret_held).toBe(false);
		expect((await cli(polar("connect"))).code).toBe(0);
		const rev = state.test.revision;
		expect(rev).toBeTruthy();
		expect((await cli(polar("connect"))).code).toBe(0);
		expect(state.test.revision).toBe(rev);
		expect((await cli(["polar", "show", "shop"])).text).toContain(
			'"secret_held": true',
		);
		expect((await cli(["polar", "disconnect", "shop", ...mode])).code).toBe(2);
		expect((await cli(polar("disconnect"))).code).toBe(0);
		expect(state.test.secret_held).toBe(false);
		expect(calls.every((c) => c.includes("metrics.example"))).toBe(true);
	});
	it("refuses duplicate modes, wrong addresses, insecure transport and missing secrets", async () => {
		const { cli, state, env, calls } = fake();
		expect((await cli([...polar("connect"), ...mode])).code).toBe(2);
		state.test.webhook_url = state.live.webhook_url;
		expect((await cli(polar("connect"))).code).not.toBe(0);
		env.METRICS_URL = "http://not-local.example";
		state.test.webhook_url = `${env.METRICS_URL}/v1/integrations/polar/${site.id}/test`;
		expect((await cli(polar("connect"))).code).not.toBe(0);
		env.METRICS_URL = "https://metrics.example";
		env.METRICS_POLAR_TEST_WEBHOOK_SECRET = "";
		expect((await cli(polar("connect"))).code).not.toBe(0);
		expect(calls.some((c) => c.startsWith("PUT"))).toBe(false);
	});
	it("reads both independent lists and sends each refund once without customer data", async () => {
		const { cli, statements, calls } = fake();
		await cli(polar("connect"));
		const result = await cli(reconcile);
		expect(result.code).toBe(0);
		expect(result.text).toContain("polar_api");
		expect(
			calls.filter((c) => c.startsWith("GET https://sandbox-api.polar.sh")),
		).toHaveLength(2);
		expect(statements[0]).toMatchObject({
			site_id: site.id,
			mode: "test",
			provider: "polar",
			source: "polar_api",
			complete: true,
			movements: expect.arrayContaining([
				{
					type: "payment",
					provider_object_id: orderId,
					payment_object_id: null,
					occurred_at: "2025-01-03T02:10:00.001Z",
					currency: "EUR",
					amount_minor: 1000,
				},
				{
					type: "refund",
					provider_object_id: refund.id,
					payment_object_id: orderId,
					occurred_at: "2025-01-04T00:00:00.000Z",
					currency: "EUR",
					amount_minor: 100,
				},
			]),
		});
		expect(statements[0]?.movements).toHaveLength(3);
		expect(JSON.stringify(statements).includes(poison)).toBe(false);
	});
	it("reports blind without posting an incomplete or foreign comparison", async () => {
		for (const bad of [
			{ ...list([order]), pagination: { total_count: 2, max_page: 1 } },
			list([order, order]),
			list([
				{
					...order,
					customer: { ...order.customer, organization_id: randomUUID() },
				},
			]),
			list([{ ...order, status: "unknown" }]),
			list([{ ...order, metadata: {} }]),
			list([]),
		]) {
			const { cli, provider, statements } = fake();
			await cli(polar("connect"));
			provider.orders = () => bad;
			const result = await cli(reconcile);
			expect(result.code).toBe(1);
			expect(result.text).toContain("blind");
			expect(statements).toHaveLength(0);
		}
	});
	it("rejects redirect, version drift and mixed refund customer, mode or currency", async () => {
		for (const change of [
			{ customer_id: randomUUID() },
			{ currency: "usd" },
			{ organization_id: randomUUID() },
			{ order_id: randomUUID() },
			{ livemode: true },
			{ status: "weird" },
			{ redirect: true },
			{ version: true },
		]) {
			const { cli, provider, statements } = fake();
			await cli(polar("connect"));
			if (change.redirect) provider.status = 302;
			else if (change.version) provider.version = "unknown";
			else provider.refunds = () => list([{ ...refund, ...change }]);
			expect((await cli(reconcile)).text).toContain("blind");
			expect(statements).toHaveLength(0);
		}
	});

	it("keeps the preview version out of endpoint setup and refund reads (#482)", async () => {
		const { cli, state, calls, provider, statements } = fake();
		state.api_version = "2027-01";
		expect((await cli(polar("connect"))).code).not.toBe(0);
		expect(calls.some((c) => c.startsWith("PUT"))).toBe(false);

		state.api_version = "2026-10";
		expect((await cli(polar("connect"))).code).toBe(0);
		// Orders returned the pinned version. A different contract for the
		// second list must invalidate the entire statement.
		const refunds = provider.refunds;
		provider.refunds = (page) => {
			provider.version = "2027-01";
			return refunds(page);
		};
		const result = await cli(reconcile);
		expect(provider.version).toBe("2027-01");
		expect(result.code).toBe(1);
		expect(result.text).toContain("blind");
		expect(statements).toHaveLength(0);
	});

	it("doctor separates local evidence from blind and failed comparisons", async () => {
		const { cli, state, env, provider } = fake();
		await cli(polar("connect"));
		const doctor = () => cli(["doctor", "--site", "shop"]);
		const health = async () =>
			JSON.parse((await doctor()).text.split('\n{"error"')[0] ?? "[]")
				.filter((r: { id: string }) => r.id === "polar")
				.map((r: { status: string }) => r.status);
		expect(await health()).toEqual(["blind", "pass"]);
		Object.assign(state.test, {
			last_verified_at: new Date().toISOString(),
			last_result: "recorded",
		});
		expect(await health()).toEqual(["pass", "pass"]);
		state.settings = { ...settings, product_ids: [randomUUID()] };
		expect(await health()).toEqual(["blind"]);
		state.settings = settings;
		state.api_version = "stale";
		expect(await health()).toEqual(["blind"]);
		state.api_version = "2026-10";
		Object.assign(state.test, { last_result: "pending" });
		expect(await health()).toEqual(["warn", "pass"]);
		Object.assign(state.test, { last_result: "recorded" });
		for (const problem of ["unsupported", "pending"]) {
			Object.assign(state.test, {
				last_problem: problem,
				last_problem_at: new Date(Date.now() - 10000).toISOString(),
			});
			expect(await health()).toEqual(["warn", "pass"]);
			expect(
				JSON.parse((await cli(["polar", "show", "shop"])).text).test,
			).toMatchObject({ last_problem: problem, last_result: "recorded" });
		}
		Object.assign(state.test, { last_problem: null, last_problem_at: null });
		provider.version = "bad";
		expect(await health()).toEqual(["pass", "blind"]);
		env.METRICS_POLAR_TEST_TOKEN = "";
		state.test.secret_opens = false;
		expect(await health()).toContain("fail");
	});
	it("accepts a complete Polar statement without external requests and refuses conflicting providers", async () => {
		const { cli, calls, provider } = fake();
		const input = JSON.stringify({
			site_id: site.id,
			provider: "polar",
			mode: "test",
			since: "2025-01-03T00:00:00Z",
			until: "2025-01-04T00:00:00Z",
			complete: true,
			source: "statement",
			movements: [],
		});
		const args = ["reconcile", "shop", "--statement"];
		expect((await cli(args, input)).code).toBe(0);
		expect((await cli([...args, "--provider", "stripe"], input)).code).toBe(2);
		provider.wrongScope = true;
		expect((await cli(args, input)).code).not.toBe(0);
		expect(calls.every((c) => c.includes("metrics.example"))).toBe(true);
	});
	it("keeps an older order for a later refund, filters other products and includes renewals", async () => {
		const { cli, provider, statements } = fake();
		await cli(polar("connect"));
		const productId = randomUUID(),
			sub = randomUUID(),
			other = randomUUID();
		const renewal = {
			...order,
			id: randomUUID(),
			refunded_amount: 0,
			refunded_tax_amount: 0,
			status: "paid",
			billing_reason: "subscription_cycle",
			subscription_id: sub,
			subscription: { id: sub },
			created_at: "2025-01-04T03:04:05Z",
		};
		provider.orders = () =>
			list([
				order,
				renewal,
				{
					...order,
					id: other,
					product_id: productId,
					product: { ...order.product, id: productId },
				},
			]);
		provider.refunds = () =>
			list([
				{ ...refund, amount: 300, tax_amount: 60 },
				{ ...refund, id: randomUUID(), order_id: other },
			]);
		const result = await cli(
			reconcile.map((v) => (v === "2025-01-03" ? "2025-01-04" : v)),
		);
		expect(result.code).toBe(0);
		expect(statements[0]?.movements).toHaveLength(2);
		expect(statements[0]?.movements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "renewal",
					provider_object_id: renewal.id,
				}),
				expect.objectContaining({
					type: "refund",
					payment_object_id: order.id,
				}),
			]),
		);
	});
	it("ignores an unpaid draft without a product and pending refunds in the same organization", async () => {
		const { cli, provider } = fake();
		provider.orders = () =>
			list([
				{
					...order,
					paid: false,
					status: "draft",
					product: null,
					product_id: null,
					refunded_amount: 0,
					refunded_tax_amount: 0,
				},
			]);
		provider.refunds = () => list([{ ...refund, status: "pending" }]);
		expect((await cli(reconcile)).code).toBe(0);
	});
	it("checks page totals, duplicate rows and cumulative refund coverage", async () => {
		const { cli, provider, statements } = fake();
		await cli(polar("connect"));
		const full = Array.from({ length: 100 }, () => ({
			...order,
			id: randomUUID(),
			status: "paid",
			refunded_amount: 0,
			refunded_tax_amount: 0,
		}));
		const pagination = { max_page: 2, total_count: 101 };
		provider.orders = (page) => ({
			items: page === 1 ? full : [order],
			pagination,
		});
		expect((await cli(reconcile)).code).toBe(0);
		expect(statements[0]?.movements).toHaveLength(103);
		provider.orders = (page) => ({
			items: page === 1 ? full : [order],
			pagination: page === 1 ? pagination : { ...pagination, total_count: 102 },
		});
		expect((await cli(reconcile)).text).toContain("blind");
		provider.orders = () => list([order]);
		provider.refunds = () => list([refund]);
		expect((await cli(reconcile)).text).toContain("blind");
		expect(statements).toHaveLength(1);
	});

	it("rejects secrets passed in arguments before looking up a site", async () => {
		const { env, calls, cli } = fake();
		for (const secret of [
			env.METRICS_POLAR_TEST_TOKEN,
			env.METRICS_POLAR_TEST_WEBHOOK_SECRET,
			["polar", "oat", randomUUID()].join("_"),
		]) {
			expect((await cli(["polar", "show", secret])).code).toBe(2);
			expect(
				(await cli(["polar", "connect", "shop", `--unexpected=${secret}`]))
					.code,
			).toBe(2);
		}
		expect(calls).toHaveLength(0);
	});
	it("refuses credentials for the wrong mode and does not fall back", async () => {
		const { cli, calls, env } = fake();
		const live = reconcile.map((arg) => (arg === "test" ? "live" : arg));
		expect((await cli(live)).code).toBe(0);
		expect(
			calls.filter((c) => c.startsWith("GET https://api.polar.sh")),
		).toHaveLength(2);
		expect(calls.some((c) => c.includes("sandbox-api"))).toBe(false);
		env.METRICS_POLAR_LIVE_TOKEN = "";
		expect((await cli(live)).text).toContain("blind");
		expect(
			calls.filter((c) => c.startsWith("GET https://api.polar.sh")),
		).toHaveLength(2);
	});
	it("surfaces discrepancies and refuses mismatched comparisons", async () => {
		const { cli, provider } = fake();
		provider.reportStatus = "difference";
		expect((await cli(reconcile)).code).toBe(1);
		provider.reportStatus = "match";
		provider.wrongScope = true;
		expect((await cli(reconcile)).text).toContain("blind");
	});
});
