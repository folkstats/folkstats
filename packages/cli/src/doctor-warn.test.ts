import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import type { CheckSpec, Outcome } from "./doctor/framework.js";
import { EXIT, run } from "./run.js";
import { type FakeApi, startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

/**
 * The `warn` status of `doctor` (#290), with the table of checks replaced by
 * fixed ones, because no check of the table warns yet. A warning is printed
 * apart from every other status, is its own word in `--json`, is counted in
 * the summary, and exits 0. Only `fail` exits 1.
 */

const table = vi.hoisted(() => ({ checks: [] as CheckSpec[] }));

vi.mock("./doctor/checks.js", () => ({
	get CHECKS() {
		return table.checks;
	},
}));

const { blind, fail, pass, warn } = await import("./doctor/framework.js");

const check = (
	id: string,
	outcome: Outcome,
	needs: string[] = [],
): CheckSpec => ({
	id,
	summary: `The ${id} check.`,
	needs,
	run: async () => [outcome],
});

const WARNING = warn(
	"The rule office took 80.0% of the site's events today, 80 of 100.",
	"Check that the rule names only your own traffic.",
	"shop",
	{ share: 0.8 },
);

let home = "";
let api: FakeApi | undefined;
const key = fakeApiKey();

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "mm-cli-doctor-warn-"));
});
afterAll(() => {
	rmSync(home, { recursive: true, force: true });
});
afterEach(async () => {
	await api?.close();
	api = undefined;
});

async function cli(argv: string[], checks: CheckSpec[]) {
	table.checks = checks;
	api = await startFakeApi({});
	const out: string[] = [];
	const err: string[] = [];
	const code = await run(argv, {
		env: { HOME: home, METRICS_API_KEY: key, METRICS_URL: api.url },
		out: (text) => out.push(text),
		err: (text) => err.push(text),
		roundTrip: { waitMs: 100, pollMs: 10 },
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("doctor's warn status (#290)", () => {
	it("prints a warning as WARN with its fix, counts it, says what it means, and exits 0", async () => {
		const result = await cli(
			["doctor"],
			[check("server", pass("It answers.")), check("rules", WARNING)],
		);
		expect(result.err).toBe("");
		expect(result.code).toBe(EXIT.ok);
		const line = result.out.split("\n").find((l) => /\srules\s/.test(l));
		expect(line).toMatch(/^WARN\s+rules \(shop\)\s+The rule office/);
		expect(result.out).toMatch(/Fix\s+Check that the rule/);
		expect(result.out).toContain(
			"1 passed, 1 warned, 0 failed, 0 blind, 0 skipped.",
		);
		expect(result.out).toMatch(/warning is a state that is often a mistake/i);
		expect(result.out).toMatch(/does not change the exit code/i);
	});

	it("holds warn as the status in --json, with the fix and the data", async () => {
		const result = await cli(
			["doctor", "--json"],
			[check("server", pass("It answers.")), check("rules", WARNING)],
		);
		expect(result.code).toBe(EXIT.ok);
		expect(JSON.parse(result.out)).toEqual([
			{
				id: "server",
				site: null,
				status: "pass",
				message: "It answers.",
				fix: null,
			},
			{
				id: "rules",
				site: "shop",
				status: "warn",
				message: WARNING.message,
				fix: WARNING.fix,
				data: { share: 0.8 },
			},
		]);
	});

	it("exits 1 when one check warns and another fails, and counts both", async () => {
		const result = await cli(
			["doctor"],
			[
				check("rules", WARNING),
				check("migrations", fail("A migration is missing.", "Restart.")),
			],
		);
		expect(result.code).toBe(EXIT.failure);
		expect(result.out).toContain(
			"0 passed, 1 warned, 1 failed, 0 blind, 0 skipped.",
		);
	});

	it("keeps blind apart from a warning, in the word, the message and the summary", async () => {
		const result = await cli(
			["doctor"],
			[
				check("rules", WARNING),
				check("jobs", blind("The route answered 500.", "Read the log.")),
			],
		);
		expect(result.code).toBe(EXIT.ok);
		const lines = result.out.split("\n");
		const warned = lines.find((l) => /\srules\s/.test(l)) ?? "";
		const blinded = lines.find((l) => /\sjobs\s/.test(l)) ?? "";
		expect(warned).toMatch(/^WARN\s/);
		expect(warned).not.toMatch(/could not see/i);
		expect(blinded).toMatch(/^BLIND\s/);
		expect(blinded).toMatch(/Could not see\./);
		expect(result.out).toContain(
			"0 passed, 1 warned, 0 failed, 1 blind, 0 skipped.",
		);
		expect(result.out).toMatch(/blind check says nothing/i);
		expect(result.out).toMatch(/warning is a state/i);
	});

	it("runs a check that needs a check that warned, because that check looked", async () => {
		const result = await cli(
			["doctor", "--json"],
			[check("rules", WARNING), check("after", pass("Ran."), ["rules"])],
		);
		const rows = JSON.parse(result.out) as { id: string; status: string }[];
		expect(rows.map((r) => [r.id, r.status])).toEqual([
			["rules", "warn"],
			["after", "pass"],
		]);
	});

	it("refuses a warning worded as a blind line, or with no fix to read (review of #290)", () => {
		expect(() =>
			warn("Could not see. The route answered 500.", "Look."),
		).toThrow(TypeError);
		expect(() => warn("  Could not see. Anything.", "Look.")).toThrow(
			TypeError,
		);
		expect(() => warn("A rule took most of the site.", "")).toThrow(TypeError);
		expect(() => warn("A rule took most of the site.", "  \n ")).toThrow(
			TypeError,
		);
		expect(warn("A rule took most of the site.", "Look.").status).toBe("warn");
	});

	it("turns a check that words a warning as blind into blind, never a warning", async () => {
		const result = await cli(
			["doctor", "--json"],
			[
				{
					id: "rules",
					summary: "The rules check.",
					needs: [],
					run: async () => [warn("Could not see. Anything.", "Look.")],
				},
			],
		);
		const rows = JSON.parse(result.out) as { id: string; status: string }[];
		expect(rows.map((r) => [r.id, r.status])).toEqual([["rules", "blind"]]);
	});

	it("says nothing about warnings in a run that has none", async () => {
		const result = await cli(
			["doctor"],
			[check("server", pass("It answers."))],
		);
		expect(result.out).toContain(
			"1 passed, 0 warned, 0 failed, 0 blind, 0 skipped.",
		);
		expect(result.out).not.toMatch(/warning is a state/i);
	});
});
