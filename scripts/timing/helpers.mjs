// Pure helpers of the timing run. No Docker, no network, no clock.

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

/**
 * What a run of this size needs on disk, in bytes. 900 bytes an event and
 * 1.5 GB. Measured 2026-12-08 with the indexes of migration 0011: 3.5 GB for
 * 5.1 million events, about 690 bytes an event, and the rest is room for the
 * write-ahead log and the image.
 */
export function diskNeed(events) {
	return events * 900 + 1.5e9;
}

export function checkDisk(events, freeBytes) {
	const need = diskNeed(events);
	const enough = freeBytes >= need;
	return {
		enough,
		need,
		free: freeBytes,
		message: `Free disk space ${gb(freeBytes)}, needed for ${events} events ${gb(need)} (900 bytes an event plus 1.5 GB).${enough ? "" : " Not enough, so nothing was started."}`,
	};
}

/**
 * The image that measures the disk inside the Docker daemon. It is the stack's
 * own Postgres image (a test holds it to `docker-compose.yml`), which the
 * teardown leaves in place, so the probe pulls nothing the run does not use.
 */
export const DISK_PROBE_IMAGE = "postgres:19-alpine";

/**
 * How long the probe may take, in milliseconds. Five minutes, so a first pull
 * of the image (312 MB unpacked, measured 2026-12-11) fits on a link of a few
 * megabits a second. A probe that takes longer than that is stuck.
 */
export const PROBE_TIMEOUT_MS = 300_000;

/** Where the probe mounts its anonymous volume in the container. */
const PROBE_MOUNT = "/mm-disk";

/**
 * The bytes available in the output of `df -Pk` on one path, or null when the
 * output is not that. GNU, BSD and BusyBox df print a header whose second
 * column is `1024-blocks`, and then one line of a file system, its blocks,
 * used, available, capacity and mount point. A header in other units or in
 * another language is not read. The file system and the mount point may hold
 * spaces, so the line is read around its three numbers and the percentage that
 * follows them. A negative figure available (GNU df on a disk past its
 * reserved blocks) is no free space at all.
 */
export function parseDfAvailable(text) {
	const lines = String(text)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	if (lines.length !== 2) return null;
	const header = lines[0].split(/\s+/);
	if (header[0] !== "Filesystem" || !header[1]?.startsWith("1024-")) {
		return null;
	}
	const match = /\s(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)%\s/.exec(` ${lines[1]} `);
	if (!match) return null;
	return Math.max(0, Number(match[3])) * 1024;
}

/**
 * The arguments of `docker` that run df in a short-lived container on an
 * anonymous volume. The daemon makes that volume in its own volume folder,
 * where the stack's database volume goes, and `--rm` removes both. `LC_ALL=C`
 * keeps the header of df in English whatever the image's locale. `--init`
 * runs df under an init process, because as PID 1 df would ignore the SIGTERM
 * that ends a probe past its time.
 */
export function diskProbeArgs() {
	return [
		"run",
		"--rm",
		"--init",
		"--pull",
		"missing",
		"--network",
		"none",
		"--env",
		"LC_ALL=C",
		"--entrypoint",
		"df",
		"--volume",
		PROBE_MOUNT,
		DISK_PROBE_IMAGE,
		"-Pk",
		PROBE_MOUNT,
	];
}

/** The lines Docker prints while it pulls an image, which say nothing of an error. */
const PULL_LINE =
	/^(Unable to find image |[\w.-]+: Pulling from |[0-9a-f]{12}: |Digest: |Status: )/;

/**
 * The first line of what Docker or df printed on stderr that is not a line of
 * a pull, or null. It is Docker's own text. The user part of a daemon address
 * such as `ssh://user@host` is hidden, and the line is cut at 300 characters.
 */
export function dockerErrorLine(stderr) {
	const line = String(stderr ?? "")
		.split("\n")
		.map((one) => one.trim())
		.find((one) => one !== "" && !PULL_LINE.test(one));
	if (line === undefined) return null;
	return line.replace(/:\/\/[^@/\s]+@/g, "://…@").slice(0, 300);
}

/**
 * Measures the free disk the Docker daemon writes volumes to, with
 * `run(command, args)` returning `{ status, stdout, stderr, timedOut }`.
 * Answers `{ ok: true, bytes }`, or `{ ok: false, message }` when it could not
 * see.
 */
export function measureFreeDisk(run) {
	const answer = run("docker", diskProbeArgs());
	const fail = (why) => ({
		ok: false,
		message: `Could not read the free disk space. df in a short-lived ${DISK_PROBE_IMAGE} container on the Docker daemon ${why}.`,
	});
	if (answer.timedOut) {
		return fail(`timed out after ${PROBE_TIMEOUT_MS / 1000} s`);
	}
	if (answer.status === null || answer.status === undefined) {
		return fail("could not be started");
	}
	if (answer.status !== 0) {
		const said = dockerErrorLine(answer.stderr);
		return fail(
			`exited ${answer.status}${said === null ? "" : `, and Docker said "${said}"`}`,
		);
	}
	const bytes = parseDfAvailable(answer.stdout);
	if (bytes === null) {
		return fail("printed something that is not the output of df -P");
	}
	return { ok: true, bytes };
}

/**
 * Reads the plans that auto_explain wrote into Postgres's log. A plan starts
 * on a line `<time> UTC [<pid>] LOG:  duration: <n> ms  plan:` and runs until
 * the next line that starts with a time. Other lines are not plans.
 */
export function parsePlans(logText) {
	const start = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+) \w+ \[\d+\] /;
	const head =
		/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+) \w+ \[\d+\] LOG:\s+duration: ([\d.]+) ms\s+plan:/;
	const plans = [];
	let current = null;
	for (const line of logText.split("\n")) {
		const match = head.exec(line);
		if (match) {
			current = {
				at_ms: Date.parse(`${match[1].replace(" ", "T")}Z`),
				duration_ms: Number(match[2]),
				text: "",
			};
			plans.push(current);
		} else if (start.test(line)) {
			current = null;
		} else if (current) {
			current.text += `${current.text === "" ? "" : "\n"}${line}`;
		}
	}
	return plans;
}

/**
 * What is kept of an answer that is not 200, or null for one that is. The
 * status, the code of the server's error body and the id the server gave the
 * request, from the body or else from the `x-request-id` header. The message
 * of the body is not kept. A request that got no answer has status 0.
 */
export function failureOf(status, text, requestIdHeader) {
	if (status === 200) return null;
	let code = null;
	let id = null;
	try {
		const error = JSON.parse(text)?.error;
		if (error && typeof error === "object") {
			if (typeof error.code === "string") code = error.code;
			if (typeof error.request_id === "string") id = error.request_id;
		}
	} catch {
		// Not the server's error body. The status and the header are what there is.
	}
	return {
		status,
		error_code: code,
		request_id: id ?? requestIdHeader ?? null,
	};
}

/**
 * Every answer of a run that was not 200, as a flat list. `phases` is
 * `{ warm: { name: [run, ...] }, cold: { name: run } }`, and a run holds the
 * `failures` of its requests, one for a single request and up to five for a
 * page load. `server_log` is filled from the lines found for each request.
 */
export function collectFailures(phases, linesById = {}) {
	const kept = [];
	for (const [phase, byName] of Object.entries(phases)) {
		for (const [name, runs] of Object.entries(byName)) {
			for (const [index, run] of [runs].flat().entries()) {
				for (const failure of run.failures ?? []) {
					kept.push({
						name,
						phase,
						run: index + 1,
						...failure,
						server_log:
							failure.request_id === null
								? []
								: (linesById[failure.request_id] ?? []),
					});
				}
			}
		}
	}
	return kept;
}

/** The most lines of the server's log kept for one request. */
const LOG_LINES_KEPT = 5;

/**
 * The lines of the server's log that name each of these request ids, at most
 * five for one request. The server's log lines hold no request data (see
 * `apps/server/src/log.ts`), so a line can be kept as it is.
 */
export function logLinesFor(logText, requestIds) {
	const lines = logText.split("\n");
	const found = {};
	for (const id of requestIds) {
		const needle = `"request_id":"${id}"`;
		found[id] = lines
			.filter((line) => line.includes(needle))
			.slice(0, LOG_LINES_KEPT);
	}
	return found;
}

/** Runs the tasks in order of asking, at most `limit` at a time. Answers in the order given. */
export async function inTurns(limit, tasks) {
	const results = new Array(tasks.length);
	let next = 0;
	const worker = async () => {
		while (next < tasks.length) {
			const mine = next++;
			results[mine] = await tasks[mine]();
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, tasks.length) }, worker),
	);
	return results;
}

/**
 * Whether autovacuum has analyzed what it would analyze. `tables` is a list of
 * { name, live, analyzed, mods } from pg_stat_user_tables. Autovacuum analyzes
 * a table when the rows changed since the last analyze pass 50 plus a tenth of
 * its rows. A table below that line is one the product leaves without fresh
 * statistics, so it is not waited for.
 */
export function analyzeReady(tables) {
	const waiting = tables
		.filter((table) => table.mods > 50 + 0.1 * table.live)
		.map((table) => table.name);
	return { ready: waiting.length === 0, waiting };
}

const MISS = "MISS";

function cell(value) {
	return value === undefined ? "-" : String(Math.round(value));
}

/** The table of the run. One row for each line of the mark. */
export function formatTable(report) {
	const header = [
		"request",
		"limit_ms",
		"slowest",
		"median",
		"cold",
		"verdict",
	];
	const rows = report.lines.map((line) => {
		const cold = report.cold.find((entry) => entry.name === line.name);
		const verdict =
			line.verdict === "pass" &&
			(cold?.verdict === "pass" || cold?.verdict === "recorded")
				? "pass"
				: MISS;
		return [
			line.name,
			String(line.limit_ms),
			cell(line.slowest_ms),
			cell(line.median_ms),
			cell(cold?.ms),
			verdict,
		];
	});
	const widths = header.map((h, i) =>
		Math.max(h.length, ...rows.map((row) => row[i].length)),
	);
	const render = (row) =>
		row
			.map((c, i) => c.padEnd(widths[i]))
			.join("  ")
			.trimEnd();
	return [render(header), ...rows.map(render)].join("\n");
}

/** 0 on a pass, 1 on a miss. A run that could not be made exits 2 from the script. */
export function exitCodeFor(report) {
	return report.overall === "pass" ? 0 : 1;
}

/** The seed's end date for a run at `now`. The UTC date plus one day, as `YYYY-MM-DD`. */
export function endDateOf(now) {
	const day = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	return new Date(day + 86_400_000).toISOString().slice(0, 10);
}

function median(sorted) {
	const mid = sorted.length >> 1;
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function recordedRows(warm, names) {
	return names
		.filter((name) => warm[name])
		.map((name) => {
			const times = warm[name].map((run) => run.ms).sort((a, b) => a - b);
			const bad = warm[name].filter((run) => run.status !== 200).length;
			return `${name.padEnd(32)} slowest ${String(Math.round(times.at(-1))).padStart(6)} ms  median ${String(Math.round(median(times))).padStart(6)} ms${bad ? `  ${bad} not 200` : ""}`;
		});
}

/**
 * What a finished run prints, and its exit code. The code is the verdict's,
 * 0 on a pass and 1 on a miss. The reading of the free disk at the end comes
 * after the teardown and decides nothing, so when it failed the run says so in
 * a warning line and keeps its verdict (#281).
 */
export function summarize(result, slowStatementMs) {
	const lines = ["", formatTable(result.report)];
	for (const line of [...result.report.lines, ...result.report.cold]) {
		if (line.verdict === "miss") {
			lines.push(`MISS ${line.name}: ${line.reasons.join("; ")}`);
		}
	}
	lines.push("", "Recorded only, not part of the mark:");
	lines.push(
		recordedRows(
			result.raw.warm,
			Object.keys(result.raw.warm).filter((name) =>
				result.mark.recorded.includes(name),
			),
		).join("\n"),
	);
	lines.push(
		`Plans: ${result.plans.status}${result.plans.status === "recorded" ? `, ${result.plans.statements_over_threshold} statement(s) over ${slowStatementMs} ms` : `, ${result.plans.why}`}`,
	);
	lines.push(`Answers that were not 200: ${result.not_200.length}`);
	for (const one of result.not_200.slice(0, 20)) {
		lines.push(
			`  ${one.name}, ${one.phase} run ${one.run}: status ${one.status}, code ${one.error_code ?? "none"}, ${one.server_log.length} line(s) of the server's log kept`,
		);
	}
	lines.push(`Removed: ${result.removed}.`);
	if (result.disk?.at_end_error) {
		lines.push(
			`Warning. The free disk could not be read at the end, after the teardown, so the result has no figure for it. ${result.disk.at_end_error}`,
		);
	}
	lines.push(`Overall: ${result.report.overall.toUpperCase()}`);
	return { lines, code: exitCodeFor(result.report) };
}
