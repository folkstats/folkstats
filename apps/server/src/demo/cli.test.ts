import { describe, expect, it } from "vitest";
import { type CliDeps, runCli } from "./cli.js";

/**
 * The commands' input handling, with no database. A command that cannot read
 * its settings must stop before it touches anything, with a message that
 * names the problem and never shows a value it was given.
 */

async function run(
	argv: string[],
	env: Record<string, string | undefined> = {},
	deps: Partial<CliDeps> = {},
) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runCli(
		argv,
		env,
		{ out: (l) => out.push(l), err: (l) => err.push(l) },
		deps,
	);
	return {
		code,
		out: out.join("\n"),
		err: err.join("\n"),
		all: [...out, ...err].join("\n"),
	};
}

/** An address nothing listens on, with a password made at run time. */
const unreachable = () =>
	`postgres://u:${Math.random().toString(16).slice(2, 12)}@127.0.0.1:1/x_test`;

const marker = () => `mk${Math.random().toString(16).slice(2, 12)}`;

describe("the database address", () => {
	for (const command of ["seed", "reset"]) {
		it(`stops \`${command}\` with a message that names METRICS_DATABASE_URL when it is missing or empty`, async () => {
			for (const env of [{}, { METRICS_DATABASE_URL: "" }]) {
				const result = await run([command], env);
				expect(result.code).toBe(1);
				expect(result.err).toContain("METRICS_DATABASE_URL");
				expect(result.out).toBe("");
			}
		});

		it(`stops \`${command}\` when it is not a postgres address, and never shows it`, async () => {
			const secret = marker();
			for (const value of [
				secret,
				`http://user:${secret}@host/db`,
				`mysql://u:${secret}@h/d`,
				`postgres://`,
				`postgres://:${secret}@/`,
			]) {
				const result = await run([command], { METRICS_DATABASE_URL: value });
				expect(result.code, value.length > 20 ? "a url" : value).toBe(1);
				expect(result.err).toContain("METRICS_DATABASE_URL");
				expect(result.all).not.toContain(secret);
			}
		});
	}

	it("does not take the address from an argument, and does not echo what it was given", async () => {
		const secret = marker();
		for (const argv of [
			["seed", "--database-url", `postgres://u:${secret}@h/d`],
			["seed", `postgres://u:${secret}@h/d`],
			["reset", `--url=postgres://u:${secret}@h/d`],
		]) {
			const result = await run(argv, {
				METRICS_DATABASE_URL: unreachable(),
			});
			expect(result.code).toBe(2);
			expect(result.all).not.toContain(secret);
			expect(result.err).toMatch(/usage/i);
		}
	});
});

describe("the arguments", () => {
	const env = { METRICS_DATABASE_URL: unreachable() };

	it("shows the usage with exit 0 for --help and with exit 2 for no command or an unknown one", async () => {
		const help = await run(["--help"]);
		expect(help.code).toBe(0);
		for (const word of [
			"seed",
			"reset",
			"--seed",
			"--end",
			"--scale",
			"--events",
			"--force",
			"METRICS_DATABASE_URL",
		]) {
			expect(help.out).toContain(word);
		}
		for (const argv of [[], ["nonsense"], ["seed", "reset"]]) {
			const result = await run(argv, env);
			expect(result.code).toBe(2);
			expect(result.err).toMatch(/usage/i);
		}
	});

	it("refuses an end date that is not a real day written YYYY-MM-DD", async () => {
		for (const end of [
			"",
			"2026-13-01",
			"2026-02-30",
			"tomorrow",
			"2026-1-1",
			"2026-12-06T00:00:00Z",
			"26-12-06",
		]) {
			const result = await run(["seed", `--end=${end}`], env);
			expect(result.code, end).toBe(2);
			expect(result.err).toContain("--end");
		}
	});

	it("refuses an end date whose 90 days would start before 2000-01-01, the floor of a revenue time, before it reaches the database", async () => {
		// The earliest end is 2000-01-01 and the 90 days of the window.
		for (const end of [
			"2000-03-30",
			"2000-02-01",
			"1999-12-31",
			"1970-01-01",
		]) {
			const result = await run(["seed", `--end=${end}`], {
				METRICS_DATABASE_URL: unreachable(),
			});
			expect(result.code, end).toBe(2);
			expect(result.err).toContain("--end");
			expect(result.err).toContain("2000-03-31");
			// Refused before a connection was tried, so nothing was written.
			expect(result.err).not.toMatch(/reach|Seeding failed/);
		}
		const earliest = await run(["seed", "--end=2000-03-31"], {
			METRICS_DATABASE_URL: unreachable(),
		});
		// Taken, and so it goes on to the database, which is not there.
		expect(earliest.code).toBe(1);
		expect(earliest.err).not.toContain("--end");
	});

	it("refuses a scale or a number of events that is not a sensible number, and both together", async () => {
		for (const scale of ["0", "-1", "abc", "NaN", "Infinity", "100001", ""]) {
			const result = await run(["seed", `--scale=${scale}`], env);
			expect(result.code, scale).toBe(2);
			expect(result.err).toContain("--scale");
		}
		for (const events of ["4999", "1.5", "abc", "-5", "10000000001", ""]) {
			const result = await run(["seed", `--events=${events}`], env);
			expect(result.code, events).toBe(2);
			expect(result.err).toContain("--events");
		}
		const both = await run(["seed", "--scale=2", "--events=9000"], env);
		expect(both.code).toBe(2);
		expect(both.err).toMatch(/--scale.*--events|--events.*--scale/);
	});

	it("refuses an empty seed, and options that `reset` does not take", async () => {
		expect((await run(["seed", "--seed="], env)).code).toBe(2);
		for (const option of [
			"--seed=x",
			"--end=2026-12-06",
			"--scale=2",
			"--events=9000",
			"--force",
		]) {
			const result = await run(["reset", option], env);
			expect(result.code, option).toBe(2);
			expect(result.err).toMatch(/reset takes no options/i);
		}
	});

	it("fails cleanly, and names no address, when the database cannot be reached", async () => {
		// Nothing listens on port 1. The command has read its arguments by then.
		const secret = marker();
		const result = await run(
			["seed"],
			{ METRICS_DATABASE_URL: `postgres://u:${secret}@127.0.0.1:1/x_test` },
			{
				now: () => new Date("2026-12-06T13:14:15Z"),
			},
		);
		expect(result.code).toBe(1);
		expect(result.all).not.toContain(secret);
		expect(result.err).toMatch(/database/i);
	});
});
