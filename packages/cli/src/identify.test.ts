import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REGISTRY } from "./registry.js";
import { EXIT, run } from "./run.js";
import { type FakeApi, type Routes, startFakeApi } from "./testing/fake-api.js";
import { errorFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `identify` (#83) against a fake of the API on a loopback port. It links
 * the visitor's open session, found from an address and a user agent, to a
 * user id through `POST /v1/identify`, and prints the outcome. The address
 * and the user agent are a visitor's, so they come on standard input and
 * never in an argument, which a shell's history and the process list show
 * (the review of #83).
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE_KEY = `mm_${"b2".repeat(16)}`;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-identify-"));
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

async function cli(argv: string[], input = "198.51.100.7\nBrowser/1\n") {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		input: async () => input,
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

const FLAGS = ["identify", "--site", SITE_KEY, "--user", "acct_42"];

describe("identify", () => {
	it("sends the site key, the user id, the address and the user agent with the key, and prints the outcome", async () => {
		const fake = await serve({
			"POST /v1/identify": { status: 200, body: { outcome: "linked" } },
		});
		const result = await cli(FLAGS);
		expect(result.code, result.err).toBe(EXIT.ok);
		const request = fake.requests[0];
		expect(request?.headers.authorization).toBe(`Bearer ${key}`);
		expect(JSON.parse(request?.body ?? "")).toEqual({
			site: SITE_KEY,
			user_id: "acct_42",
			address: "198.51.100.7",
			user_agent: "Browser/1",
		});
		expect(result.out).toMatch(/outcome\s+linked/);
	});

	it("sends an empty user agent when none is given, and prints the answer as JSON with --json", async () => {
		const fake = await serve({
			"POST /v1/identify": { status: 200, body: { outcome: "no_session" } },
		});
		const result = await cli([...FLAGS, "--json"], "198.51.100.7\n");
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "").user_agent).toBe("");
		expect(JSON.parse(result.out)).toEqual({ outcome: "no_session" });
	});

	it("escapes an outcome the server sends that a terminal would act on", async () => {
		await serve({
			"POST /v1/identify": {
				status: 200,
				body: { outcome: "\u001b[31mred" },
			},
		});
		const result = await cli(FLAGS);
		expect(result.out).not.toContain("\u001b");
	});

	it("refuses a run without its required flags, and sends nothing", async () => {
		const fake = await serve({});
		for (const argv of [
			["identify", "--user", "u"],
			["identify", "--site", SITE_KEY],
		]) {
			const result = await cli(argv);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.err).toContain("identify --help");
		}
		expect(fake.requests).toEqual([]);
	});

	it("takes the address and the user agent from standard input and from no flag (review of #83)", async () => {
		const spec = REGISTRY.find((command) => command.name === "identify");
		expect(Object.keys(spec?.options ?? {}).sort()).toEqual([
			"kind",
			"site",
			"trait",
			"user",
		]);
		const fake = await serve({
			"POST /v1/identify": { status: 200, body: { outcome: "linked" } },
		});
		for (const flag of ["--address", "--user-agent"]) {
			const result = await cli([...FLAGS, flag, "198.51.100.7"]);
			expect(result.code, flag).toBe(EXIT.usage);
			expect(result.err).not.toContain("198.51.100.7");
		}
		expect(fake.requests).toEqual([]);
		// A line break of Windows is read as one, and the help says how.
		const result = await cli(FLAGS, "203.0.113.4\r\nOther/2\r\n");
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toMatchObject({
			address: "203.0.113.4",
			user_agent: "Other/2",
		});
		expect(spec?.summary).toContain("standard input");
	});

	it("refuses a run with no address on standard input, and sends nothing (review of #83)", async () => {
		const fake = await serve({});
		for (const input of ["", "\n", "\nBrowser/1\n"]) {
			const result = await cli(FLAGS, input);
			expect(result.code, JSON.stringify(input)).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});

	it("exits 1 with the server's error code on a refusal", async () => {
		await serve({
			"POST /v1/identify": {
				status: 403,
				body: errorFixture("forbidden", "The request was refused."),
			},
		});
		const result = await cli(FLAGS);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("forbidden");
	});
});

describe("identify --trait (#178)", () => {
	it("sends each --trait as text under its key, and prints the counts of the answer", async () => {
		const fake = await serve({
			"POST /v1/identify": {
				status: 200,
				body: {
					outcome: "linked",
					traits: {
						stored: 2,
						dropped: { trait_not_allowed: 1, trait_email: 0 },
					},
				},
			},
		});
		const result = await cli([
			...FLAGS,
			"--trait",
			"plan=pro",
			"--trait",
			"seats=3",
			"--trait",
			"note=a=b",
			"--trait",
			"__proto__=x",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		const sent = JSON.parse(fake.requests[0]?.body ?? "");
		expect(sent.traits).toEqual({
			plan: "pro",
			seats: "3",
			note: "a=b",
			["__proto__"]: "x",
		});
		expect(Object.keys(sent.traits)).toContain("__proto__");
		expect(result.out).toMatch(/outcome\s+linked/);
		expect(result.out).toMatch(/traits stored\s+2/);
		expect(result.out).toMatch(/traits not allowed\s+1/);
		expect(result.out).toMatch(/traits with an email\s+0/);
	});

	it("sends no traits without --trait, and prints no counts", async () => {
		const fake = await serve({
			"POST /v1/identify": { status: 200, body: { outcome: "linked" } },
		});
		const result = await cli(FLAGS);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).not.toHaveProperty(
			"traits",
		);
		expect(result.out).not.toContain("traits");
	});

	it("refuses a trait that is not key=value, an empty key and a key given twice, and sends nothing", async () => {
		const fake = await serve({});
		for (const traits of [["plan"], ["=pro"], ["plan=a", "plan=b"]]) {
			const result = await cli([
				...FLAGS,
				...traits.flatMap((trait) => ["--trait", trait]),
			]);
			expect(result.code, traits.join(" ")).toBe(EXIT.usage);
			expect(result.err).not.toContain("pro");
		}
		expect(fake.requests).toEqual([]);
	});
});

it("sends --kind agent only on an explicit request (#250)", async () => {
	const fake = await serve({
		"POST /v1/identify": { status: 200, body: { outcome: "linked" } },
	});
	expect((await cli([...FLAGS, "--kind", "agent"])).code).toBe(EXIT.ok);
	expect(JSON.parse(fake.requests[0]?.body ?? "").kind).toBe("agent");
	expect((await cli([...FLAGS, "--kind", "bot"])).code).toBe(EXIT.usage);
	expect(fake.requests).toHaveLength(1);
});
