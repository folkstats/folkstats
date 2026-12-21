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
 * `page-requests send` (#89) against a fake of the API on a loopback port.
 * It reports one page request through `POST /v1/page-requests`, the call a
 * site's server makes through the Node SDK, and prints the outcome. The
 * address and the user agent are a visitor's, so they come on standard input
 * and never in an argument, as for `identify`.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE_KEY = `mm_${"c3".repeat(16)}`;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-page-requests-"));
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

const FLAGS = [
	"page-requests",
	"send",
	"--site",
	SITE_KEY,
	"--url",
	"https://shop.test/pricing",
];

describe("page-requests send", () => {
	it("sends the site key, the page, the address and the user agent with the key, and prints the outcome", async () => {
		const fake = await serve({
			"POST /v1/page-requests": {
				status: 202,
				body: { outcome: "stored", reason: null },
			},
		});
		const result = await cli(FLAGS);
		expect(result.code, result.err).toBe(EXIT.ok);
		const request = fake.requests[0];
		expect(request?.headers.authorization).toBe(`Bearer ${key}`);
		expect(JSON.parse(request?.body ?? "")).toEqual({
			site: SITE_KEY,
			url: "https://shop.test/pricing",
			address: "198.51.100.7",
			user_agent: "Browser/1",
		});
		expect(result.out).toMatch(/outcome\s+stored/);
	});

	it("sends the referrer, consent and gpc when given, and prints a drop reason and JSON with --json", async () => {
		const fake = await serve({
			"POST /v1/page-requests": {
				status: 202,
				body: { outcome: "dropped", reason: "excluded_path" },
			},
		});
		const result = await cli([
			...FLAGS,
			"--referrer",
			"https://search.test/",
			"--consent",
			"--gpc",
			"--marker",
			"e2e-run",
		]);
		expect(result.code, result.err).toBe(EXIT.ok);
		expect(JSON.parse(fake.requests[0]?.body ?? "")).toMatchObject({
			referrer: "https://search.test/",
			consent: true,
			gpc: true,
			marker: "e2e-run",
		});
		expect(result.out).toMatch(/reason\s+excluded_path/);
		const json = await cli([...FLAGS, "--json"]);
		expect(JSON.parse(json.out)).toEqual({
			outcome: "dropped",
			reason: "excluded_path",
		});
	});

	it("takes the address and the user agent from standard input and from no flag", async () => {
		const spec = REGISTRY.find(
			(command) => command.name === "page-requests send",
		);
		expect(Object.keys(spec?.options ?? {}).sort()).toEqual([
			"consent",
			"gpc",
			"marker",
			"referrer",
			"site",
			"url",
		]);
		expect(spec?.summary).toContain("standard input");
		const fake = await serve({});
		for (const flag of ["--address", "--user-agent"]) {
			const result = await cli([...FLAGS, flag, "198.51.100.7"]);
			expect(result.code, flag).toBe(EXIT.usage);
			expect(result.err).not.toContain("198.51.100.7");
		}
		for (const input of ["", "\n", "\nBrowser/1\n"]) {
			const result = await cli(FLAGS, input);
			expect(result.code, JSON.stringify(input)).toBe(EXIT.usage);
		}
		for (const argv of [
			["page-requests", "send", "--site", SITE_KEY],
			["page-requests", "send", "--url", "https://shop.test/"],
		]) {
			expect((await cli(argv)).code, argv.join(" ")).toBe(EXIT.usage);
		}
		expect(fake.requests).toEqual([]);
	});

	it("escapes an answer that a terminal would act on", async () => {
		await serve({
			"POST /v1/page-requests": {
				status: 202,
				body: { outcome: "\u001b[31mred", reason: "\u001b[2J" },
			},
		});
		const result = await cli(FLAGS);
		expect(result.out).not.toContain("\u001b");
	});

	it("exits 1 with the server's error code on a refusal", async () => {
		await serve({
			"POST /v1/page-requests": {
				status: 403,
				body: errorFixture("forbidden", "The request was refused."),
			},
		});
		const result = await cli(FLAGS);
		expect(result.code).toBe(EXIT.failure);
		expect(result.err).toContain("forbidden");
	});
});
