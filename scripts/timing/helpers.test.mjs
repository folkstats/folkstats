import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	analyzeReady,
	checkDisk,
	collectFailures,
	DISK_PROBE_IMAGE,
	diskNeed,
	diskProbeArgs,
	dockerErrorLine,
	endDateOf,
	exitCodeFor,
	failureOf,
	formatTable,
	inTurns,
	logLinesFor,
	measureFreeDisk,
	PROBE_TIMEOUT_MS,
	parseDfAvailable,
	parsePlans,
	summarize,
} from "./helpers.mjs";

describe("disk", () => {
	it("needs 900 bytes an event and 1.5 GB", () => {
		// 3.5 GB for 5.1 million events with the indexes of migration 0011,
		// which is about 690 bytes an event, and room beside it.
		expect(diskNeed(5_000_000)).toBe(5_000_000 * 900 + 1.5e9);
		expect(diskNeed(100_000)).toBe(100_000 * 900 + 1.5e9);
	});
	it("says no, with both numbers, when the free space is below the need", () => {
		const no = checkDisk(100_000, 1e9);
		expect(no.enough).toBe(false);
		expect(no.message).toContain("1.0 GB");
		expect(no.message).toContain("1.6 GB");
		expect(no.message).toContain("900 bytes an event");
		expect(checkDisk(100_000, 2e9).enough).toBe(true);
	});
	it("is not enough when free space equals the need minus one byte", () => {
		expect(checkDisk(1000, diskNeed(1000) - 1).enough).toBe(false);
		expect(checkDisk(1000, diskNeed(1000)).enough).toBe(true);
	});
});

// The output of `df -Pk` as three kinds of df print it, copied from real runs
// on 2026-12-11. GNU from debian:bookworm-slim, BSD from macOS, BusyBox from
// postgres:19-alpine.
const GNU_DF = `Filesystem     1024-blocks     Used Available Capacity Mounted on
overlay           73996332 62832872   7372256      90% /
`;
const BSD_DF = `Filesystem     1024-blocks     Used Available Capacity  Mounted on
/dev/disk3s1s1  1948455240 16231164  67091220    20%    /
`;
const BUSYBOX_DF = `Filesystem           1024-blocks    Used Available Capacity Mounted on
/dev/vda1             73996332  62832900   7372228  89% /mm-disk
`;

describe("reading df", () => {
	it("reads the available kibibytes of GNU, BSD and BusyBox df as bytes", () => {
		expect(parseDfAvailable(GNU_DF)).toBe(7372256 * 1024);
		expect(parseDfAvailable(BSD_DF)).toBe(67091220 * 1024);
		expect(parseDfAvailable(BUSYBOX_DF)).toBe(7372228 * 1024);
	});
	it("reads a line whose file system and mount point hold spaces", () => {
		const text = `Filesystem 1024-blocks Used Available Capacity Mounted on
//server/my share 1000 500 400 56% /Volumes/my share
`;
		expect(parseDfAvailable(text)).toBe(400 * 1024);
	});
	it("reads a negative available figure as no free space, not as unreadable", () => {
		// GNU df prints a negative figure on a disk past its reserved blocks.
		const full = `Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/sda1           100000   105000     -5000     106% /
`;
		expect(parseDfAvailable(full)).toBe(0);
	});
	it("reads nothing whose header does not say the blocks are 1024 bytes", () => {
		// Without -k, POSIX df counts 512-byte blocks, which would double the figure.
		const halves = `Filesystem     512-blocks     Used Available Capacity Mounted on
/dev/sda1          2000      1000      1000      50% /
`;
		expect(parseDfAvailable(halves)).toBeNull();
		// A localized GNU df translates the header even with -P.
		const german = `Dateisystem    1024-Blöcke   Benutzt Verfügbar Kapazität Eingehängt auf
/dev/sda1           100000     50000     50000       50% /
`;
		expect(parseDfAvailable(german)).toBeNull();
	});
	it("reads nothing from output that is not df -P", () => {
		expect(parseDfAvailable("")).toBeNull();
		expect(parseDfAvailable(GNU_DF.split("\n")[0])).toBeNull();
		// BusyBox prints the header and then its error, and exits 1.
		expect(
			parseDfAvailable(
				"Filesystem           1024-blocks    Used Available Capacity Mounted on\ndf: /nope: can't find mount point\n",
			),
		).toBeNull();
		expect(
			parseDfAvailable("df: /var/lib/docker: No such file or directory\n"),
		).toBeNull();
		expect(
			parseDfAvailable(
				"Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 100 50 x 50% /\n",
			),
		).toBeNull();
		// Two file systems is not one answer.
		expect(
			parseDfAvailable(`${GNU_DF}/dev/sdb1 100 50 50 50% /mnt\n`),
		).toBeNull();
	});
});

describe("the line of Docker's own error", () => {
	it("skips the lines of a pull and takes Docker's error", () => {
		// What `docker run --pull missing` printed for a tag that does not exist, 2026-12-11.
		const stderr = `Unable to find image 'postgres:does-not-exist' locally
docker: Error response from daemon: manifest for postgres:does-not-exist not found: manifest unknown: manifest unknown

Run 'docker run --help' for more information
`;
		expect(dockerErrorLine(stderr)).toBe(
			"docker: Error response from daemon: manifest for postgres:does-not-exist not found: manifest unknown: manifest unknown",
		);
		const pulling = `19-alpine: Pulling from library/postgres
1f3e46996e29: Pulling fs layer
Digest: sha256:0000
Status: Downloaded newer image for postgres:19-alpine
df: /mm-disk: can't find mount point
`;
		expect(dockerErrorLine(pulling)).toBe(
			"df: /mm-disk: can't find mount point",
		);
	});
	it("hides the user part of a daemon address and caps the length", () => {
		expect(
			dockerErrorLine(
				"error during connect: ssh://builder@ci.example:22 refused\n",
			),
		).toBe("error during connect: ssh://…@ci.example:22 refused");
		expect(dockerErrorLine(`x${"y".repeat(500)}`)).toHaveLength(300);
	});
	it("is null when Docker printed nothing", () => {
		expect(dockerErrorLine("")).toBeNull();
		expect(dockerErrorLine(undefined)).toBeNull();
		expect(dockerErrorLine("Unable to find image 'a:b' locally\n")).toBeNull();
	});
});

describe("measuring the free disk inside the daemon", () => {
	const fake = (answer) => {
		const calls = [];
		const run = (command, args) => {
			calls.push([command, ...args]);
			return { stdout: "", stderr: "", timedOut: false, ...answer };
		};
		return { calls, run };
	};
	const prefix = `Could not read the free disk space. df in a short-lived ${DISK_PROBE_IMAGE} container on the Docker daemon`;
	it("probes with the stack's own Postgres image", () => {
		const compose = readFileSync(
			new URL("../../docker-compose.yml", import.meta.url),
			"utf8",
		);
		expect(compose).toContain(`image: ${DISK_PROBE_IMAGE}\n`);
	});
	it("probes on an anonymous volume in a container that is removed, has no network and speaks C", () => {
		const args = diskProbeArgs();
		expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
		// df runs under an init process, so the SIGTERM that ends a probe past
		// its time reaches it. As PID 1 the kernel would ignore that signal.
		expect(args).toContain("--init");
		expect(args[args.indexOf("--network") + 1]).toBe("none");
		expect(args[args.indexOf("--entrypoint") + 1]).toBe("df");
		expect(args[args.indexOf("--env") + 1]).toBe("LC_ALL=C");
		const volume = args[args.indexOf("--volume") + 1];
		// An anonymous volume names only the path in the container.
		expect(volume).toMatch(/^\/[^:]+$/);
		expect(args.slice(-3)).toEqual([DISK_PROBE_IMAGE, "-Pk", volume]);
	});
	it("waits five minutes at most, room for a first pull of the image", () => {
		expect(PROBE_TIMEOUT_MS).toBe(300_000);
	});
	it("runs df in the probe container and answers bytes", () => {
		const { calls, run } = fake({ status: 0, stdout: BUSYBOX_DF });
		expect(measureFreeDisk(run)).toEqual({ ok: true, bytes: 7372228 * 1024 });
		expect(calls).toEqual([["docker", ...diskProbeArgs()]]);
	});
	it("answers zero bytes for a disk past its reserved blocks, so the run stops for space", () => {
		const full = `Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/sda1 100000 105000 -5000 106% /mm-disk
`;
		const read = measureFreeDisk(fake({ status: 0, stdout: full }).run);
		expect(read).toEqual({ ok: true, bytes: 0 });
		expect(checkDisk(50_000, read.bytes).enough).toBe(false);
	});
	it("fails with Docker's own error line when the probe exits non-zero", () => {
		const pull = measureFreeDisk(
			fake({
				status: 125,
				stderr:
					"Unable to find image 'postgres:19-alpine' locally\ndocker: Error response from daemon: pull access denied\n",
			}).run,
		);
		expect(pull).toEqual({
			ok: false,
			message: `${prefix} exited 125, and Docker said "docker: Error response from daemon: pull access denied".`,
		});
		expect(measureFreeDisk(fake({ status: 1 }).run).message).toBe(
			`${prefix} exited 1.`,
		);
	});
	it("fails as timed out when the probe ran past its time", () => {
		// Seen on 2026-12-11. When spawnSync's timeout kills `docker run`, the
		// client passes the signal on and exits 0, so the status says nothing.
		const read = measureFreeDisk(fake({ status: 0, timedOut: true }).run);
		expect(
			measureFreeDisk(fake({ status: null, timedOut: true }).run).message,
		).toBe(`${prefix} timed out after 300 s.`);
		expect(read).toEqual({
			ok: false,
			message: `${prefix} timed out after 300 s.`,
		});
	});
	it("fails as not started when the docker command could not be started", () => {
		expect(measureFreeDisk(fake({ status: null }).run).message).toBe(
			`${prefix} could not be started.`,
		);
	});
	it("fails when df exits 0 but prints something it cannot read", () => {
		const read = measureFreeDisk(
			fake({ status: 0, stdout: "Filesystem\n" }).run,
		);
		expect(read).toEqual({
			ok: false,
			message: `${prefix} printed something that is not the output of df -P.`,
		});
	});
});

describe("what a finished run prints and how it exits", () => {
	const result = (overall, disk) => ({
		report: {
			overall,
			lines: [
				{
					name: "totals",
					limit_ms: 1000,
					verdict: overall === "pass" ? "pass" : "miss",
					reasons: overall === "pass" ? [] : ["slowest 1500 ms over 1000 ms"],
					slowest_ms: overall === "pass" ? 20 : 1500,
					median_ms: 10,
				},
			],
			cold: [{ name: "totals", verdict: "pass", reasons: [], ms: 30 }],
		},
		raw: { warm: { totals_7d: [{ ms: 5, status: 200 }] } },
		mark: { recorded: ["totals_7d"] },
		plans: { status: "recorded", statements_over_threshold: 0 },
		not_200: [],
		removed: "the stack, its volumes and its image",
		disk,
	});
	const read = { free_at_end_bytes: 6e9 };
	const failed = {
		at_end_error:
			"Could not read the free disk space. df in a short-lived postgres:19-alpine container on the Docker daemon exited 125.",
	};
	it("prints the table and the verdict, and exits with the verdict", () => {
		const pass = summarize(result("pass", read), 200);
		expect(pass.code).toBe(0);
		expect(pass.lines.join("\n")).toMatch(
			/totals\s+1000\s+20\s+10\s+30\s+pass/,
		);
		expect(pass.lines.at(-1)).toBe("Overall: PASS");
		expect(pass.lines.join("\n")).not.toContain("Warning");
		const miss = summarize(result("miss", read), 200);
		expect(miss.code).toBe(1);
		expect(miss.lines).toContain("MISS totals: slowest 1500 ms over 1000 ms");
		expect(miss.lines.at(-1)).toBe("Overall: MISS");
	});
	it("keeps the verdict and its exit code when the reading at the end failed, and warns", () => {
		for (const [overall, code] of [
			["pass", 0],
			["miss", 1],
		]) {
			const done = summarize(result(overall, failed), 200);
			expect(done.code).toBe(code);
			expect(done.lines.at(-1)).toBe(`Overall: ${overall.toUpperCase()}`);
			expect(done.lines.join("\n")).toMatch(/totals\s+1000/);
			expect(done.lines).toContain(
				`Warning. The free disk could not be read at the end, after the teardown, so the result has no figure for it. ${failed.at_end_error}`,
			);
		}
	});
});

describe("an answer that is not 200", () => {
	const id = "0b0e3a52-6a4f-4f0e-9d53-0d7d1f1f2a11";
	it("keeps the status, the error code of the body and the request id", () => {
		const body = JSON.stringify({
			error: {
				code: "busy",
				message: "No connection was free.",
				request_id: id,
			},
		});
		expect(failureOf(503, body, id)).toEqual({
			status: 503,
			error_code: "busy",
			request_id: id,
		});
	});
	it("takes the request id from the header when the body has none", () => {
		expect(failureOf(500, "<html>oops</html>", id)).toEqual({
			status: 500,
			error_code: null,
			request_id: id,
		});
		expect(failureOf(502, '{"error":"text"}', null)).toEqual({
			status: 502,
			error_code: null,
			request_id: null,
		});
	});
	it("keeps a request that got no answer at all, with nothing to look up", () => {
		expect(failureOf(0, "", null)).toEqual({
			status: 0,
			error_code: null,
			request_id: null,
		});
	});
	it("is nothing for an answer of 200", () => {
		expect(failureOf(200, "{}", id)).toBeNull();
	});
	it("never keeps the message of the body, only its code", () => {
		const body = JSON.stringify({
			error: { code: "internal", message: "a message", request_id: id },
		});
		expect(JSON.stringify(failureOf(500, body, id))).not.toContain("a message");
	});

	const log = [
		`{"time":"2026-12-08T10:00:00.000Z","level":"error","event":"query_failed","request_id":"${id}","error_class":"DatabaseError","error_code":"53100"}`,
		`{"time":"2026-12-08T10:00:00.001Z","level":"info","event":"request","request_id":"${id}","method":"POST","route":"/v1/sites/:id/query/totals","status":500,"duration_ms":12}`,
		'{"time":"2026-12-08T10:00:00.002Z","level":"info","event":"request","request_id":"another","method":"GET","route":"/health","status":200,"duration_ms":1}',
		"not a line of the server's own",
	].join("\n");
	it("finds the lines of the server's log that name the request", () => {
		const found = logLinesFor(log, [id, "missing"]);
		expect(found[id]).toHaveLength(2);
		expect(found[id][0]).toContain('"event":"query_failed"');
		expect(found[id][1]).toContain('"status":500');
		expect(found.missing).toEqual([]);
	});
	it("lists the failures of the warm and the cold runs, each with its line, its run and its log lines", () => {
		const busy = { status: 503, error_code: "busy", request_id: id };
		const gone = { status: 0, error_code: null, request_id: null };
		const phases = {
			warm: {
				totals: [
					{ ms: 5, status: 200, failures: [] },
					{ ms: 2001, status: 503, failures: [busy] },
				],
				overview_load: [{ ms: 9, status: 503, failures: [busy, gone] }],
			},
			cold: { totals: { ms: 30_000, status: 0, failures: [gone] } },
		};
		const kept = collectFailures(phases, { [id]: ["a line"] });
		expect(kept).toEqual([
			{
				name: "totals",
				phase: "warm",
				run: 2,
				...busy,
				server_log: ["a line"],
			},
			{
				name: "overview_load",
				phase: "warm",
				run: 1,
				...busy,
				server_log: ["a line"],
			},
			{ name: "overview_load", phase: "warm", run: 1, ...gone, server_log: [] },
			{ name: "totals", phase: "cold", run: 1, ...gone, server_log: [] },
		]);
		expect(
			collectFailures({ warm: { totals: [{ ms: 1, status: 200 }] } }),
		).toEqual([]);
	});

	it("keeps at most five lines for one request, and no line of another", () => {
		const many = Array.from(
			{ length: 9 },
			(_, i) => `{"event":"e${i}","request_id":"${id}"}`,
		).join("\n");
		const found = logLinesFor(`${many}\n${log}`, [id]);
		expect(found[id]).toHaveLength(5);
		expect(JSON.stringify(found)).not.toContain("another");
	});
});

describe("plans", () => {
	const log = [
		"2026-12-07 10:00:00.100 UTC [41] LOG:  duration: 312.456 ms  plan:",
		"\tQuery Text: select 1",
		"\tAggregate  (cost=1.00..2.00 rows=1 width=8) (actual time=312.4..312.4 rows=1 loops=1)",
		"2026-12-07 10:00:00.200 UTC [41] LOG:  checkpoint starting",
		"2026-12-07 10:00:01.000 UTC [42] LOG:  duration: 250.0 ms  plan:",
		"\tQuery Text: select 2",
	].join("\n");
	it("reads each plan with its time, duration and text, and no other line", () => {
		const plans = parsePlans(log);
		expect(plans).toHaveLength(2);
		expect(plans[0]).toMatchObject({
			at_ms: Date.parse("2026-12-07T10:00:00.100Z"),
			duration_ms: 312.456,
		});
		expect(plans[0].text).toContain("Aggregate");
		expect(plans[0].text).not.toContain("checkpoint");
		expect(plans[1].duration_ms).toBe(250);
	});
	it("finds none in a log with none", () => {
		expect(parsePlans("2026-12-07 10:00:00.100 UTC [1] LOG:  ready")).toEqual(
			[],
		);
	});
});

describe("inTurns", () => {
	it("runs at most `limit` at a time, in order of asking", async () => {
		let running = 0;
		let peak = 0;
		const order = [];
		const task = (n) => async () => {
			order.push(n);
			running++;
			peak = Math.max(peak, running);
			await new Promise((r) => setTimeout(r, 5));
			running--;
			return n;
		};
		const out = await inTurns(3, [1, 2, 3, 4].map(task));
		expect(out).toEqual([1, 2, 3, 4]);
		expect(peak).toBe(3);
		expect(order).toEqual([1, 2, 3, 4]);
	});
});

describe("analyzeReady", () => {
	it("is ready when every table with rows has been analyzed and little has changed since", () => {
		expect(
			analyzeReady([
				{ name: "events_2026_11", live: 1_000_000, analyzed: true, mods: 10 },
				{ name: "events_2026_10", live: 0, analyzed: false, mods: 0 },
			]).ready,
		).toBe(true);
	});
	it("names a table never analyzed", () => {
		const r = analyzeReady([
			{
				name: "events_2026_11",
				live: 1_000_000,
				analyzed: false,
				mods: 1_000_000,
			},
		]);
		expect(r.ready).toBe(false);
		expect(r.waiting).toEqual(["events_2026_11"]);
	});
	it("names a table that changed past autovacuum's threshold", () => {
		const r = analyzeReady([
			{ name: "sessions", live: 1000, analyzed: true, mods: 5000 },
		]);
		expect(r.waiting).toEqual(["sessions"]);
	});
});

describe("table and exit code", () => {
	const report = {
		overall: "miss",
		lines: [
			{
				name: "totals",
				limit_ms: 1000,
				verdict: "miss",
				reasons: ["x"],
				slowest_ms: 1500,
				median_ms: 1200,
			},
			{
				name: "live",
				limit_ms: 1000,
				verdict: "pass",
				reasons: [],
				slowest_ms: 10,
				median_ms: 8,
			},
		],
		cold: [
			{ name: "totals", verdict: "pass", reasons: [], ms: 2500 },
			{ name: "live", verdict: "pass", reasons: [], ms: 40 },
		],
	};
	it("shows each line with its numbers and verdict", () => {
		const text = formatTable(report);
		expect(text).toMatch(/totals\s+1000\s+1500\s+1200\s+2500\s+MISS/);
		expect(text).toMatch(/live\s+1000\s+10\s+8\s+40\s+pass/);
	});
	it("exits 0 on a pass, 1 on a miss", () => {
		expect(exitCodeFor(report)).toBe(1);
		expect(exitCodeFor({ ...report, overall: "pass" })).toBe(0);
	});
});

describe("endDateOf", () => {
	it("is the UTC date of the run plus one day", () => {
		expect(endDateOf(new Date("2026-12-07T10:00:00Z"))).toBe("2026-12-08");
		expect(endDateOf(new Date("2026-12-07T23:59:59Z"))).toBe("2026-12-08");
		expect(endDateOf(new Date("2026-12-31T00:00:00Z"))).toBe("2027-01-01");
	});
});
