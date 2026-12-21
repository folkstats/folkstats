import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT, run } from "./run.js";
import {
	closedPort,
	type FakeApi,
	type Routes,
	startFakeApi,
} from "./testing/fake-api.js";
import { errorFixture, siteFixture } from "./testing/fixtures.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * `sites identify-secret` (#230) against a fake of the API on a loopback
 * port. It rotates a site's identify secret through
 * `POST /v1/sites/{id}/identify-secret` and prints the new secret once.
 */

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();
const SITE = siteFixture();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-identify-secret-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

/** A secret shaped like the server's, made at run time. */
const fakeSecret = () => `mmis_${randomBytes(32).toString("base64url")}`;

const rotation = (secret: string, replaced = true) => ({
	site_id: SITE.id,
	secret,
	rotated_at: "2026-12-10T12:00:00.000Z",
	replaced,
	previous_valid_until: replaced ? "2026-12-11T12:00:00.000Z" : null,
});

async function serve(routes: Routes): Promise<FakeApi> {
	api = await startFakeApi({
		"GET /v1/sites": { status: 200, body: { sites: [SITE] } },
		...routes,
	});
	return api;
}

async function cli(argv: string[], url?: string) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: {
			HOME: home,
			METRICS_API_KEY: key,
			...(url !== undefined
				? { METRICS_URL: url }
				: api === undefined
					? {}
					: { METRICS_URL: api.url }),
		},
		out: (text) => out.push(text),
		err: (text) => err.push(text),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const ROUTE = "POST /v1/sites/{id}/identify-secret";

describe("sites identify-secret", () => {
	it("keeps the previous secret by default and prints the new one once, on standard output only", async () => {
		const secret = fakeSecret();
		const fake = await serve({
			[ROUTE]: { status: 200, body: rotation(secret) },
		});
		const result = await cli(["sites", "identify-secret", "shop", "--confirm"]);
		expect(result.code).toBe(EXIT.ok);
		const call = fake.requests.find((r) => r.method === "POST");
		expect(call?.path).toBe(`/v1/sites/${SITE.id}/identify-secret`);
		expect(call?.query.get("previous")).toBe("keep");
		expect(result.out.split(secret)).toHaveLength(2);
		expect(result.err).not.toContain(secret);
		expect(result.err).toContain("shown once");
		expect(result.out).toContain("2026-12-11T12:00:00.000Z");
	});

	it("drops the previous secret with --previous drop, taking the site by id", async () => {
		const fake = await serve({
			[ROUTE]: { status: 200, body: rotation(fakeSecret(), false) },
		});
		const result = await cli([
			"sites",
			"identify-secret",
			SITE.id,
			"--previous",
			"drop",
			"--confirm",
		]);
		expect(result.code).toBe(EXIT.ok);
		const call = fake.requests.find((r) => r.method === "POST");
		expect(call?.query.get("previous")).toBe("drop");
	});

	it("carries the secret in --json, once, and the note stays on standard error", async () => {
		const secret = fakeSecret();
		await serve({ [ROUTE]: { status: 200, body: rotation(secret) } });
		const result = await cli([
			"sites",
			"identify-secret",
			"shop",
			"--confirm",
			"--json",
		]);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out).secret).toBe(secret);
		expect(result.out.split(secret)).toHaveLength(2);
		expect(result.err).not.toContain(secret);
		expect(result.err).toContain("shown once");
	});

	it("escapes a secret that holds terminal controls", async () => {
		await serve({
			[ROUTE]: { status: 200, body: rotation("mmis_a\u001b[31mb\u0007") },
		});
		const result = await cli(["sites", "identify-secret", "shop", "--confirm"]);
		expect(result.code).toBe(EXIT.ok);
		expect(result.out).not.toContain("\u001b");
		expect(result.out).not.toContain("\u0007");
	});

	it("refuses without --confirm, sends nothing and exits 2", async () => {
		const fake = await serve({
			[ROUTE]: { status: 200, body: rotation(fakeSecret()) },
		});
		for (const argv of [
			["sites", "identify-secret", "shop"],
			["sites", "identify-secret", "shop", "--previous", "drop", "--json"],
		]) {
			const result = await cli(argv);
			expect(result.code, argv.join(" ")).toBe(EXIT.usage);
			expect(result.err).toContain("--confirm");
			expect(result.out).toBe("");
		}
		expect(fake.requests).toEqual([]);
	});

	it("refuses a --previous that is not keep or drop, sends nothing and exits 2", async () => {
		const fake = await serve({
			[ROUTE]: { status: 200, body: rotation(fakeSecret()) },
		});
		for (const value of ["forget", "KEEP", ""]) {
			const result = await cli([
				"sites",
				"identify-secret",
				"shop",
				"--previous",
				value,
				"--confirm",
			]);
			expect(result.code, value).toBe(EXIT.usage);
			expect(result.err).toContain("keep");
			expect(result.out).toBe("");
		}
		expect(fake.requests).toEqual([]);
	});

	it("exits 1 with the error code when the server refuses", async () => {
		await serve({
			[ROUTE]: {
				status: 404,
				body: errorFixture("not_found", "No such site."),
			},
		});
		const result = await cli(["sites", "identify-secret", "shop", "--confirm"]);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toBe("");
	});

	it("exits 3 when nothing listens at the address", async () => {
		const port = await closedPort();
		const result = await cli(
			["sites", "identify-secret", "shop", "--confirm"],
			`http://127.0.0.1:${port}`,
		);
		expect(result.code).toBe(EXIT.unreachable);
	});
});
