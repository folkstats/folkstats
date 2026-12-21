import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revenueEventSchema } from "@folkstats/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REGISTRY } from "./registry.js";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `revenue send` (#14) against a fake of the API on a loopback port. It
 * posts one revenue event to `POST /v1/revenue`, in the shape the route's
 * schema takes, and prints the outcome.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE_KEY = `mm_${"b2".repeat(16)}`;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-revenue-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function serve(routes: Routes): Promise<FakeApi> {
	api = await startFakeApi(routes);
	return api;
}

async function cli(argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: {
			HOME: home,
			METRICS_API_KEY: key,
			...(api === undefined ? {} : { METRICS_URL: api.url }),
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const STORED = { status: 200, body: { outcome: "stored" } };
/** Checkout ids in the server's shape, made at run time. */
const VISITOR = randomBytes(16).toString("hex");
const CHECKOUT = randomUUID();

const PAYMENT = [
	"revenue",
	"send",
	"--site",
	SITE_KEY,
	"--provider",
	"stripe",
	"--object",
	"in_42",
	"--type",
	"payment",
	"--time",
	"2026-12-01T10:00:00Z",
	"--amount",
	"4900",
	"--currency",
	"USD",
	"--live",
];

describe("revenue send", () => {
	it("is in the registry, calling POST /v1/revenue and nothing else", () => {
		const spec = REGISTRY.find((entry) => entry.name === "revenue send");
		expect(spec?.operations).toEqual(["POST /v1/revenue"]);
		expect(spec?.destructive).toBe(false);
	});

	it("posts one event from its flags, with the key as a bearer token, in the shape the route takes", async () => {
		const fake = await serve({ "POST /v1/revenue": STORED });
		const result = await cli(PAYMENT);
		expect(result.code, result.err).toBe(EXIT.ok);
		const request = fake.requests[0];
		expect(request?.headers.authorization).toBe(`Bearer ${key}`);
		const sent = JSON.parse(request?.body ?? "");
		expect(sent).toEqual({
			site: SITE_KEY,
			provider: "stripe",
			provider_object_id: "in_42",
			type: "payment",
			occurred_at: "2026-12-01T10:00:00Z",
			amount_minor: 4900,
			currency: "USD",
			livemode: true,
		});
		expect(revenueEventSchema.safeParse(sent).success).toBe(true);
		expect(result.out).toContain("stored");
	});

	it.each(["refund", "refund_reversed"])(
		"sends every field the route takes and a %s payment",
		async (type) => {
			const fake = await serve({
				"POST /v1/revenue": {
					status: 200,
					body: { outcome: "stored", payment_known: false },
				},
			});
			const result = await cli([
				"revenue",
				"send",
				"--site",
				SITE_KEY,
				"--provider",
				"own_billing",
				"--object",
				"re_7",
				"--type",
				type,
				"--payment",
				"in_42",
				"--time",
				"2026-12-02T10:00:00+01:00",
				"--amount",
				"100",
				"--amount-with-tax",
				"119",
				"--currency",
				"EUR",
				"--settled-amount",
				"92",
				"--settled-currency",
				"USD",
				"--test",
				"--customer",
				"cus_1",
				"--subscription",
				"sub_1",
				"--product",
				"price_1",
				"--user",
				"acct_1",
				"--visitor",
				VISITOR,
				"--checkout",
				CHECKOUT,
			]);
			expect(result.code, result.err).toBe(EXIT.ok);
			const sent = JSON.parse(fake.requests[0]?.body ?? "");
			expect(Object.keys(sent).sort()).toEqual(
				Object.keys(revenueEventSchema.shape).sort(),
			);
			expect(revenueEventSchema.safeParse(sent).success).toBe(true);
			expect(sent).toMatchObject({
				livemode: false,
				type,
				payment_object_id: "in_42",
				amount_minor: 100,
				amount_with_tax_minor: 119,
				settled_amount_minor: 92,
			});
			expect(result.out).toContain("payment_known");
			expect(result.out).toContain("false");
		},
	);

	it("prints the answer as JSON with --json", async () => {
		await serve({ "POST /v1/revenue": STORED });
		const result = await cli([...PAYMENT, "--json"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual({ outcome: "stored" });
	});

	it("refuses an amount that is not a whole number up to the largest JSON carries exactly, and sends nothing", async () => {
		const fake = await serve({ "POST /v1/revenue": STORED });
		const bad = [
			"49.5",
			"0.99999999999999999",
			"-1",
			"1e3",
			"9007199254740992",
			" 49",
		];
		for (const value of bad) {
			const args = [...PAYMENT];
			args[args.indexOf("4900")] = value;
			expect((await cli(args)).code, value).toBe(EXIT.usage);
			const settled = await cli([
				...PAYMENT,
				"--settled-amount",
				value,
				"--settled-currency",
				"EUR",
			]);
			expect(settled.code, `settled ${value}`).toBe(EXIT.usage);
			const withTax = await cli([...PAYMENT, "--amount-with-tax", value]);
			expect(withTax.code, `with tax ${value}`).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
		const args = [...PAYMENT];
		args[args.indexOf("4900")] = "9007199254740991";
		expect((await cli(args)).code).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "").amount_minor).toBe(
			9007199254740991,
		);
	});

	it("prints the state and the basis of the attribution (#18)", async () => {
		await serve({
			"POST /v1/revenue": {
				status: 200,
				body: {
					outcome: "stored",
					attribution: { state: "attributed", basis: "user" },
				},
			},
		});
		const plain = await cli(PAYMENT);
		expect(plain.code, plain.err).toBe(EXIT.ok);
		expect(plain.out).toMatch(/attribution\s+attributed/);
		expect(plain.out).toMatch(/basis\s+user/);
		const json = await cli([...PAYMENT, "--json"]);
		expect(JSON.parse(json.out).attribution).toEqual({
			state: "attributed",
			basis: "user",
		});
	});

	it("prints updated for a repeat that filled what the row lacked", async () => {
		await serve({
			"POST /v1/revenue": { status: 200, body: { outcome: "updated" } },
		});
		const result = await cli(PAYMENT);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(result.out).toContain("updated");
	});

	it("refuses a send without its required flags, without a mode or with both, or with an amount that is not a number, and sends nothing", async () => {
		const fake = await serve({ "POST /v1/revenue": STORED });
		const without = (flag: string) => {
			const args = [...PAYMENT];
			const at = args.indexOf(flag);
			args.splice(at, flag === "--live" ? 1 : 2);
			return args;
		};
		const cases = [
			without("--site"),
			without("--provider"),
			without("--object"),
			without("--type"),
			without("--time"),
			without("--amount"),
			without("--currency"),
			without("--live"),
			[...PAYMENT, "--test"],
			PAYMENT.map((arg) => (arg === "4900" ? "lots" : arg)),
			[...PAYMENT, "--settled-amount", "x", "--settled-currency", "EUR"],
		];
		for (const args of cases) {
			const result = await cli(args);
			expect(result.code, args.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});
});

const SITE_ID = randomUUID();
const STATES = {
	status: 200,
	body: {
		site_id: SITE_ID,
		livemode: true,
		states: [
			{ state: "attributed", rows: 12 },
			{ state: "before_install", rows: 1 },
			{ state: "no_web_session", rows: 4 },
			{ state: "unattributed", rows: 2 },
		],
		held: [
			{
				reason: "no_payment",
				rows: 3,
				oldest_received_at: "2026-12-01T10:00:00.000Z",
			},
		],
	},
};

describe("revenue states (#24)", () => {
	it("reads the counts of a site's live money and prints every state", async () => {
		const fake = await serve({ "GET /v1/sites/{id}/revenue/states": STATES });
		const result = await cli(["revenue", "states", SITE_ID]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE_ID}/revenue/states`);
		expect(fake.requests[0]?.query.get("mode")).toBe("live");
		for (const [state, rows] of [
			["attributed", "12"],
			["before_install", "1"],
			["no_web_session", "4"],
			["unattributed", "2"],
		]) {
			expect(result.out).toMatch(new RegExp(`${state}\\s+${rows}`));
		}
		// The refunds that wait for their payment (#265), and since when.
		expect(result.out).toMatch(/no_payment\s+3\s+2026-12-01T10:00:00.000Z/);
	});

	it("reads test money with --test", async () => {
		const fake = await serve({
			"GET /v1/sites/{id}/revenue/states": {
				...STATES,
				body: { ...STATES.body, livemode: false },
			},
		});
		const result = await cli(["revenue", "states", SITE_ID, "--test"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests[0]?.path).toBe(`/v1/sites/${SITE_ID}/revenue/states`);
		expect(fake.requests[0]?.query.get("mode")).toBe("test");
		expect(result.out).toMatch(/money\s+test/);
	});
});

describe("revenue recompute (#24)", () => {
	const answered = (applied: boolean) => ({
		status: 200,
		body: { site_id: SITE_ID, applied, examined: 7, changed: 3 },
	});

	it("asks for a run that writes nothing without --confirm, and prints how many rows it would change", async () => {
		const fake = await serve({
			"POST /v1/sites/{id}/revenue/recompute": answered(false),
		});
		const result = await cli(["revenue", "recompute", SITE_ID]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(fake.requests).toHaveLength(1);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			confirm: false,
		});
		expect(result.out).toMatch(/would change\s+3/);
		expect(result.out).toContain("Nothing was written");
	});

	it("writes with --confirm", async () => {
		const fake = await serve({
			"POST /v1/sites/{id}/revenue/recompute": answered(true),
		});
		const result = await cli(["revenue", "recompute", SITE_ID, "--confirm"]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
			confirm: true,
		});
		expect(result.out).toMatch(/changed\s+3/);
		expect(result.out).not.toContain("Nothing was written");
	});

	it("is not a destructive command, because without --confirm it only reads", () => {
		const spec = REGISTRY.find((entry) => entry.name === "revenue recompute");
		expect(spec?.destructive).toBe(false);
		expect(spec?.options.confirm?.type).toBe("boolean");
	});
});
