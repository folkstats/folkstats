import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "@folkstats/cli";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { DropSink } from "../drops.js";
import type { Site } from "../store/site-store.js";
import {
	captureLogger,
	fakeDropStore,
	fakeKeyStore,
	fakeRevenueStore,
	fakeSiteStore,
	fakeStripeLinkStore,
	fakeStripeSecretStore,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import {
	deliver,
	type FakeStripeApi,
	fakeCheckoutSession,
	fakeDispute,
	fakeEvent,
	fakeInvoicePayment,
	fakeRefund,
	serializeEvent,
	signatureHeader,
	startFakeStripeApi,
} from "../testing/fake-stripe.js";
import {
	STRIPE_HANDLERS,
	type StripeHandlers,
	stripeEventTypes,
} from "./handlers.js";
import { STRIPE_API_VERSION } from "./version.js";

/**
 * `folkstats stripe connect` and the `stripe` check of `doctor` (#42),
 * end to end without a database: the CLI as `run` runs it, against the app
 * on a loopback port and the fake of Stripe's API on another. Nothing here
 * touches the network. Every key and secret is made at run time, and every
 * output, log line and answer is scanned for the secrets the fake made.
 */

const PUBLIC_URL = "https://stats.example.com";

let home = "";
let stripe: FakeStripeApi;
const closers: (() => Promise<void>)[] = [];

beforeAll(async () => {
	home = mkdtempSync(join(tmpdir(), "mm-stripe-connect-"));
	stripe = await startFakeStripeApi();
});
afterAll(async () => {
	await stripe.close();
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** Every line any CLI run in this file printed, and every log line and answer body. */
const seen: string[] = [];

/** The log lines of every app this file starts. */
const logBuffers: string[][] = [];

interface Stores {
	sites: ReturnType<typeof fakeSiteStore>;
	secrets: ReturnType<typeof fakeStripeSecretStore>;
	drops: ReturnType<typeof fakeDropStore>;
	site: Site;
	encryptionKey: string;
}

interface Install extends Stores {
	port: number;
	url: string;
	key: string;
	/** Another app on the same stores, as after an upgrade, with other handlers. */
	restart: (handlers: StripeHandlers) => Promise<Install>;
}

async function install(
	options: {
		publicUrl?: string;
		handlers?: StripeHandlers;
		shared?: Stores;
		withRevenue?: boolean;
		readOnly?: boolean;
	} = {},
): Promise<Install> {
	const sites = options.shared?.sites ?? fakeSiteStore("extended");
	const secrets = options.shared?.secrets ?? fakeStripeSecretStore();
	const drops = options.shared?.drops ?? fakeDropStore();
	const keys = fakeKeyStore();
	const encryptionKey = options.shared?.encryptionKey ?? testEncryptionKey();
	const site =
		options.shared?.site ??
		(await sites.create({
			slug: "shop",
			name: "Shop",
			hostnames: ["shop.example.com"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: {},
		}));
	// Storing a secret needs manage and revenue together (review of #42).
	const key = (
		await testKey(keys, {
			scopes: options.readOnly ? ["read"] : ["read", "manage", "revenue"],
		})
	).key;
	const sink: DropSink = {
		note: (siteId, reason) => {
			void drops.addDrops([
				{
					siteId,
					day: new Date().toISOString().slice(0, 10),
					reason,
					count: 1,
				},
			]);
		},
	};
	const logs = captureLogger();
	logBuffers.push(logs.lines);
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				sites,
				keys,
				encryptionKey,
				stripeSecrets: secrets,
				stripeHandlers: options.handlers ?? STRIPE_HANDLERS,
				...(options.withRevenue
					? { revenue: fakeRevenueStore(), stripeLinks: fakeStripeLinkStore() }
					: {}),
				drops: sink,
				dropStore: drops,
				publicUrl: options.publicUrl ?? PUBLIC_URL,
				logger: logs.logger,
			}),
		),
		logs.logger,
	);
	closers.push(served.close);
	const stores: Stores = { sites, secrets, drops, site, encryptionKey };
	return {
		...stores,
		port: served.port,
		url: `http://127.0.0.1:${served.port}`,
		key,
		restart: (handlers) =>
			install({
				...(options.publicUrl === undefined
					? {}
					: { publicUrl: options.publicUrl }),
				handlers,
				shared: stores,
			}),
	};
}

/** Hosts the tests may reach. Any other request fails before it leaves. */
const LOOPBACK_ONLY = async (request: Request): Promise<Response> => {
	if (new URL(request.url).hostname !== "127.0.0.1") {
		throw new Error("This test reaches loopback only.");
	}
	return await fetch(request);
};

async function cli(
	at: Install,
	argv: string[],
	env: Record<string, string> = {},
	send: (request: Request) => Promise<Response> = LOOPBACK_ONLY,
): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: { HOME: home, METRICS_URL: at.url, METRICS_API_KEY: at.key, ...env },
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		fetch: send,
		stripeApiUrl: stripe.url,
		timeoutMs: 5_000,
		// The round trip of doctor's test event is not what these tests look at.
		roundTrip: { waitMs: 20, pollMs: 10 },
	});
	seen.push(argv.join(" "), ...out, ...err);
	return { code, out: out.join("\n"), err: err.join("\n") };
}

let accounts = 0;
/** A new Stripe account with a test key and a live key. */
function account() {
	accounts += 1;
	const id = `acct_${accounts}`;
	return {
		id,
		test: stripe.key({ account: id, livemode: false }),
		live: stripe.key({ account: id, livemode: true }),
	};
}

/** Posts a signed event of the endpoint's mode to the app, as Stripe would. */
async function sendSigned(at: Install, secret: string, livemode = false) {
	const body = serializeEvent(
		fakeEvent({
			type: "checkout.session.async_payment_failed",
			object: fakeCheckoutSession({ payment_status: "unpaid" }),
			livemode,
		}),
	);
	const header = signatureHeader(body, [secret], {
		at: new Date(),
		sandbox: !livemode,
	});
	return await deliver(
		`${at.url}/v1/integrations/stripe/${at.site.id}`,
		body,
		header,
	);
}

async function connection(at: Install) {
	const response = await fetch(`${at.url}/v1/sites/${at.site.id}/stripe`, {
		headers: { authorization: `Bearer ${at.key}` },
	});
	const text = await response.text();
	seen.push(text);
	return JSON.parse(text);
}

/** Every secret the fake ever handed out, for the scan at the end. */
function allSecrets(): string[] {
	const out: string[] = [];
	for (let n = 1; n <= accounts; n += 1) {
		for (const live of [false, true]) {
			for (const e of stripe.endpoints(`acct_${n}`, live)) out.push(e.secret);
		}
	}
	return out;
}
const everSecrets = new Set<string>();
const remember = () => {
	for (const s of allSecrets()) everSecrets.add(s);
};

describe("stripe connect", () => {
	it("leaves one endpoint after two runs, with a secret that verifies a signed payload", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		const first = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
		);
		expect(first.err).toContain("not shown");
		expect(first.code).toBe(0);
		expect(first.out).toMatch(/done\s+created/);
		remember();
		const second = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--json"],
			env,
		);
		expect(second.code).toBe(0);
		expect(JSON.parse(second.out).action).toBe("unchanged");

		const endpoints = stripe.endpoints(acct.id, false);
		expect(endpoints).toHaveLength(1);
		const [endpoint] = endpoints;
		expect(endpoint?.enabled_events).toEqual(stripeEventTypes(STRIPE_HANDLERS));
		expect(endpoint?.api_version).toBe(STRIPE_API_VERSION);
		expect(endpoint?.url).toBe(
			`${PUBLIC_URL}/v1/integrations/stripe/${at.site.id}`,
		);
		expect(endpoint?.metadata.molted_metrics_site).toBe(at.site.id);
		// Stripe was sent the pinned version on every request.
		expect(stripe.requests.every((r) => r.version === STRIPE_API_VERSION)).toBe(
			true,
		);

		const before = await connection(at);
		expect(before.modes.test).toMatchObject({
			secret_held: true,
			secret_opens: true,
			endpoint_id: endpoint?.id,
			events_current: true,
			last_verified_at: null,
		});
		expect(before.modes.live.secret_held).toBe(false);
		const shown = await cli(at, ["stripe", "show", "shop"]);
		expect(shown.code).toBe(0);
		expect(shown.out).toContain(endpoint?.id);
		expect(shown.out).toMatch(/secret held\s+yes/);
		expect(shown.out).toMatch(/last delivery matched\s+never/);

		const delivered = await sendSigned(at, endpoint?.secret ?? "");
		expect(delivered.status).toBe(200);
		expect(await delivered.json()).toEqual({ result: "counted" });
		const after = await connection(at);
		expect(after.modes.test.last_verified_at).not.toBeNull();
	});

	it.each([
		["refund.created", fakeRefund({ paymentIntent: "pi_waiting" }), "held"],
		["refund.updated", fakeRefund({ paymentIntent: "pi_waiting" }), "held"],
		[
			"refund.failed",
			fakeRefund({ paymentIntent: "pi_waiting" }, { status: "failed" }),
			"held",
		],
		[
			"invoice_payment.paid",
			fakeInvoicePayment({ paymentIntent: "pi_waiting", invoice: "in_link" }),
			"counted",
		],
		[
			"charge.dispute.funds_withdrawn",
			fakeDispute({ paymentIntent: "pi_waiting" }),
			"held",
		],
		[
			"charge.dispute.funds_reinstated",
			fakeDispute({ paymentIntent: "pi_waiting" }, { status: "won" }),
			"held",
		],
	] as const)(
		"subscribes to %s and notes the signed delivery as verified",
		async (type, object, result) => {
			const at = await install({ withRevenue: true });
			const acct = account();
			const connected = await cli(
				at,
				["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
				{ METRICS_STRIPE_TEST_KEY: acct.test },
			);
			expect(connected.code).toBe(0);
			remember();
			const [endpoint] = stripe.endpoints(acct.id, false);
			expect(endpoint?.enabled_events).toContain(type);
			const body = serializeEvent(fakeEvent({ type, object }));
			const signed = signatureHeader(body, [endpoint?.secret ?? ""], {
				at: new Date(),
				sandbox: true,
			});
			const delivered = await deliver(
				`${at.url}/v1/integrations/stripe/${at.site.id}`,
				body,
				signed,
			);
			expect(await delivered.json()).toEqual({ result });
			expect((await connection(at)).modes.test.last_verified_at).not.toBeNull();
		},
	);

	it("refuses a key on the command line before anything is sent, for this command and every other", async () => {
		const at = await install();
		const acct = account();
		const before = stripe.requests.length;
		for (const argv of [
			["stripe", "connect", "shop", "--mode", "test", "--key", acct.test],
			["stripe", "connect", acct.test, "--mode", "test"],
			["sites", "show", `--name=${acct.live}`],
		]) {
			const result = await cli(at, argv);
			expect(result.code, argv[0]).toBe(2);
			expect(result.err).toContain("never from an argument");
			expect(result.err).not.toContain(acct.test);
			expect(result.err).not.toContain(acct.live);
		}
		expect(stripe.requests.length).toBe(before);
		expect((await connection(at)).modes.test.secret_held).toBe(false);
	});

	it("refuses a missing key, a live key in the test variable and a full-access key, and sends nothing", async () => {
		const at = await install();
		const acct = account();
		const full = ["sk", "test", "x".repeat(24)].join("_");
		const before = stripe.requests.length;
		const cases: [Record<string, string>, string, RegExp][] = [
			[{}, "test", /METRICS_STRIPE_TEST_KEY is not set/],
			[{ METRICS_STRIPE_TEST_KEY: acct.live }, "test", /live mode key/],
			[{ METRICS_STRIPE_LIVE_KEY: acct.test }, "live", /test mode key/],
			[{ METRICS_STRIPE_TEST_KEY: full }, "test", /full access/],
		];
		for (const [env, mode, message] of cases) {
			const result = await cli(
				at,
				["stripe", "connect", "shop", "--mode", mode],
				env,
			);
			expect(result.code).toBe(2);
			expect(result.err).toMatch(message);
			for (const value of Object.values(env)) {
				expect(result.err).not.toContain(value);
			}
		}
		expect(stripe.requests.length).toBe(before);
	});

	it("offers to recreate an endpoint whose secret the server lost, and does nothing without --confirm", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [old] = stripe.endpoints(acct.id, false);
		remember();
		at.secrets.rows.splice(0);

		const refused = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("--confirm");
		expect(refused.err).toContain(old?.id);
		expect(stripe.endpoints(acct.id, false).map((e) => e.id)).toEqual([
			old?.id,
		]);
		expect(at.secrets.rows).toHaveLength(0);

		const done = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--confirm"],
			env,
		);
		expect(done.code).toBe(0);
		expect(done.out).toMatch(/done\s+recreated/);
		const now = stripe.endpoints(acct.id, false);
		expect(now).toHaveLength(1);
		expect(now[0]?.id).not.toBe(old?.id);
		remember();
		expect((await sendSigned(at, now[0]?.secret ?? "")).status).toBe(200);
		expect((await sendSigned(at, old?.secret ?? "")).status).toBe(400);
	});

	it("asks for --confirm before it replaces a secret whose endpoint is not on the key's account", async () => {
		const at = await install();
		const first = account();
		const other = account();
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					{
						METRICS_STRIPE_TEST_KEY: first.test,
					},
				)
			).code,
		).toBe(0);
		const [kept] = stripe.endpoints(first.id, false);
		remember();
		const sealed = at.secrets.rows[0]?.sealed;

		// A key of another account sees no endpoint of this site.
		const refused = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test"],
			{
				METRICS_STRIPE_TEST_KEY: other.test,
			},
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("another account");
		expect(stripe.endpoints(other.id, false)).toHaveLength(0);
		expect(at.secrets.rows[0]?.sealed).toBe(sealed);
		expect((await sendSigned(at, kept?.secret ?? "")).status).toBe(200);

		// The endpoint deleted at Stripe looks the same, and --confirm makes a new one.
		await fetch(`${stripe.url}/v1/webhook_endpoints/${kept?.id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${first.test}` },
		});
		const done = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			{ METRICS_STRIPE_TEST_KEY: first.test },
		);
		expect(done.code).toBe(0);
		const [made] = stripe.endpoints(first.id, false);
		remember();
		expect(made?.id).not.toBe(kept?.id);
		expect((await sendSigned(at, made?.secret ?? "")).status).toBe(200);
	});

	it("updates an endpoint made before the event set grew, keeps its secret, and doctor fails it until then", async () => {
		const before = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					before,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [made] = stripe.endpoints(acct.id, false);
		remember();
		expect((await sendSigned(before, made?.secret ?? "")).status).toBe(200);

		// The next release maps one more type.
		const grown: StripeHandlers = {
			...STRIPE_HANDLERS,
			"fixture.future_event": () => ({
				kind: "counted",
				reason: "stripe_unmappable",
			}),
		};
		const after = await before.restart(grown);
		const stale = await cli(after, ["doctor", "--site", "shop", "--json"], env);
		const line = JSON.parse(stale.out).find(
			(r: { id: string }) => r.id === "stripe",
		);
		expect(line.status).toBe("fail");
		expect(line.fix).toContain("folkstats stripe connect shop --mode test");

		const updated = await cli(
			after,
			["stripe", "connect", "shop", "--mode", "test", "--json"],
			env,
		);
		expect(updated.code).toBe(0);
		expect(JSON.parse(updated.out).action).toBe("updated");
		const [now] = stripe.endpoints(acct.id, false);
		expect(now?.id).toBe(made?.id);
		expect(now?.secret).toBe(made?.secret);
		expect(now?.enabled_events).toEqual(stripeEventTypes(grown));
		expect(now?.enabled_events).toContain("fixture.future_event");
		expect((await connection(after)).modes.test.events_current).toBe(true);
		// The secret the server held all along still verifies.
		expect((await sendSigned(after, made?.secret ?? "")).status).toBe(200);
	});

	it("warns about a local webhook address, and reports Stripe's refusal without a key in it", async () => {
		const local = await install({ publicUrl: "http://127.0.0.1:3210" });
		const acct = account();
		const result = await cli(
			local,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			{
				METRICS_STRIPE_TEST_KEY: acct.test,
			},
		);
		expect(result.err).toContain("is a local address");
		expect(result.err).toContain("publicly accessible");
		expect(result.code).toBe(1);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(0);
		expect((await connection(local)).modes.test.secret_held).toBe(false);

		const plain = await install({ publicUrl: "http://stats.example.com" });
		const live = await cli(
			plain,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"live",
				"--confirm",
				"--confirm-address",
			],
			{
				METRICS_STRIPE_LIVE_KEY: acct.live,
			},
		);
		expect(live.err).toContain("not HTTPS");
		expect(live.code).toBe(1);
	});

	it("refuses a second site on one account until that site requires the tag, and says nothing of the other", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const blog = await at.sites.create({
			slug: "blog",
			name: "Blog",
			hostnames: ["blog.example.com"],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: {},
		});
		const refused = await cli(
			at,
			[
				"stripe",
				"connect",
				"blog",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("require_site_tag");
		expect(refused.err).not.toContain(at.site.id);
		expect(refused.err).not.toContain("shop");
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);

		await at.sites.update(blog.id, {
			settings: {
				stripe: {
					account_id_from: "none",
					account_id_key: null,
					require_site_tag: true,
					products: [],
				},
			},
		});
		const done = await cli(
			at,
			[
				"stripe",
				"connect",
				"blog",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
		);
		expect(done.code).toBe(0);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(2);
		remember();

		// The first site still takes the next event types without a new secret.
		const grown = await at.restart({
			...STRIPE_HANDLERS,
			"fixture.future_event": () => ({
				kind: "counted",
				reason: "stripe_unmappable",
			}),
		});
		const again = await cli(
			grown,
			["stripe", "connect", "shop", "--mode", "test", "--json"],
			env,
		);
		expect(again.code, again.err).toBe(0);
		expect(JSON.parse(again.out).action).toBe("updated");
	});

	it.each(["read only", "archived"])(
		"refuses access (%s) before touching Stripe",
		async (why) => {
			const at = await install({ readOnly: why === "read only" });
			if (why === "archived")
				await at.sites.update(at.site.id, { archived: true });
			const acct = account();
			const before = stripe.requests.length;
			const r = await cli(
				at,
				["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
				{ METRICS_STRIPE_TEST_KEY: acct.test },
			);
			remember();
			expect(r.code).toBe(1);
			expect(stripe.requests.length).toBe(before);
		},
	);

	it("rejects a changed address in Stripe's creation response without printing it", async () => {
		const at = await install();
		const acct = account();
		const r = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm-address",
				"--json",
			],
			{ METRICS_STRIPE_TEST_KEY: acct.test },
			async (req) => {
				const res = await LOOPBACK_ONLY(req);
				if (req.method === "POST" && req.url.endsWith("/webhook_endpoints"))
					return Response.json({
						...((await res.json()) as Record<string, unknown>),
						url: "https://other.example.com/private-path?old=private-query",
					});
				return res;
			},
		);
		remember();
		expect(r.code).toBe(1);
		expect(r.err + r.out).not.toMatch(/private-path|private-query/);
		expect((await connection(at)).modes.test.secret_held).toBe(false);
	});
	it.each(["metadata", "url"])(
		"protects the existing endpoint's %s on a mismatch",
		async (field) => {
			const at = await install();
			const acct = account();
			const env = { METRICS_STRIPE_TEST_KEY: acct.test };
			const args = [
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm-address",
			];
			expect((await cli(at, args, env)).code).toBe(0);
			const [made] = stripe.endpoints(acct.id, false);
			remember();
			await fetch(`${stripe.url}/v1/webhook_endpoints/${made?.id}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${acct.test}`,
					"content-type": "application/x-www-form-urlencoded",
				},
				body:
					field === "url"
						? "url=https://old.example.com/private-path?old=private-query"
						: "metadata[molted_metrics_site]=another-site",
			});
			const r = await cli(
				at,
				field === "url" ? args : [...args, "--recreate", "--confirm"],
				env,
			);
			remember();
			expect(r.code).toBe(1);
			expect(r.err).not.toMatch(/private-path|private-query/);
			expect(stripe.endpoints(acct.id, false).map((e) => e.id)).toEqual([
				made?.id,
			]);
		},
	);

	it("keeps the endpoint after a server error, and a confirmed retry replaces it", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		const realPut = at.secrets.put;
		at.secrets.put = async () => {
			throw new Error("write failed");
		};
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
		);
		at.secrets.put = realPut;
		expect(result.code).toBe(1);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		remember();
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		remember();
	});

	it("stops when the held secret does not open with the server's key, and doctor fails it", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		remember();
		const { sites, secrets, drops, site } = at;
		const moved = await install({
			shared: {
				sites,
				secrets,
				drops,
				site,
				encryptionKey: testEncryptionKey(),
			},
		});
		const result = await cli(
			moved,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(result.code).toBe(1);
		expect(result.err).toContain("does not open");
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		const checked = await cli(
			moved,
			["doctor", "--site", "shop", "--json"],
			env,
		);
		const line = JSON.parse(checked.out).find(
			(r: { id: string }) => r.id === "stripe",
		);
		expect(line.status).toBe("fail");
		expect(line.message).toContain("METRICS_ENCRYPTION_KEY");
	});

	it("keeps the working endpoint when a recreate fails at Stripe", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [kept] = stripe.endpoints(acct.id, false);
		remember();
		const { sites, secrets, drops, site, encryptionKey } = at;
		const local = await install({
			publicUrl: "http://127.0.0.1:3210",
			shared: { sites, secrets, drops, site, encryptionKey },
		});
		const failed = await cli(
			local,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--recreate",
				"--confirm",
				"--confirm-address",
			],
			env,
		);
		expect(failed.code).toBe(1);
		expect(stripe.endpoints(acct.id, false).map((e) => e.id)).toEqual([
			kept?.id,
		]);
		expect((await sendSigned(at, kept?.secret ?? "")).status).toBe(200);
	});

	it("asks for --confirm before it points the endpoint at another address, and keeps the secret when it does", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [made] = stripe.endpoints(acct.id, false);
		remember();
		const { sites, secrets, drops, site, encryptionKey } = at;
		const moved = await install({
			publicUrl: "https://new.example.com",
			shared: { sites, secrets, drops, site, encryptionKey },
		});
		const refused = await cli(
			moved,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("--confirm-address");
		expect(stripe.endpoints(acct.id, false)[0]?.url).toBe(made?.url);
		// Another origin than METRICS_URL, so --confirm alone does not move it.
		const confirmOnly = await cli(
			moved,
			["stripe", "connect", "shop", "--mode", "test", "--confirm"],
			env,
		);
		expect(confirmOnly.code).toBe(1);
		expect(stripe.endpoints(acct.id, false)[0]?.url).toBe(made?.url);
		// The reviewer's probe: --confirm-address alone does not move it either,
		// because a move needs --confirm too.
		const addressOnly = await cli(
			moved,
			["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
			env,
		);
		expect(addressOnly.code).toBe(1);
		expect(addressOnly.err).not.toContain(made?.url);
		expect(addressOnly.err).toContain(
			`https://new.example.com/v1/integrations/stripe/${site.id}`,
		);
		expect(stripe.endpoints(acct.id, false)[0]?.url).toBe(made?.url);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		const done = await cli(
			moved,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
				"--json",
			],
			env,
		);
		expect(done.code).toBe(0);
		expect(JSON.parse(done.out).action).toBe("updated");
		const [now] = stripe.endpoints(acct.id, false);
		expect(now?.id).toBe(made?.id);
		expect(now?.secret).toBe(made?.secret);
		expect(now?.url).toBe(
			`https://new.example.com/v1/integrations/stripe/${site.id}`,
		);
	});

	it("finds the endpoint whose secret is held when its metadata was removed, and names the site on it again", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [made] = stripe.endpoints(acct.id, false);
		remember();
		await fetch(`${stripe.url}/v1/webhook_endpoints/${made?.id}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${acct.test}`,
				"content-type": "application/x-www-form-urlencoded",
			},
			body: "metadata[molted_metrics_site]=",
		});
		expect(stripe.endpoints(acct.id, false)[0]?.metadata).toEqual({});
		const again = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--json"],
			env,
		);
		expect(again.code, again.err).toBe(0);
		expect(JSON.parse(again.out).action).toBe("updated");
		const now = stripe.endpoints(acct.id, false);
		expect(now.map((e) => e.id)).toEqual([made?.id]);
		expect(now[0]?.metadata.molted_metrics_site).toBe(at.site.id);
	});

	it("says which permission a key lacks", async () => {
		const at = await install();
		const readOnly = stripe.key({
			account: "acct_read",
			livemode: false,
			permissions: ["webhook_read"],
		});
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			{
				METRICS_STRIPE_TEST_KEY: readOnly,
			},
		);
		expect(result.code).toBe(1);
		expect(result.err).toContain("webhook_write");
		expect(result.err).not.toContain(readOnly);
	});
});

describe("where the endpoint points (review of #42)", () => {
	it("says the address before it creates anything, and needs --confirm-address, never --confirm alone, when it is not the origin of METRICS_URL", async () => {
		// The reviewer's probe: the server's public URL is another host than the
		// one the CLI reaches it at.
		const at = await install({ publicUrl: "https://elsewhere.example.net" });
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		const before = stripe.requests.length;
		const refused = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain(
			`https://elsewhere.example.net/v1/integrations/stripe/${at.site.id}`,
		);
		expect(refused.err).toContain("--confirm-address");
		expect(stripe.endpoints(acct.id, false)).toHaveLength(0);
		const confirmOnly = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--confirm"],
			env,
		);
		expect(confirmOnly.code).toBe(1);
		expect(confirmOnly.err).toContain("--confirm-address");
		expect(stripe.endpoints(acct.id, false)).toHaveLength(0);
		expect(stripe.requests.slice(before).every((r) => r.method === "GET")).toBe(
			true,
		);
		expect((await connection(at)).modes.test.secret_held).toBe(false);

		const done = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
			env,
		);
		expect(done.code).toBe(0);
		const said = done.err.indexOf("will deliver to");
		expect(said).toBeGreaterThanOrEqual(0);
		remember();
		// A repeat run that changes nothing needs no flag, and says it again.
		const again = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(again.code).toBe(0);
		expect(again.err).toContain("will deliver to");
	});

	it("does not let --recreate --confirm move the endpoint to another origin without --confirm-address", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
					env,
				)
			).code,
		).toBe(0);
		const [kept] = stripe.endpoints(acct.id, false);
		remember();
		const { sites, secrets, drops, site, encryptionKey } = at;
		const moved = await install({
			publicUrl: "https://elsewhere.example.net",
			shared: { sites, secrets, drops, site, encryptionKey },
		});
		const refused = await cli(
			moved,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--recreate",
				"--confirm",
			],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("--confirm-address");
		expect(refused.err).toContain("https://elsewhere.example.net");
		expect(stripe.endpoints(acct.id, false).map((e) => e.id)).toEqual([
			kept?.id,
		]);
		// A recreate at the address the endpoint already has needs no second flag.
		const same = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--recreate",
				"--confirm",
			],
			env,
		);
		expect(same.code, same.err).toBe(0);
		remember();
	});

	it("keeps the endpoint whose secret the server holds when a lost recreate left two, with --confirm", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
					env,
				)
			).code,
		).toBe(0);
		remember();
		// Both answers of the store lost: the server holds one of two endpoints.
		let put = false;
		const lost = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--recreate",
				"--confirm",
			],
			env,
			async (request) => {
				if (request.method === "PUT" && request.url.includes("/stripe/")) {
					await fetch(request);
					put = true;
					throw new Error("The connection dropped.");
				}
				if (put && request.url.endsWith("/stripe")) {
					throw new Error("The connection dropped.");
				}
				return await LOOPBACK_ONLY(request);
			},
		);
		expect(lost.code).not.toBe(0);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(2);
		remember();
		const held = (await connection(at)).modes.test.endpoint_id;
		const refused = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test"],
			env,
		);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain(held);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(2);
		const kept = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--confirm"],
			env,
		);
		expect(kept.code, kept.err).toBe(0);
		const now = stripe.endpoints(acct.id, false);
		expect(now.map((e) => e.id)).toEqual([held]);
		expect((await sendSigned(at, now[0]?.secret ?? "")).status).toBe(200);
	});

	it("says in one sentence that Stripe's secret had a shape the server refused, deletes the endpoint, and never prints the value", async () => {
		const at = await install();
		const acct = account();
		const odd = `${["whsec", ""].join("_")}${"a!".repeat(20)}`;
		stripe.nextSecret(odd);
		const result = await cli(
			at,
			["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
			{ METRICS_STRIPE_TEST_KEY: acct.test },
		);
		expect(result.code).toBe(1);
		expect(result.err).toContain("fault to report");
		expect(result.err).not.toContain(odd);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(0);
	});

	it("refuses to send a signing secret to a server reached over plain HTTP that is not loopback, before anything is sent", async () => {
		const at = await install();
		const acct = account();
		const before = stripe.requests.length;
		const sent: string[] = [];
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			{
				METRICS_STRIPE_TEST_KEY: acct.test,
				METRICS_URL: "http://stats.example.com",
			},
			async (request) => {
				sent.push(request.url);
				throw new Error("This test reaches nothing.");
			},
		);
		expect(result.code).toBe(1);
		expect(result.err).toContain("HTTPS");
		expect(sent).toEqual([]);
		expect(stripe.requests.length).toBe(before);
	});
});

describe("a lost answer to the store (review of #42)", () => {
	/** A fetch whose PUT reaches the server and whose answer is lost on the way back. */
	const losing =
		(also: (request: Request) => boolean = () => false) =>
		async (request: Request): Promise<Response> => {
			if (request.method === "PUT" && request.url.includes("/stripe/")) {
				await fetch(request);
				throw new Error("The connection dropped.");
			}
			if (also(request)) throw new Error("The connection dropped.");
			return await LOOPBACK_ONLY(request);
		};

	it("on a first connect, finds the secret stored and keeps the endpoint", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
			losing(),
		);
		expect(result.code, result.err).toBe(0);
		const [made] = stripe.endpoints(acct.id, false);
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		remember();
		expect((await connection(at)).modes.test.endpoint_id).toBe(made?.id);
		expect((await sendSigned(at, made?.secret ?? "")).status).toBe(200);
	});

	it("on a recreate of a working endpoint, finds the new secret stored, leaves one endpoint, and says failed deliveries are not retried", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [old] = stripe.endpoints(acct.id, false);
		remember();
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--recreate",
				"--confirm",
			],
			env,
			losing(),
		);
		expect(result.code, result.err).toBe(0);
		expect(result.err).toContain("not retried");
		const now = stripe.endpoints(acct.id, false);
		remember();
		expect(now).toHaveLength(1);
		expect(now[0]?.id).not.toBe(old?.id);
		expect((await connection(at)).modes.test.endpoint_id).toBe(now[0]?.id);
		expect((await sendSigned(at, now[0]?.secret ?? "")).status).toBe(200);
	});

	it("keeps both endpoints when a timed out PUT commits after a read of the old id", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		const args = [
			"stripe",
			"connect",
			"shop",
			"--mode",
			"test",
			"--confirm-address",
		];
		expect((await cli(at, args, env)).code).toBe(0);
		const [old] = stripe.endpoints(acct.id, false);
		remember();
		let late!: Request;
		const r = await cli(
			at,
			[...args, "--recreate", "--confirm"],
			env,
			async (request) => {
				if (request.method === "PUT") {
					late = request.clone();
					throw new Error("timeout");
				}
				return LOOPBACK_ONLY(request);
			},
		);
		remember();
		expect((await connection(at)).modes.test.endpoint_id).toBe(old?.id);
		expect((await LOOPBACK_ONLY(late)).status).toBe(200);
		expect(r.code).toBe(1);
		expect(r.err).toContain("nothing was deleted");
		const endpoints = stripe.endpoints(acct.id, false);
		expect(endpoints).toHaveLength(2);
		const current = (await connection(at)).modes.test.endpoint_id;
		expect(current).not.toBe(old?.id);
		expect(
			(
				await sendSigned(
					at,
					endpoints.find((e) => e.id === current)?.secret ?? "",
				)
			).status,
		).toBe(200);
	});

	it("deletes nothing when the store's answer and the read after it are both lost, and says what to run", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		let stored = false;
		const result = await cli(
			at,
			[
				"stripe",
				"connect",
				"shop",
				"--mode",
				"test",
				"--confirm",
				"--confirm-address",
			],
			env,
			losing((request) => {
				if (request.method === "PUT") stored = true;
				return (
					stored === false &&
					request.method === "GET" &&
					request.url.endsWith("/stripe") &&
					stripe.endpoints(acct.id, false).length > 0
				);
			}),
		);
		expect(result.code).not.toBe(0);
		expect(result.err).toContain("stripe connect");
		expect(stripe.endpoints(acct.id, false)).toHaveLength(1);
		remember();
	});
});

describe("the stripe check of doctor", () => {
	const statusOf = async (
		at: Install,
		env: Record<string, string>,
		send = LOOPBACK_ONLY,
	) => {
		const result = await cli(
			at,
			["doctor", "--site", "shop", "--json"],
			env,
			send,
		);
		return {
			code: result.code,
			lines: JSON.parse(result.out).filter(
				(r: { id: string }) => r.id === "stripe",
			) as { status: string; message: string; fix: string | null }[],
		};
	};

	it.each(["no URL", "no drops", "disabled without drops", "archived"])(
		"reports a connected site with %s",
		async (why) => {
			const at = await install();
			const acct = account();
			const env = { METRICS_STRIPE_TEST_KEY: acct.test };
			expect(
				(
					await cli(
						at,
						[
							"stripe",
							"connect",
							"shop",
							"--mode",
							"test",
							"--confirm-address",
						],
						env,
					)
				).code,
			).toBe(0);
			const [endpoint] = stripe.endpoints(acct.id, false);
			remember();
			expect((await sendSigned(at, endpoint?.secret ?? "")).status).toBe(200);
			if (why.startsWith("disabled"))
				stripe.setStatus(endpoint?.id ?? "", "disabled");
			if (why === "archived")
				await at.sites.update(at.site.id, { archived: true });
			const { lines } = await statusOf(at, env, async (request) => {
				const path = new URL(request.url).pathname;
				if (why.endsWith("drops") && path.endsWith("/drops"))
					throw new Error("unavailable");
				const res = await LOOPBACK_ONLY(request);
				if (why === "no URL" && path.endsWith("/stripe"))
					return Response.json({
						...((await res.json()) as Record<string, unknown>),
						webhook_url: null,
					});
				return res;
			});
			expect(lines.map((l) => l.status)).toEqual([
				why === "no drops" ? "blind" : "fail",
			]);
			expect(lines[0]?.message).toContain(
				why === "no URL"
					? "METRICS_PUBLIC_URL"
					: why === "archived"
						? "archived"
						: why === "no drops"
							? "signature"
							: "disabled",
			);
		},
	);
	it("skips an install where no site is connected", async () => {
		const at = await install();
		const { lines } = await statusOf(at, {});
		expect(lines.map((l) => l.status)).toEqual(["skip"]);
	});

	it("cannot see with no delivery yet, passes after one, and fails when Stripe disables the endpoint", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();

		const none = await statusOf(at, env);
		expect(none.lines.map((l) => l.status)).toEqual(["blind"]);
		expect(none.lines[0]?.message).toMatch(/^Could not see\./);
		expect(none.lines[0]?.message).toContain("No delivery has been verified");

		expect((await sendSigned(at, endpoint?.secret ?? "")).status).toBe(200);
		const healthy = await statusOf(at, env);
		expect(healthy.lines.map((l) => l.status)).toEqual(["pass"]);
		expect(healthy.lines[0]?.message).toContain(endpoint?.id);

		// Without the key the endpoint at Stripe is not read, and it says so.
		const unseen = await statusOf(at, {});
		expect(unseen.lines.map((l) => l.status)).toEqual(["blind"]);
		expect(unseen.lines[0]?.message).toContain("METRICS_STRIPE_TEST_KEY");

		stripe.setStatus(endpoint?.id ?? "", "disabled");
		const off = await statusOf(at, env);
		expect(off.lines.map((l) => l.status)).toEqual(["fail"]);
		expect(off.lines[0]?.message).toContain("disabled");
		stripe.setStatus(endpoint?.id ?? "", "enabled");
	});

	it("warns, never fails, when signatures fail and no delivery was ever verified", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		remember();
		// A delivery signed with a secret the server does not hold.
		const wrong = ["whsec", "x".repeat(40)].join("_");
		expect((await sendSigned(at, wrong)).status).toBe(400);
		const { lines } = await statusOf(at, env);
		expect(lines.map((l) => l.status)).toEqual(["warn"]);
		expect(lines[0]?.message).toContain("someone else");
	});

	it("warns when a signature failed after the last delivery that was verified, on the same day", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();
		expect((await sendSigned(at, endpoint?.secret ?? "")).status).toBe(200);
		expect((await statusOf(at, env)).lines.map((l) => l.status)).toEqual([
			"pass",
		]);
		// As after the secret was rolled in Stripe's dashboard.
		const rolled = ["whsec", "y".repeat(40)].join("_");
		for (let n = 0; n < 5; n += 1) {
			expect((await sendSigned(at, rolled)).status).toBe(400);
		}
		const state = await connection(at);
		expect(state.modes.test.last_failed_at).not.toBeNull();
		const { lines } = await statusOf(at, env);
		expect(lines.map((l) => l.status)).toEqual(["warn"]);
		expect(lines[0]?.message).toContain("after the last delivery");
		expect(lines[0]?.message).toContain("rolled");
		expect(lines[0]?.message).toContain("someone else");
		expect(lines[0]?.fix).toContain("test");
	});

	it("warns after one stranger's post with a zero signature, the reviewer's probe, and passes again after the next good delivery", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					["stripe", "connect", "shop", "--mode", "test", "--confirm-address"],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();
		expect((await sendSigned(at, endpoint?.secret ?? "")).status).toBe(200);
		const t = Math.floor(Date.now() / 1000);
		const posted = await deliver(
			`${at.url}/v1/integrations/stripe/${at.site.id}`,
			"{}",
			`t=${t},v1=${"0".repeat(64)}`,
		);
		expect(posted.status).toBe(400);
		const warned = await statusOf(at, env);
		expect(warned.lines.map((l) => l.status)).toEqual(["warn"]);
		// The next good delivery a minute later clears it.
		const row = at.secrets.rows.find((r) => !r.livemode);
		if (row?.lastVerifiedAt) {
			row.lastVerifiedAt = new Date(row.lastVerifiedAt.getTime() - 120_000);
		}
		if (row?.lastFailedAt) {
			row.lastFailedAt = new Date(row.lastFailedAt.getTime() - 60_000);
		}
		expect((await sendSigned(at, endpoint?.secret ?? "")).status).toBe(200);
		expect((await statusOf(at, env)).lines.map((l) => l.status)).toEqual([
			"pass",
		]);
	});

	it("does not count a delivery answered 500 as one that works", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();
		// This app has no revenue store, so a paid checkout cannot be written.
		const body = serializeEvent(
			fakeEvent({
				type: "checkout.session.completed",
				object: fakeCheckoutSession(),
			}),
		);
		const failed = await deliver(
			`${at.url}/v1/integrations/stripe/${at.site.id}`,
			body,
			signatureHeader(body, [endpoint?.secret ?? ""], {
				at: new Date(),
				sandbox: true,
			}),
		);
		expect(failed.status).toBe(500);
		expect((await connection(at)).modes.test.last_verified_at).toBeNull();
		expect((await statusOf(at, env)).lines.map((l) => l.status)).not.toContain(
			"pass",
		);
	});

	it("fails an endpoint of another major release, whose deliveries match the secret and are refused", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();
		stripe.setApiVersion(endpoint?.id ?? "", "2026-08-26.dahlia");
		// A delivery of that release matches the secret and is refused, and is
		// not taken for one that works.
		const body = serializeEvent(
			fakeEvent({
				type: "checkout.session.async_payment_failed",
				object: fakeCheckoutSession({ payment_status: "unpaid" }),
				apiVersion: "2026-08-26.dahlia",
			}),
		);
		const refused = await deliver(
			`${at.url}/v1/integrations/stripe/${at.site.id}`,
			body,
			signatureHeader(body, [endpoint?.secret ?? ""], {
				at: new Date(),
				sandbox: true,
			}),
		);
		expect(refused.status).toBe(400);
		expect((await connection(at)).modes.test.last_verified_at).toBeNull();
		const { lines } = await statusOf(at, env);
		expect(lines.map((l) => l.status)).toEqual(["fail"]);
		expect(lines[0]?.message).toContain("2026-08-26.dahlia");
		expect(lines[0]?.fix).toContain("--recreate --confirm");
	});

	it("fails when the endpoint is gone from the key's account", async () => {
		const at = await install();
		const acct = account();
		const env = { METRICS_STRIPE_TEST_KEY: acct.test };
		expect(
			(
				await cli(
					at,
					[
						"stripe",
						"connect",
						"shop",
						"--mode",
						"test",
						"--confirm",
						"--confirm-address",
					],
					env,
				)
			).code,
		).toBe(0);
		const [endpoint] = stripe.endpoints(acct.id, false);
		remember();
		await fetch(`${stripe.url}/v1/webhook_endpoints/${endpoint?.id}`, {
			method: "DELETE",
			headers: { authorization: `Bearer ${acct.test}` },
		});
		const { lines } = await statusOf(at, env);
		expect(lines.map((l) => l.status)).toEqual(["fail"]);
		expect(lines[0]?.message).toContain("not on the Stripe account");
	});
});

describe("the signing secrets", () => {
	it("never appear in any output, log line, answer or argument of this file", () => {
		remember();
		expect(everSecrets.size).toBeGreaterThan(5);
		const text = [...seen, ...logBuffers.flat()].join("\n");
		expect(logBuffers.flat().some((line) => line.includes("/stripe"))).toBe(
			true,
		);
		for (const secret of everSecrets) {
			expect(text.includes(secret)).toBe(false);
		}
	});
});
