import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { addressWarnings, isLocalHost } from "./stripe/address.js";
import { StripeFailure, scrubStripeText, stripeApi } from "./stripe/api.js";
import { looksLikeStripeSecret, readStripeKey } from "./stripe/keys.js";
import { type FakeApi, startFakeApi } from "./testing/fake-api.js";
import { siteFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * The parts of `stripe connect` (#42) that need no Stripe. The whole command
 * runs against the app and the fake of Stripe's API in
 * `apps/server/src/stripe/connect.test.ts`. Every key-shaped value here is
 * made at run time.
 */

const part = () => randomBytes(12).toString("hex");
const restricted = (mode: "test" | "live") => ["rk", mode, part()].join("_");
const full = (mode: "test" | "live") => ["sk", mode, part()].join("_");
const signing = () => ["whsec", part()].join("_");

let api: FakeApi | undefined;
afterEach(async () => {
	await api?.close();
	api = undefined;
});

describe("an argument that holds a Stripe key or secret", () => {
	it("is refused before any request, for every command, and the value is never echoed", async () => {
		api = await startFakeApi({
			"GET /v1/sites": { status: 200, body: { sites: [siteFixture()] } },
		});
		const values = [
			restricted("test"),
			restricted("live"),
			full("live"),
			signing(),
		];
		for (const value of values) {
			for (const argv of [
				["stripe", "connect", "shop", "--mode", "test", "--key", value],
				["stripe", "connect", value],
				["sites", "list", "--query", value],
				["doctor", `--site=${value}`],
				["no-such-command", value],
			]) {
				const err: string[] = [];
				const code = await run(argv, {
					env: { METRICS_URL: api.url, METRICS_API_KEY: fakeApiKey() },
					out: () => {},
					err: (text) => err.push(text),
				});
				expect(code, argv.join(" ")).toBe(EXIT.usage);
				expect(err.join("\n")).toContain("never from an argument");
				expect(err.join("\n")).not.toContain(value);
			}
		}
		expect(api.requests).toEqual([]);
	});

	it("is told apart from words that only look alike", () => {
		for (const word of ["shop", "risk_test_plan", "desk_live_x", "task"]) {
			expect(looksLikeStripeSecret(word), word).toBe(false);
		}
		for (const word of [restricted("test"), `x=${full("test")}`, signing()]) {
			expect(looksLikeStripeSecret(word), word).toBe(true);
		}
	});
});

describe("the key of a mode", () => {
	it("is read from its own variable and its mode from its own prefix", () => {
		const test = restricted("test");
		const live = restricted("live");
		expect(readStripeKey({ METRICS_STRIPE_TEST_KEY: test }, "test")).toEqual({
			kind: "ok",
			variable: "METRICS_STRIPE_TEST_KEY",
			key: test,
			livemode: false,
		});
		expect(
			readStripeKey({ METRICS_STRIPE_LIVE_KEY: live }, "live"),
		).toMatchObject({ kind: "ok", livemode: true });
		expect(readStripeKey({}, "live")).toEqual({
			kind: "missing",
			variable: "METRICS_STRIPE_LIVE_KEY",
		});
	});

	it("refuses a live key in the test variable, a test key in the live one, a full-access key and anything else, and never quotes it", () => {
		const cases: [Record<string, string>, "test" | "live"][] = [
			[{ METRICS_STRIPE_TEST_KEY: restricted("live") }, "test"],
			[{ METRICS_STRIPE_LIVE_KEY: restricted("test") }, "live"],
			[{ METRICS_STRIPE_TEST_KEY: full("test") }, "test"],
			[{ METRICS_STRIPE_TEST_KEY: `${restricted("test")}\nx: y` }, "test"],
			[{ METRICS_STRIPE_TEST_KEY: ["pk", "test", part()].join("_") }, "test"],
		];
		for (const [env, mode] of cases) {
			const read = readStripeKey(env, mode);
			expect(read.kind, JSON.stringify(Object.keys(env))).toBe("refused");
			const reason = read.kind === "refused" ? read.reason : "";
			for (const value of Object.values(env)) {
				expect(reason).not.toContain(value.slice(8));
			}
		}
	});

	it("is needed before anything is sent, and a missing one says what the person does", async () => {
		api = await startFakeApi({});
		const err: string[] = [];
		const code = await run(["stripe", "connect", "shop", "--mode", "live"], {
			env: { METRICS_URL: api.url, METRICS_API_KEY: fakeApiKey() },
			out: () => {},
			err: (text) => err.push(text),
		});
		expect(code).toBe(EXIT.usage);
		expect(err.join("\n")).toContain("METRICS_STRIPE_LIVE_KEY is not set");
		expect(err.join("\n")).toContain("webhook_write");
		expect(api.requests).toEqual([]);
	});

	it("takes --mode test or live only, and --recreate only with --confirm", async () => {
		api = await startFakeApi({});
		for (const argv of [
			["stripe", "connect", "shop"],
			["stripe", "connect", "shop", "--mode", "both"],
			["stripe", "connect", "shop", "--mode", "test", "--recreate"],
		]) {
			const code = await run(argv, {
				env: {
					METRICS_URL: api.url,
					METRICS_API_KEY: fakeApiKey(),
					METRICS_STRIPE_TEST_KEY: restricted("test"),
				},
				out: () => {},
				err: () => {},
			});
			expect(code, argv.join(" ")).toBe(EXIT.usage);
		}
		expect(api.requests).toEqual([]);
	});
});

describe("the webhook's address", () => {
	it("is local for loopback, private and single-label hosts, and public otherwise", () => {
		for (const host of [
			"localhost",
			"127.0.0.1",
			"10.1.2.3",
			"192.168.1.5",
			"172.20.0.1",
			"100.64.0.1",
			"[::1]",
			"[fd00::1]",
			"server",
			"stats.local",
			"app.localhost",
		]) {
			expect(isLocalHost(host), host).toBe(true);
		}
		for (const host of ["stats.example.com", "203.0.113.9", "[2001:db8::1]"]) {
			expect(isLocalHost(host), host).toBe(false);
		}
	});

	it("is warned about when local, and in live mode when not HTTPS", () => {
		expect(
			addressWarnings(new URL("http://127.0.0.1:3210/v1/x"), false),
		).toHaveLength(1);
		expect(
			addressWarnings(new URL("http://stats.example.com/v1/x"), true),
		).toHaveLength(1);
		expect(
			addressWarnings(new URL("https://stats.example.com/v1/x"), true),
		).toEqual([]);
	});
});

describe("Stripe's own text", () => {
	it("removes the whole signing secret, including hyphens and underscores", () => {
		const suffix = part();
		const message = scrubStripeText(`invalid ${signing()}-_${suffix}`);
		expect(message.includes(suffix)).toBe(false);
		expect(message).toBe("invalid [a secret]");
	});

	it("redacts diagnostic values on endpoint replies as well as errors", async () => {
		const key = restricted("test");
		const secret = signing();
		const endpoint = {
			id: "we_endpoint",
			livemode: false,
			url: "https://example.test/endpoint",
			enabled_events: [],
			status: key,
			api_version: secret,
		};
		const api = stripeApi({
			key,
			livemode: false,
			version: "2026-11-18.endive",
			timeoutMs: 1000,
			fetch: async () => Response.json(endpoint),
		});
		const result = await api.retrieve(endpoint.id);
		expect(result?.status.includes(key.slice(-8))).toBe(false);
		expect(result?.apiVersion?.includes(secret.slice(-8))).toBe(false);
	});

	it("keeps Stripe error type, code and message free of keys and signing secrets", async () => {
		const key = restricted("test");
		const secret = signing();
		const api = stripeApi({
			key,
			livemode: false,
			version: "2026-11-18.endive",
			timeoutMs: 1000,
			fetch: async () =>
				Response.json(
					{
						error: {
							type: key,
							code: secret,
							message: `invalid ${key.slice(-8)}`,
						},
					},
					{ status: 403 },
				),
		});
		const failure: unknown = await api.list().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(StripeFailure);
		if (!(failure instanceof StripeFailure)) return;
		for (const text of [failure.message, failure.code ?? ""]) {
			for (const value of [key.slice(-8), secret.slice(-8)]) {
				expect(text.includes(value)).toBe(false);
			}
		}
		expect(failure.message).toContain("webhook_write");
	});

	it("is printed without anything shaped like a key or a secret", () => {
		const key = restricted("live");
		const secret = signing();
		const said = scrubStripeText(
			`Invalid API Key provided: ${key.slice(0, 12)}****${key.slice(-4)} and ${secret}`,
		);
		expect(said).not.toContain(key.slice(0, 12));
		expect(said).not.toContain(secret);
		expect(said).toContain("[a key]");
	});

	it("is printed without the key the process holds, or its tail, wherever they appear (review of #42)", () => {
		const key = restricted("test");
		const said = scrubStripeText(
			`no such key ${key}, ends with ${key.slice(-8)} or ${key.slice(-4)}`,
			key,
		);
		expect(said).not.toContain(key);
		expect(said).not.toContain(key.slice(-8));
		expect(said).not.toContain(key.slice(-4));
	});
});
