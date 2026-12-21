import { parseArgs } from "node:util";
import { MIN_REVENUE_TIME_MS } from "@folkstats/core";
import {
	loadMigrations,
	MigrationAheadError,
	requireCurrent,
	resolveMigrationsDirectory,
	runMigrations,
} from "../db/migrate.js";
import { MigrationFolderError } from "../db/migrations-check.js";
import { createPool } from "../db/pool.js";
import { describeError } from "../log.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PartitionStrayRowsError } from "../store/seed-store.js";
import { DAY_MS, DEFAULT_SEED, WINDOW_DAYS, windowStart } from "./plan.js";
import { MIN_TARGET_EVENTS, scaleForTarget } from "./scale.js";
import { resetDemo, SeedRefusedError, seedDemo } from "./seed.js";

/**
 * The two development commands of the demo data (#19), `pnpm demo:seed` and
 * `pnpm demo:reset`. They are tools for development and tests and have no
 * route, no product command and no config entry.
 *
 * The database address is read from METRICS_DATABASE_URL, the variable the
 * server reads, and never from an argument. It is never printed, and neither
 * is an argument that was not understood, because a person may have typed a
 * secret there. The commands print counts and never the content of a row.
 */

export interface CliIo {
	out(line: string): void;
	err(line: string): void;
}

export interface CliDeps {
	/** Only the default end date reads it. */
	now(): Date;
	elapsedMs(): number;
	peakMemoryMb(): number;
}

/** The earliest `--end`, the floor of a revenue time and the 90 days of the window. */
const EARLIEST_END = new Date(MIN_REVENUE_TIME_MS + WINDOW_DAYS * DAY_MS)
	.toISOString()
	.slice(0, 10);

const USAGE = [
	"Usage",
	"  pnpm demo:seed  [--seed TEXT] [--end YYYY-MM-DD] [--scale N | --events N] [--force]",
	"  pnpm demo:reset",
	"",
	"The database is named by METRICS_DATABASE_URL in the environment. It is never taken from an argument.",
	"",
	"  seed     Migrates the database, then writes 24 demo sites with 90 days of traffic.",
	"           It refuses when a site it needs exists, is not a demo site and holds events,",
	"           when a slug is taken by a site that is not a demo site, and when a host name",
	"           belongs to another site. Run it again only after a reset.",
	"  reset    Deletes the demo sites and every row that belongs to them, in one transaction,",
	"           and nothing else. It takes no options.",
	"",
	'  --seed TEXT        One seed makes one dataset. Default "' +
		DEFAULT_SEED +
		'".',
	`  --end YYYY-MM-DD   The day after the last day of traffic, at 00:00 UTC. Default today. ${EARLIEST_END} or later.`,
	"  --scale N          A multiple of the default amount of traffic. 1 is the default.",
	"  --events N         About this many events instead, at least " +
		MIN_TARGET_EVENTS +
		".",
	"  --force            Write into an existing site that is not a demo site instead of",
	"                     refusing. A reset never removes what this wrote.",
].join("\n");

const MAX_SCALE = 100_000;
const MAX_EVENTS = 10_000_000_000;

class UsageError extends Error {}

function parseDay(text: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
	if (match !== null) {
		const [y, m, d] = [
			Number(match[1]),
			Number(match[2]) - 1,
			Number(match[3]),
		];
		const date = new Date(Date.UTC(y, m, d));
		if (
			date.getUTCFullYear() === y &&
			date.getUTCMonth() === m &&
			date.getUTCDate() === d
		) {
			return date;
		}
	}
	throw new UsageError("--end must be a real day written YYYY-MM-DD.");
}

function databaseUrl(env: Record<string, string | undefined>): string | null {
	const value = env.METRICS_DATABASE_URL;
	if (value === undefined || value === "") return null;
	try {
		const url = new URL(value);
		if (
			(url.protocol === "postgres:" || url.protocol === "postgresql:") &&
			url.hostname !== ""
		) {
			return value;
		}
	} catch {
		// Not a URL.
	}
	return "malformed";
}

const defaultDeps = (): CliDeps => {
	const started = performance.now();
	return {
		now: () => new Date(),
		elapsedMs: () => performance.now() - started,
		// `maxRSS` is in kilobytes on Linux.
		peakMemoryMb: () => process.resourceUsage().maxRSS / 1024,
	};
};

const number = (text: string) =>
	text.trim() === "" ? Number.NaN : Number(text);

export async function runCli(
	argv: string[],
	env: Record<string, string | undefined>,
	io: CliIo,
	given: Partial<CliDeps> = {},
): Promise<number> {
	const deps = { ...defaultDeps(), ...given };
	const usage = (message: string) => {
		io.err(message);
		io.err(
			"Usage. pnpm demo:seed [options] or pnpm demo:reset. Run with --help for the options.",
		);
		return 2;
	};

	let command: string | undefined;
	let values: Record<string, string | boolean | undefined>;
	try {
		const parsed = parseArgs({
			args: argv,
			allowPositionals: true,
			options: {
				seed: { type: "string" },
				end: { type: "string" },
				scale: { type: "string" },
				events: { type: "string" },
				force: { type: "boolean" },
				help: { type: "boolean" },
			},
		});
		if (parsed.positionals.length > 1) {
			return usage("Too many arguments.");
		}
		command = parsed.positionals[0];
		values = parsed.values;
	} catch {
		// The message of the parser names the argument it did not understand.
		return usage("An argument was not understood.");
	}
	if (values.help === true) {
		io.out(USAGE);
		return 0;
	}
	if (command !== "seed" && command !== "reset") {
		return usage("Name a command, seed or reset.");
	}
	if (
		command === "reset" &&
		Object.values(values).some((v) => v !== undefined)
	) {
		return usage("reset takes no options.");
	}

	// Check every argument before the database is looked at.
	let seed = DEFAULT_SEED;
	let endDate = new Date(0);
	let scale = 1;
	let events: number | null = null;
	try {
		if (command === "seed") {
			if (values.seed !== undefined) {
				if (values.seed === "" || String(values.seed).length > 100) {
					throw new UsageError("--seed must be 1 to 100 characters.");
				}
				seed = String(values.seed);
			}
			if (values.scale !== undefined && values.events !== undefined) {
				throw new UsageError("Give --scale or --events, not both.");
			}
			if (values.scale !== undefined) {
				scale = number(String(values.scale));
				if (!(scale > 0 && scale <= MAX_SCALE)) {
					throw new UsageError(
						`--scale must be a number above 0 and at most ${MAX_SCALE}.`,
					);
				}
			}
			if (values.events !== undefined) {
				events = number(String(values.events));
				if (
					!Number.isInteger(events) ||
					events < MIN_TARGET_EVENTS ||
					events > MAX_EVENTS
				) {
					throw new UsageError(
						`--events must be a whole number from ${MIN_TARGET_EVENTS} up.`,
					);
				}
			}
			endDate =
				values.end === undefined
					? (() => {
							const now = deps.now();
							return new Date(now.getTime() - (now.getTime() % DAY_MS));
						})()
					: parseDay(String(values.end));
			// The demo money is dated inside the window, and a revenue time
			// before 2000-01-01 is refused by the table (#14), so a window that
			// starts earlier would fail partway through a seed.
			if (windowStart(endDate).getTime() < MIN_REVENUE_TIME_MS) {
				throw new UsageError(
					`--end must be ${EARLIEST_END} or later, so the ${WINDOW_DAYS} days of the window start on or after 2000-01-01.`,
				);
			}
		}
	} catch (error) {
		if (error instanceof UsageError) return usage(error.message);
		throw error;
	}

	const url = databaseUrl(env);
	if (url === null) {
		io.err(
			"METRICS_DATABASE_URL is not set. It names the database and is read from the environment only.",
		);
		return 1;
	}
	if (url === "malformed") {
		io.err(
			"METRICS_DATABASE_URL is not a postgres:// or postgresql:// connection string.",
		);
		return 1;
	}

	const pool = createPool(url);
	try {
		if (command === "seed") {
			try {
				const applied = await runMigrations({
					pool,
					directory: resolveMigrationsDirectory(),
				});
				if (applied.length > 0)
					io.out(`Applied ${applied.length} migration(s) first.`);
			} catch (error) {
				if (
					error instanceof MigrationAheadError ||
					error instanceof MigrationFolderError
				) {
					io.err(error.message);
				} else {
					const { error_class, error_code } = describeError(error);
					io.err(
						`Could not reach or migrate the database named by METRICS_DATABASE_URL (${error_class}${error_code ? `, ${error_code}` : ""}).`,
					);
				}
				return 1;
			}
			const sites = new PgSiteStore(pool);
			const store = new PgEventStore(pool);
			if (events !== null) {
				scale = scaleForTarget({ seed, endDate }, events);
				io.out(`Target ${events} events, scale ${scale.toPrecision(6)}.`);
			}
			try {
				const summary = await seedDemo({
					sites,
					store,
					revenue: new PgRevenueStore(pool),
					seed,
					endDate,
					scale,
					force: values.force === true,
				});
				const last = new Date(endDate.getTime() - DAY_MS)
					.toISOString()
					.slice(0, 10);
				io.out(
					`Seeded demo data. Seed "${seed}", ${WINDOW_DAYS} days from ${windowStart(endDate).toISOString().slice(0, 10)} to ${last}.`,
				);
				io.out(
					`Sites ${summary.sites} (${summary.silentSites} silent, ${summary.emptySites} with no events), sessions ${summary.sessions}, events ${summary.events}.`,
				);
				io.out(
					`Revenue events ${summary.revenueEvents}, of them ${summary.revenueStates.attributed} attributed, ${summary.revenueStates.before_install} before install, ${summary.revenueStates.no_web_session} with no web session and ${summary.revenueStates.unattributed} unattributed.`,
				);
				io.out(
					`Linked sessions ${summary.links}, shared visitor ids ${summary.sharedVisitors}.`,
				);
				io.out(
					`Sessions by channel are ${Object.entries(summary.byChannel)
						.map(([c, n]) => `${c} ${n}`)
						.join(", ")}.`,
				);
				if (summary.writtenIntoExisting > 0) {
					io.out(
						`${summary.writtenIntoExisting} site(s) that are not demo sites were written into. A reset will not remove those rows.`,
					);
				}
				io.out(
					summary.partitionsMade.length > 0
						? `Partitions made for ${summary.partitionsMade.join(", ")}.`
						: "No partition had to be made.",
				);
				io.out(
					`Took ${(deps.elapsedMs() / 1000).toFixed(1)} s, peak memory ${Math.round(deps.peakMemoryMb())} MB.`,
				);
				return 0;
			} catch (error) {
				if (error instanceof SeedRefusedError) {
					for (const reason of error.reasons.slice(0, 6)) io.err(reason);
					if (error.reasons.length > 6)
						io.err(`And ${error.reasons.length - 6} more.`);
					io.err(
						"Nothing was written. Use --force only to write demo events into an existing site that is not a demo site, which a reset never removes.",
					);
					return 1;
				}
				if (error instanceof PartitionStrayRowsError) {
					io.err(error.message);
					return 1;
				}
				const { error_class, error_code } = describeError(error);
				io.err(
					`Seeding failed (${error_class}${error_code ? `, ${error_code}` : ""}). Some demo sites may have been written. Run pnpm demo:reset to remove them.`,
				);
				return 1;
			}
		}

		// reset. It does not migrate. A database without the mark has no demo sites.
		try {
			const marked = await pool.query(
				"select 1 from information_schema.columns where table_name = 'sites' and column_name = 'is_demo'",
			);
			if (marked.rowCount === 0) {
				io.err(
					"The database is not migrated to the version that marks demo sites, so it holds none. Nothing was changed.",
				);
				return 1;
			}
			await requireCurrent(pool, loadMigrations(resolveMigrationsDirectory()));
			const removed = await resetDemo(new PgEventStore(pool));
			io.out(
				removed.sites === 0
					? "There was no demo data to remove."
					: `Removed ${removed.sites} demo sites, ${removed.hostnames} host names, ${removed.sessions} sessions, ${removed.events} events and ${removed.revenueEvents} revenue events.`,
			);
			return 0;
		} catch (error) {
			const { error_class, error_code } = describeError(error);
			io.err(
				`Reset failed (${error_class}${error_code ? `, ${error_code}` : ""}). Nothing was removed.`,
			);
			return 1;
		}
	} finally {
		await pool.end().catch(() => {});
	}
}
