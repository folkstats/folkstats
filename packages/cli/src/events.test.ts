import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { errorFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `events send` (#73) against a fake of the API on a loopback port. It sends
 * one server event to `POST /v1/events` and prints the counts of the answer.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE_KEY = `mm_${"a1".repeat(16)}`;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-events-"));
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

const ACCEPTED = {
	status: 202,
	body: { accepted: 1, duplicates: 0, dropped: 0 },
};

describe("events send", () => {
	it("sends one server event from its flags, with the key as a bearer token, and prints the counts", async () => {
		const fake = await serve({ "POST /v1/events": ACCEPTED });
		const result = await cli([
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"signup",
			"--user",
			"acct_42",
			"--url",
			"https://shop.example/api/signup",
			"--property",
			"plan=pro",
			"--property=seats=3",
			"--time",
			"2026-12-09T10:00:00Z",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const request = fake.requests[0];
		expect(request?.headers.authorization).toBe(`Bearer ${key}`);
		const sent = JSON.parse(request?.body ?? "");
		expect(sent).toEqual({
			events: [
				{
					site: SITE_KEY,
					type: "event",
					name: "signup",
					user_id: "acct_42",
					idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
					url: "https://shop.example/api/signup",
					properties: { plan: "pro", seats: "3" },
					time: "2026-12-09T10:00:00Z",
				},
			],
		});
		expect(result.out).toContain("accepted");
		expect(result.out).toContain("1");
	});

	it("sends a property named __proto__ as a property, and leaves the prototype alone", async () => {
		const fake = await serve({ "POST /v1/events": ACCEPTED });
		const result = await cli([
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"signup",
			"--user",
			"acct_42",
			"--property",
			"__proto__=x",
			"--property",
			"constructor=y",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const raw = fake.requests[0]?.body ?? "";
		expect(raw).toContain('"__proto__":"x"');
		const sent = JSON.parse(raw) as {
			events: { properties: Record<string, unknown> }[];
		};
		const properties = sent.events[0]?.properties ?? {};
		expect(Object.keys(properties).sort()).toEqual([
			"__proto__",
			"constructor",
		]);
		expect(({} as Record<string, unknown>).x).toBeUndefined();
	});

	it("makes a new key for each run, and sends the one it is given on every run", async () => {
		const fake = await serve({ "POST /v1/events": ACCEPTED });
		const base = [
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"n",
			"--user",
			"u",
		];
		await cli(base);
		await cli(base);
		await cli([...base, "--idempotency", "order:9:paid"]);
		await cli([...base, "--idempotency", "order:9:paid"]);
		const keys = fake.requests.map(
			(r) => JSON.parse(r.body).events[0].idempotency_key,
		);
		expect(keys[0]).not.toBe(keys[1]);
		expect(keys.slice(2)).toEqual(["order:9:paid", "order:9:paid"]);
	});

	it("prints the answer as JSON with --json", async () => {
		await serve({
			"POST /v1/events": {
				status: 202,
				body: { accepted: 0, duplicates: 1, dropped: 0 },
			},
		});
		const result = await cli([
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"n",
			"--user",
			"u",
			"--json",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual({
			accepted: 0,
			duplicates: 1,
			dropped: 0,
		});
	});

	it("prints what the tracking plan and the caps refused or removed, by reason (#196)", async () => {
		await serve({
			"POST /v1/events": {
				status: 202,
				body: {
					accepted: 0,
					duplicates: 0,
					dropped: 0,
					refused: { undeclared_event: 1, event_name_cap: 0, internal: 1 },
					properties_removed: {
						undeclared_property: 0,
						property_type: 0,
						property_key_cap: "\u001b[31m7",
						property_key_reserved: 2,
					},
				},
			},
		});
		const result = await cli([
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"n",
			"--user",
			"u",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const lines = result.out.split("\n").map((line) => line.split(/\s{2,}/));
		expect(lines).toEqual([
			["accepted", "0"],
			["duplicates", "0"],
			["dropped", "0"],
			["refused undeclared_event", "1"],
			["refused event_name_cap", "0"],
			["refused internal", "1"],
			["properties_removed undeclared_property", "0"],
			["properties_removed property_type", "0"],
			[
				"properties_removed property_key_cap",
				expect.not.stringContaining("\u001b"),
			],
			["properties_removed property_key_reserved", "2"],
		]);
		expect(result.out).not.toContain("\u001b");
	});

	it("refuses a send without its required flags or with a property that is not name=value, and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["events", "send", "--name", "n", "--user", "u"],
			["events", "send", "--site", SITE_KEY, "--user", "u"],
			["events", "send", "--site", SITE_KEY, "--name", "n"],
			[
				"events",
				"send",
				"--site",
				SITE_KEY,
				"--name",
				"n",
				"--user",
				"u",
				"--property",
				"novalue",
			],
		]) {
			const result = await cli(argv);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.err).toContain("events send --help");
		}
		expect(fake.requests).toEqual([]);
	});

	it("exits 1 with the server's code when the key lacks the ingest scope", async () => {
		await serve({
			"POST /v1/events": {
				status: 403,
				body: errorFixture("forbidden", "The request was refused."),
			},
		});
		const result = await cli([
			"events",
			"send",
			"--site",
			SITE_KEY,
			"--name",
			"n",
			"--user",
			"u",
		]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("forbidden");
		expect(`${result.out}${result.err}`).not.toContain(key);
	});
});

it("sends --kind agent only on an explicit request (#250)", async () => {
	const fake = await serve({ "POST /v1/events": ACCEPTED });
	const flags = [
		"events",
		"send",
		"--site",
		SITE_KEY,
		"--name",
		"signup",
		"--user",
		"acct_1",
		"--kind",
	];
	expect((await cli([...flags, "agent"])).code).toBe(EXIT.ok);
	expect(JSON.parse(fake.requests[0]?.body ?? "").events[0].kind).toBe("agent");
	expect((await cli([...flags, "person"])).code).toBe(EXIT.usage);
	expect(fake.requests).toHaveLength(1);
});

it("passes an explicit backend marker (#255)", async () => {
	const fake = await serve({ "POST /v1/events": ACCEPTED });
	const flags = [
		"events",
		"send",
		"--site",
		SITE_KEY,
		"--name",
		"signup",
		"--user",
		"a",
		"--marker",
	];
	expect((await cli([...flags, "bot-test"])).code).toBe(EXIT.ok);
	expect(JSON.parse(fake.requests[0]?.body ?? "").events[0].marker).toBe(
		"bot-test",
	);
	expect((await cli([...flags, "bad value"])).code).toBe(EXIT.usage);
	expect(fake.requests).toHaveLength(1);
});
