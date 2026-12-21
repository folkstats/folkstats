import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { createScratch } from "../testing/harness.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { runCli } from "./cli.js";
import { HOSTILE_CLASSES, HOSTILE_FIELDS, hostileValue } from "./hostile.js";
import { planSites } from "./plan.js";

/**
 * The commands end to end, against a real database. The output of a command
 * is counts. It never holds the address, a name, a path or any other value a
 * row holds.
 */
const scratch = useScratchDatabase();
const END = "2026-12-06";
/**
 * The smallest dataset the command allows. The default one is about 31,000
 * events, and two seeds of it took a test past the 30 second limit of a full
 * run on a busy machine (#247). No test here needs that size.
 */
const SMALL = "--events=5000";
/**
 * The time limit of a test here that seeds, in place of the suite's 30
 * seconds (#257). Each runs the seed in process, and most migrate a new
 * database first. The test that seeds twice took 8.7 to 15.6 s alone at a
 * load average of 28 to 38 and 16.8 to 18.8 s beside the two heaviest files,
 * and it passed 30 s in a full run where this file took 64 s. The migrations
 * are a small part of it, and most of the time is the two seeds. The limit
 * is about three times the worst seen.
 */
const SEED_TEST_MS = 90_000;

beforeAll(async () => {
	await runMigrations({
		pool: scratch().pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
});

async function run(url: string, argv: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runCli(
		argv,
		{ METRICS_DATABASE_URL: url },
		{ out: (l) => out.push(l), err: (l) => err.push(l) },
		{ elapsedMs: () => 1500, peakMemoryMb: () => 123 },
	);
	return {
		code,
		out: out.join("\n"),
		err: err.join("\n"),
		all: [...out, ...err].join("\n"),
	};
}

const count = async (text: string, values: unknown[] = []) =>
	Number((await scratch().pool.query(text, values)).rows[0].n);

/** Everything the seed writes that is text a person could read, to check the output holds none of it. */
function contentOfRows(): string[] {
	const sites = planSites({
		seed: "cli",
		endDate: new Date(`${END}T00:00:00Z`),
		scale: 1,
	});
	const hostile = HOSTILE_FIELDS.flatMap((f) =>
		HOSTILE_CLASSES.map((c) => hostileValue(f, c)),
	);
	return [
		...sites.flatMap((s) => [s.name, s.siteKey, ...s.hostnames, s.id]),
		...hostile,
		"signup_started",
		"/pricing",
	];
}

describe("pnpm demo:seed and pnpm demo:reset", () => {
	it("migrates a database that has nothing, seeds it, refuses a second seed, and resets", {
		timeout: SEED_TEST_MS,
	}, async () => {
		const fresh = await createScratch(
			inject("adminUrl"),
			inject("scratchPrefix"),
		);
		try {
			const secret = new URL(fresh.url).password;
			const seeded = await run(fresh.url, [
				"seed",
				"--seed",
				"cli",
				`--end=${END}`,
				SMALL,
			]);
			expect(seeded.code, seeded.all).toBe(0);
			expect(seeded.out).toMatch(/Applied \d+ migration/);
			expect(seeded.out).toMatch(
				/Sites 24 \(1 silent, 1 with no events\), sessions \d+, events \d+/,
			);
			expect(seeded.out).toMatch(
				/Sessions by channel are direct \d+, search \d+, social \d+, ai_assistant \d+, email \d+, paid \d+, referral \d+/,
			);
			expect(seeded.out).toContain("Took 1.5 s, peak memory 123 MB");
			expect(seeded.out).toContain("from 2026-09-07 to 2026-12-05");
			expect(seeded.err).toBe("");
			// Counts only. No address, no site, no host name, no path, no string.
			expect(seeded.all).not.toContain(fresh.url);
			if (secret !== "") expect(seeded.all).not.toContain(secret);
			for (const content of contentOfRows())
				expect(seeded.all).not.toContain(content);

			const again = await run(fresh.url, [
				"seed",
				"--seed",
				"cli",
				`--end=${END}`,
				SMALL,
			]);
			expect(again.code).toBe(1);
			expect(again.err).toMatch(/already there/);
			expect(again.err).toMatch(/Nothing was written/);
			expect(again.err).not.toContain(fresh.url);

			const removed = await run(fresh.url, ["reset"]);
			expect(removed.code, removed.all).toBe(0);
			expect(removed.out).toMatch(
				/Removed 24 demo sites, \d+ host names, \d+ sessions, \d+ events and \d+ revenue events\./,
			);
			for (const content of contentOfRows())
				expect(removed.all).not.toContain(content);
			const none = await run(fresh.url, ["reset"]);
			expect(none.code).toBe(0);
			expect(none.out).toBe("There was no demo data to remove.");

			// After a reset, the same seed works again and finds its partitions.
			const second = await run(fresh.url, [
				"seed",
				"--seed",
				"cli",
				`--end=${END}`,
				SMALL,
			]);
			expect(second.code, second.all).toBe(0);
			expect(second.out).toContain("No partition had to be made.");
			expect(second.out).not.toMatch(/Applied/);
		} finally {
			await fresh.dispose();
		}
	});

	it("takes the end date from the clock it is given when none is named, at 00:00 UTC", {
		timeout: SEED_TEST_MS,
	}, async () => {
		const fresh = await createScratch(
			inject("adminUrl"),
			inject("scratchPrefix"),
		);
		try {
			const out: string[] = [];
			const code = await runCli(
				["seed", "--events=5000"],
				{ METRICS_DATABASE_URL: fresh.url },
				{ out: (l) => out.push(l), err: () => {} },
				{ now: () => new Date("2026-12-06T17:45:00Z") },
			);
			expect(code).toBe(0);
			expect(out.join("\n")).toContain("from 2026-09-07 to 2026-12-05");
		} finally {
			await fresh.dispose();
		}
	});

	it("seeds about the number of events asked for", {
		timeout: SEED_TEST_MS,
	}, async () => {
		const fresh = await createScratch(
			inject("adminUrl"),
			inject("scratchPrefix"),
		);
		try {
			const result = await run(fresh.url, [
				"seed",
				"--events=7000",
				`--end=${END}`,
			]);
			expect(result.code, result.all).toBe(0);
			expect(result.out).toMatch(/Target 7000 events, scale \d/);
			const made = Number(/events (\d+)\./.exec(result.out)?.[1]);
			expect(Math.abs(made - 7000) / 7000).toBeLessThan(0.03);
			const stored = await fresh.pool.query(
				"select count(*)::int as n from events",
			);
			expect(stored.rows[0].n).toBe(made);
		} finally {
			await fresh.dispose();
		}
	});

	it("refuses to seed over a real site that holds events, and --force writes into it", {
		timeout: SEED_TEST_MS,
	}, async () => {
		const { pool, url } = scratch();
		const slug = (
			planSites({
				seed: "guard",
				endDate: new Date(`${END}T00:00:00Z`),
				scale: 1,
			})[0] as { slug: string }
		).slug;
		const id = randomUUID();
		await pool.query(
			"insert into sites (id, slug, name, site_key, time_zone, base_currency, analytics_mode) values ($1, $2, 'Real', $3, 'UTC', 'USD', 'extended')",
			[id, slug, `mm_${randomUUID().replaceAll("-", "")}`],
		);
		// An event of the real site, in a month that has a partition.
		await pool.query(
			"insert into events (received_at, type, site_id) values (now(), 'pageview', $1)",
			[id],
		);
		const refused = await run(url, [
			"seed",
			"--seed",
			"guard",
			`--end=${END}`,
			SMALL,
		]);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain(slug);
		expect(refused.err).toMatch(/--force/);
		expect(await count("select count(*) as n from sites where is_demo")).toBe(
			0,
		);
		const forced = await run(url, [
			"seed",
			"--seed",
			"guard",
			`--end=${END}`,
			SMALL,
			"--force",
		]);
		expect(forced.code, forced.all).toBe(0);
		expect(forced.out).toMatch(
			/1 site\(s\) that are not demo sites were written into/,
		);
		await run(url, ["reset"]);
		expect(
			await count("select count(*) as n from sites where id = $1", [id]),
		).toBe(1);
	});

	it("refuses to reset a database that is not migrated, and changes nothing", async () => {
		const bare = await createScratch(
			inject("adminUrl"),
			inject("scratchPrefix"),
		);
		try {
			const result = await run(bare.url, ["reset"]);
			expect(result.code).toBe(1);
			expect(result.err).toMatch(/not migrated/);
			const tables = await bare.pool.query(
				"select count(*)::int as n from information_schema.tables where table_schema = 'public'",
			);
			expect(tables.rows[0].n).toBe(0);
		} finally {
			await bare.dispose();
		}
	});

	it("says it could not reach a database that is not there, and does not show the address", async () => {
		// Built at run time. A password written out here would look like a leak.
		const password = randomBytes(9).toString("hex");
		const url = `postgres://nobody:${password}@127.0.0.1:1/missing_test`;
		const result = await run(url, ["seed", `--end=${END}`]);
		expect(result.code).toBe(1);
		expect(result.all).not.toContain(password);
		expect(result.err).toMatch(/Could not reach or migrate/);
		const reset = await run(url, ["reset"]);
		expect(reset.code).toBe(1);
		expect(reset.all).not.toContain(password);
	});
});
