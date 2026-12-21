// The timing run of issue #52, started by hand with `pnpm timing:run`. It is
// not part of `pnpm verify` and no pipeline starts it, because it builds an
// image, seeds millions of events and needs minutes and several gigabytes.
//
//   pnpm timing:run [--funnel] [--events N] [--mark FILE] [--out FILE] [--slow-ms N]
//
// --funnel selects #87's saved funnel and warm mark with #52's seed and limits.
// It builds the stack under its own project name through the stack harness,
// sets the limits of the mark on the three running containers, seeds the demo
// data inside the server container, measures the requests of the mark over
// HTTP on loopback, restarts Postgres for the cold runs, records the plans of
// slow statements, prints a table and tears everything down in every outcome.
// An answer that is not 200 is kept with its status, the code of its error
// body and the lines of the server's log that name the request, because the
// stack is gone when the run ends and the result file is all that is left.
//
// Since #47 every request to /v1 needs the owner's session. Once the stack is
// up, the run claims it with the bootstrap token it generated, signs in, and
// sends the session's cookie and CSRF token with every request it measures,
// as the dashboard does. The mark is not changed for it.
//
// The free disk is measured on the disk the Docker daemon writes volumes to,
// before anything is built, after the build, after the seed and at the end
// (#281). It is always read inside the daemon, with df in a short-lived
// container of the stack's Postgres image on an anonymous volume, so Docker
// Desktop and a Linux host are measured the same way. A reading that fails
// before the build, after it or after the seed stops the run with exit 2, as
// too little space does. A reading that fails at the end, after the teardown,
// is printed as a warning and kept in the result, and the run keeps its
// verdict and its exit code.
//
// Exit 0 on a pass, 1 on a miss, 2 on a run that could not be made.
// Set MM_TIMING_PROJECT and METRICS_PORT to choose the project name and port.
// The database password is never printed, and psql reads nothing from an
// argument. Nothing here passes -f to compose.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this script does not run under turbo

import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
	buildAndStart,
	compose,
	imageTag,
	root,
	sh,
	tearDown,
	writeEnvFile,
} from "../stack/harness.mjs";
import { claimAndSignIn } from "../stack/owner.mjs";
import { CouldNotRun, containerStats, psql, setLimits } from "./containers.mjs";
import {
	analyzeReady,
	checkDisk,
	collectFailures,
	DISK_PROBE_IMAGE,
	endDateOf,
	failureOf,
	inTurns,
	logLinesFor,
	measureFreeDisk,
	PROBE_TIMEOUT_MS,
	parsePlans,
	summarize,
} from "./helpers.mjs";
import { judge } from "./judge.mjs";
import { buildRequests, funnelMark, windowDates } from "./requests.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
/** The default. `--slow-ms` lowers it to prove, at a small size, that plans are logged. */
const DEFAULT_SLOW_STATEMENT_MS = 200;
let SLOW_STATEMENT_MS = DEFAULT_SLOW_STATEMENT_MS;
/** The owner's cookie and CSRF token, set once the stack is claimed. Never printed. */
let ownerHeaders = {};
/** How long to wait for autovacuum to analyze, at most. The product does not force it. */
const ANALYZE_WAIT_MS = 4 * 60_000;

const log = (line) => console.log(line);

function parseCli() {
	try {
		const { values } = parseArgs({
			options: {
				funnel: { type: "boolean" },
				events: { type: "string" },
				mark: { type: "string" },
				out: { type: "string" },
				"slow-ms": { type: "string" },
			},
			strict: true,
		});
		return values;
	} catch {
		throw new CouldNotRun(
			"Usage. pnpm timing:run [--funnel] [--events N] [--mark FILE] [--out FILE] [--slow-ms N]",
		);
	}
}

/** Runs a docker command with a time limit, keeping stderr apart so its error can be named. */
function runProbe(command, args, timeout = PROBE_TIMEOUT_MS) {
	const result = spawnSync(command, args, { encoding: "utf8", timeout });
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		timedOut: result.error?.code === "ETIMEDOUT",
	};
}

/**
 * The free bytes of the disk the Docker daemon writes volumes to, read inside
 * the daemon, and whether this point of the run could read it. A reading that
 * fails throws (#281).
 */
function freeDisk(disk, point) {
	const read = measureFreeDisk(runProbe);
	disk.measured_by[point] = read.ok ? "daemon" : "daemon, failed";
	if (!read.ok) throw new CouldNotRun(read.message);
	return read.bytes;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();

function seed(project, envFile, mark, events, end) {
	const started = performance.now();
	const run = compose(
		project,
		envFile,
		"exec",
		"-T",
		"server",
		"node",
		"dist/demo/main.js",
		"seed",
		"--seed",
		mark.data.seed,
		"--end",
		end,
		"--events",
		String(events),
	);
	const seconds = (performance.now() - started) / 1000;
	if (run.status !== 0) {
		throw new CouldNotRun(`The demo seed failed\n${run.out.slice(-1500)}`);
	}
	return { seconds, output: run.stdout.trim().split("\n") };
}

function databaseSize(project, envFile) {
	// The event tables are never named in SQL outside the store, so this reads
	// every table's size and adds up the ones whose names start with `events`.
	const tables = psql(
		project,
		envFile,
		"select relname, pg_total_relation_size(oid) from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace",
	)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("|"));
	const sum = (keep) =>
		tables
			.filter(([name]) => keep(name))
			.reduce((total, [, bytes]) => total + Number(bytes), 0);
	return {
		database_bytes: Number(
			psql(project, envFile, "select pg_database_size(current_database())"),
		),
		event_tables_bytes: sum((name) => /^events(_|$)/.test(name)),
		sessions_bytes: sum((name) => name === "sessions"),
	};
}

/**
 * The planner's row estimates, read after autovacuum had its time. A table
 * that was never analyzed shows -1. A partitioned parent that autovacuum never
 * analyzes shows -1 too, which is the kind of thing this run exists to find.
 */
function rowEstimates(project, envFile) {
	return psql(
		project,
		envFile,
		"select relname, reltuples::bigint from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') order by relname",
	)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("|"))
		.map(([name, rows]) => ({ name, rows: Number(rows) }));
}

/** Waits, for a bounded time, for autovacuum to analyze. It never runs analyze itself. */
async function settleStatistics(project, envFile) {
	const read = () =>
		psql(
			project,
			envFile,
			"select relname, n_live_tup, (last_analyze is not null or last_autoanalyze is not null), n_mod_since_analyze " +
				"from pg_stat_user_tables where n_live_tup > 0 or n_mod_since_analyze > 0 order by relname",
		)
			.split("\n")
			.filter(Boolean)
			.map((line) => {
				const [name, live, analyzed, mods] = line.split("|");
				return {
					name,
					live: Number(live),
					analyzed: analyzed === "t",
					mods: Number(mods),
				};
			});
	const started = Date.now();
	let tables = read();
	let state = analyzeReady(tables);
	while (!state.ready && Date.now() - started < ANALYZE_WAIT_MS) {
		await sleep(10_000);
		tables = read();
		state = analyzeReady(tables);
	}
	return {
		method: "waited for autovacuum, never forced",
		waited_seconds: Math.round((Date.now() - started) / 1000),
		autovacuum_analyzed_everything_it_would: state.ready,
		still_waiting_for: state.waiting,
		tables,
		row_estimates: rowEstimates(project, envFile),
	};
}

async function ask(origin, request) {
	const started = performance.now();
	try {
		const response = await fetch(`${origin}${request.path}`, {
			method: request.method,
			headers: {
				...ownerHeaders,
				...(request.body === undefined
					? {}
					: { "content-type": "application/json" }),
			},
			body:
				request.body === undefined ? undefined : JSON.stringify(request.body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const text = await response.text();
		return {
			ms: performance.now() - started,
			status: response.status,
			text,
			failure: failureOf(
				response.status,
				text,
				response.headers.get("x-request-id"),
			),
		};
	} catch {
		return {
			ms: performance.now() - started,
			status: 0,
			text: "",
			failure: failureOf(0, "", null),
		};
	}
}

/** One run of a line. A group is timed as one wall time, with the page's order and concurrency. */
async function runLine(origin, line) {
	if (line.kind === "single") {
		const { ms, status, failure } = await ask(origin, line.request);
		return { ms, status, failures: failure ? [failure] : [] };
	}
	const started = performance.now();
	const first = await ask(origin, line.first);
	const rest = await inTurns(
		line.turns.limit,
		line.turns.requests.map((request) => () => ask(origin, request)),
	);
	const statuses = [first, ...rest].map((one) => one.status);
	return {
		ms: performance.now() - started,
		status: statuses.find((status) => status !== 200) ?? 200,
		statuses,
		failures: [first, ...rest].flatMap((one) =>
			one.failure ? [one.failure] : [],
		),
	};
}

/**
 * Every answer that was not 200, with the lines of the server's log that
 * name its request. Read while the stack is still up.
 */
function notOk(project, envFile, phases) {
	const kept = collectFailures(phases);
	if (kept.length === 0) return kept;
	const logs = compose(project, envFile, "logs", "--no-log-prefix", "server");
	const ids = [...new Set(kept.flatMap((one) => one.request_id ?? []))];
	return collectFailures(phases, logLinesFor(logs.stdout, ids));
}

/** The exact Postgres of the run, and the settings the compose file gives it. */
function postgresFacts(project, envFile) {
	const settings = psql(
		project,
		envFile,
		"select name, current_setting(name) from pg_settings where name in " +
			"('shared_buffers', 'work_mem', 'max_parallel_workers_per_gather', 'autovacuum_vacuum_insert_scale_factor', 'autovacuum_vacuum_insert_threshold', 'autovacuum_naptime') order by name",
	)
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split("|"));
	return {
		version: psql(project, envFile, "select version()"),
		settings: Object.fromEntries(settings),
	};
}

async function waitHealthy(project, envFile) {
	const up = compose(
		project,
		envFile,
		"up",
		"-d",
		"--wait",
		"--no-build",
		"--wait-timeout",
		"240",
	);
	if (up.status !== 0) {
		throw new CouldNotRun(
			`The stack did not become healthy\n${up.out.slice(-800)}`,
		);
	}
}

async function restartPostgres(project, envFile, origin) {
	const restarted = compose(project, envFile, "restart", "postgres");
	if (restarted.status !== 0) {
		throw new CouldNotRun(
			`Could not restart Postgres\n${restarted.out.slice(-600)}`,
		);
	}
	await waitHealthy(project, envFile);
	// The server's pool replaces its dead connections on a cheap read. It is not a timed one.
	for (let i = 0; i < 6; i++) {
		await ask(origin, { method: "GET", path: "/v1/sites?limit=1" });
	}
}

/**
 * The busiest site by events over the seeded window, found through the query
 * API with one totals request for each site, and its time zone. A channel it
 * has is read from its first breakdown.
 */
async function chooseSite(origin, mark, end) {
	const list = await ask(origin, {
		method: "GET",
		path: "/v1/sites?limit=500",
	});
	const sites = JSON.parse(list.text).sites;
	const { from, to } = windowDates(end, mark.data.days);
	const counts = [];
	for (const site of sites) {
		const totals = await ask(origin, {
			method: "POST",
			path: `/v1/sites/${site.id}/query/totals`,
			body: {
				range: { from, to },
				metrics: ["events"],
				filters: [],
				compare: false,
			},
		});
		const events = JSON.parse(totals.text).metrics?.events;
		if (totals.status !== 200 || !Number.isSafeInteger(events))
			throw new CouldNotRun("Could not compare event counts across sites.");
		counts.push({ site, events });
	}
	const total = counts.reduce((sum, one) => sum + one.events, 0);
	const busiest = counts.reduce((a, b) => (b.events > a.events ? b : a));
	const channels = await ask(origin, {
		method: "POST",
		path: `/v1/sites/${busiest.site.id}/query/breakdown`,
		body: {
			range: { from, to },
			metrics: ["visitors"],
			filters: [],
			dimension: "channel",
			limit: 10,
			offset: 0,
		},
	});
	const channel = JSON.parse(channels.text).rows?.find(
		(row) => row.value !== null,
	)?.value;
	if (typeof channel !== "string") {
		throw new CouldNotRun("The busiest site has no channel to filter on.");
	}
	return {
		site_id: busiest.site.id,
		slug: busiest.site.slug,
		time_zone: busiest.site.time_zone,
		events: busiest.events,
		share_of_all_events: total === 0 ? 0 : busiest.events / total,
		total_events_in_window: total,
		sites_counted: counts.length,
		from,
		to,
		filter_channel: channel,
	};
}

const autoExplainSettings = () => [
	["session_preload_libraries", "auto_explain"],
	["auto_explain.log_min_duration", `${SLOW_STATEMENT_MS}ms`],
	["auto_explain.log_analyze", "on"],
	["auto_explain.log_buffers", "on"],
	["auto_explain.log_format", "text"],
];

/**
 * The extra pass. auto_explain is switched on for it and off again after it,
 * so logging plans never slows the timed runs. Each request runs twice. The
 * first run follows a restart, so it reads with empty Postgres buffers. The
 * second is warm.
 */
async function recordPlans(project, envFile, origin, requests) {
	try {
		psql(project, envFile, "load 'auto_explain'");
	} catch {
		return {
			status: "unavailable",
			why: "load 'auto_explain' failed in the Postgres container, so no plans were recorded.",
			plans: [],
		};
	}
	try {
		for (const [name, value] of autoExplainSettings()) {
			psql(project, envFile, `alter system set ${name} = '${value}'`);
		}
		await restartPostgres(project, envFile, origin);
		const windows = [];
		for (const pass of ["after restart", "warm"]) {
			for (const line of requests) {
				const start = Date.now();
				await runLine(origin, line);
				windows.push({ name: line.name, pass, start, end: Date.now() });
			}
		}
		await sleep(500);
		const logs = compose(
			project,
			envFile,
			"logs",
			"--no-log-prefix",
			"postgres",
		);
		const found = parsePlans(logs.stdout).filter(
			(plan) => plan.duration_ms >= SLOW_STATEMENT_MS,
		);
		const plans = found.map((plan) => {
			const window =
				windows.find(
					(one) => plan.at_ms >= one.start && plan.at_ms <= one.end,
				) ??
				windows.find(
					(one) =>
						plan.at_ms >= one.start - 1000 && plan.at_ms <= one.end + 1000,
				);
			return {
				request: window?.name ?? null,
				pass: window?.pass ?? null,
				duration_ms: plan.duration_ms,
				text: plan.text.slice(
					0,
					requests[0]?.name === "funnel" ? 80_000 : 20_000,
				),
			};
		});
		return {
			status: "recorded",
			threshold_ms: SLOW_STATEMENT_MS,
			how: "auto_explain with analyze and buffers, on for a separate pass after the timed runs",
			statements_over_threshold: plans.length,
			plans,
		};
	} finally {
		// Off again, for any session that opens from now on.
		for (const [name] of autoExplainSettings()) {
			try {
				psql(project, envFile, `alter system reset ${name}`);
			} catch {
				// The stack is removed next. Nothing outlives it.
			}
		}
		try {
			psql(project, envFile, "select pg_reload_conf()");
		} catch {
			// Same.
		}
	}
}

async function main() {
	const options = parseCli();
	if (options.funnel && options.mark)
		throw new CouldNotRun("--funnel uses the fixed mark of #87.");
	const markFile =
		options.mark ?? new URL("./mark.json", import.meta.url).pathname;
	const baseMark = JSON.parse(readFileSync(markFile, "utf8"));
	const events =
		options.events === undefined
			? baseMark.data.events
			: Number(options.events);
	if (!Number.isInteger(events) || events < 5000) {
		throw new CouldNotRun("--events must be a whole number from 5000 up.");
	}
	if (options["slow-ms"] !== undefined) {
		SLOW_STATEMENT_MS = Number(options["slow-ms"]);
		if (!(SLOW_STATEMENT_MS > 0))
			throw new CouldNotRun("--slow-ms must be above 0.");
	}
	const project = process.env.MM_TIMING_PROJECT ?? "mm-timing";
	const port = process.env.METRICS_PORT ?? "3461";
	const end = endDateOf(new Date());
	const origin = `http://127.0.0.1:${port}`;
	const mark = options.funnel ? { ...baseMark, ...funnelMark } : baseMark;
	const outFile =
		options.out ??
		join(
			root,
			"test-results",
			"timing",
			`timing-${nowIso().replace(/[:.]/g, "-")}.json`,
		);
	imageTag(project);

	// Thirty seconds, so a daemon that does not answer stops the run.
	const version = runProbe(
		"docker",
		["version", "--format", "{{.Server.Version}}"],
		30_000,
	);
	if (version.timedOut || version.status !== 0) {
		throw new CouldNotRun(
			`Docker is not available.${version.timedOut ? " It did not answer within 30 s." : ""}`,
		);
	}
	const diskResult = { probe_image: DISK_PROBE_IMAGE, measured_by: {} };
	log(
		`Measuring the free disk inside the Docker daemon, with df in a short-lived ${DISK_PROBE_IMAGE} container.`,
	);
	const diskBefore = freeDisk(diskResult, "before");
	const disk = checkDisk(events, diskBefore);
	log(disk.message);
	if (!disk.enough) throw new CouldNotRun("Not enough free disk space.");

	const dir = mkdtempSync(join(tmpdir(), "mm-timing-"));
	const envFile = join(dir, "env");
	const result = {
		started_at: nowIso(),
		events_requested: events,
		seed_end_date: end,
		seed_note:
			"The seed ends with the day of the run, so it holds events later today than the time of the run.",
		mark_file_is_default: options.mark === undefined,
		mark,
		project,
		commit: sh("git", ["rev-parse", "HEAD"]).stdout.trim(),
		machine: {
			cpus: cpus().length,
			memory_bytes: totalmem(),
			docker_server: version.stdout.trim(),
			kernel: sh("uname", ["-sr"]).stdout.trim(),
		},
		disk: {
			...diskResult,
			free_before_bytes: diskBefore,
			need_bytes: disk.need,
		},
	};
	let removed = "nothing had been started";
	// A run that is cut short by a signal still removes what it started. The
	// handler runs between the blocking commands, never inside one.
	const onSignal = (signal) => {
		try {
			if (removed !== "nothing had been started") tearDown(project, envFile);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			console.log(`Cut short by ${signal}. Removed: ${removed}.`);
			process.exit(2);
		}
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		const secrets = writeEnvFile(envFile, [
			`METRICS_PORT=${port}`,
			`METRICS_IMAGE=${imageTag(project)}`,
			`METRICS_COMMIT=${result.commit}`,
		]);
		log(`Building and starting the stack as project ${project}.`);
		removed = "the stack, its volumes and its image";
		const built = performance.now();
		buildAndStart(project, envFile);
		result.build_and_start_seconds = (performance.now() - built) / 1000;
		// The owner, made at run time, claims the stack and signs in (#47).
		ownerHeaders = (
			await claimAndSignIn(origin, secrets.METRICS_BOOTSTRAP_TOKEN)
		).headers;
		log("The stack is claimed and the run is signed in.");
		result.disk.free_after_build_bytes = freeDisk(result.disk, "after_build");

		result.limits_read_back = setLimits(project, envFile, mark);
		log("Limits applied and read back.");
		result.postgres = postgresFacts(project, envFile);
		log(result.postgres.version);

		log(`Seeding about ${events} events.`);
		result.seed = seed(project, envFile, mark, events, end);
		log(`Seed took ${result.seed.seconds.toFixed(1)} s.`);
		result.size_on_disk = databaseSize(project, envFile);
		result.disk.free_after_seed_bytes = freeDisk(result.disk, "after_seed");

		log("Waiting for autovacuum to analyze, without forcing it.");
		result.statistics = await settleStatistics(project, envFile);

		result.site = await chooseSite(origin, mark, end);
		const { lines, recorded, setup, check } = buildRequests({
			funnel: options.funnel,
			siteId: result.site.site_id,
			from: result.site.from,
			to: result.site.to,
			filterChannel: result.site.filter_channel,
		});
		if (setup) {
			const created = await ask(origin, setup);
			if (created.status !== 201)
				throw new CouldNotRun("Could not save the benchmark funnel.");
			result.funnel = {
				definition: setup.body,
				range: lines[0].request.body.range,
			};
		}
		// The live count and the summary must read something, or those two lines measure nothing.
		const live = JSON.parse(
			(
				await ask(origin, {
					method: "GET",
					path: `/v1/sites/${result.site.site_id}/query/live`,
				})
			).text,
		);
		const summary = JSON.parse(
			(await ask(origin, { method: "GET", path: "/v1/sites/summary" })).text,
		);
		result.sanity = {
			live_visitors_busiest_site: live.visitors ?? live.count ?? live,
			summary_pageviews_last_24h: summary.totals?.pageviews,
			summary_visitors_busiest_site_last_24h: summary.sites?.find(
				(one) => one.id === result.site.site_id,
			)?.last_24h?.visitors,
		};
		log(`Sanity ${JSON.stringify(result.sanity)}`);
		log(
			`Busiest site holds ${result.site.events} of ${result.site.total_events_in_window} events, time zone ${result.site.time_zone}.`,
		);

		// Warm first, as the mark defines it. The cold runs follow a restart.
		const warm = {};
		for (const line of [...lines, ...recorded]) {
			for (let i = 0; i < mark.runs.warm_up; i++) {
				if (!check) {
					await runLine(origin, line);
					continue;
				}
				const response = await ask(origin, line.request);
				const actors =
					response.status === 200 ? check(JSON.parse(response.text)) : null;
				if (!actors)
					throw new CouldNotRun(
						"The funnel warm-up did not return eight ordered counts with progression.",
					);
				result.funnel.actors = actors;
			}
			if (check) log(`Warm-up step counts ${result.funnel.actors.join(", ")}`);
			warm[line.name] = [];
			for (let i = 0; i < mark.runs.counted; i++) {
				warm[line.name].push(await runLine(origin, line));
			}
			log(`Warm runs of ${line.name} done.`);
		}
		result.container_stats_after_warm = containerStats(project, envFile);

		log("Restarting Postgres for the cold runs.");
		await restartPostgres(project, envFile, origin);
		const cold = {};
		for (const line of lines) cold[line.name] = await runLine(origin, line);
		result.cold_note =
			"Postgres was restarted, so its own buffers were empty. The host's file cache was not emptied, because that needs privileges this process does not have. The cold run of each request follows the cold runs of the requests before it in the list.";

		// Before the extra pass, so the log holds the timed runs and nothing else.
		result.not_200 = notOk(project, envFile, { warm, cold });

		result.plans = await recordPlans(project, envFile, origin, [
			...lines,
			...recorded,
		]);

		const results = {
			warm: Object.fromEntries(
				Object.entries(warm).map(([name, runs]) => [
					name,
					runs.map(({ ms, status }) => ({ ms, status })),
				]),
			),
			cold: Object.fromEntries(
				Object.entries(cold).map(([name, run]) => [
					name,
					{ ms: run.ms, status: run.status },
				]),
			),
		};
		result.raw = { ...results, cold_statuses: cold };
		result.report = judge(mark, results);
		result.ended_at = nowIso();
		return result;
	} finally {
		try {
			if (removed !== "nothing had been started") tearDown(project, envFile);
		} catch {
			removed = `${removed}, but the teardown reported an error`;
		}
		rmSync(dir, { recursive: true, force: true });
		result.removed = removed;
		finish.result = result;
		finish.outFile = outFile;
		// Kept, not thrown. It comes after the teardown and decides nothing, so a
		// finished run prints it as a warning and keeps its verdict, and a run
		// that had already failed keeps its own error.
		try {
			result.disk.free_at_end_bytes = freeDisk(result.disk, "at_end");
		} catch (error) {
			result.disk.at_end_error = error.message;
		}
	}
}

const finish = { result: null, outFile: null };

function write() {
	const { result, outFile } = finish;
	if (!result || !outFile) return;
	mkdirSync(dirname(outFile), { recursive: true });
	writeFileSync(outFile, `${JSON.stringify(result, null, "\t")}\n`);
	log(`Result written to ${outFile}`);
}

let code = 2;
try {
	const result = await main();
	write();
	const summary = summarize(result, SLOW_STATEMENT_MS);
	for (const line of summary.lines) log(line);
	code = summary.code;
} catch (error) {
	write();
	if (finish.result) log(`Removed: ${finish.result.removed}.`);
	log(
		error instanceof CouldNotRun
			? error.message
			: `The run failed. ${String(error.message).slice(0, 800)}`,
	);
	code = 2;
}
process.exit(code);
