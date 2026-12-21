// Manual #101 run on a disposable loopback stack. Only the two published
// sizes are accepted. Never print a server answer, log or database address.
import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { planSites } from "../../apps/server/dist/demo/plan.js";
import {
	counters,
	distribution,
} from "../../apps/server/src/testing/sizing-fixture.mjs";
import {
	compose,
	imageTag,
	root,
	sh,
	tearDown,
	writeEnvFile,
} from "../stack/harness.mjs";
import { claimAndSignIn } from "../stack/owner.mjs";
import { psql, SERVICES, setLimits } from "../timing/containers.mjs";
import {
	checkDisk,
	measureFreeDisk,
	PROBE_TIMEOUT_MS,
} from "../timing/helpers.mjs";
import limits from "../timing/mark.json" with { type: "json" };
import { marks, measure } from "./score.mjs";
import { sitesFor } from "./seed.mjs";
import { ingest, reports, request } from "./workload.mjs";

const size = process.argv[2];
if (!["target", "tenfold"].includes(size) || process.argv.length !== 3) {
	console.error("Usage. node scripts/sizing/run.mjs target|tenfold");
	process.exit(2);
}
const scale = size === "target" ? 1 : 10;
const project = `mm-sizing-${randomBytes(6).toString("hex")}`;
const dir = mkdtempSync(join(tmpdir(), "mm-sizing-"));
const envFile = join(dir, "env");
const docker = (...args) => compose(project, envFile, ...args);
const sql = (text) => psql(project, envFile, text);
let started = false;
let stage = "preflight";
function cleanup() {
	if (started) tearDown(project, envFile);
	rmSync(dir, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => {
		cleanup();
		process.exit(2);
	});

function freeDisk() {
	const probe = measureFreeDisk((command, args, timeout = PROBE_TIMEOUT_MS) => {
		const result = spawnSync(
			command,
			args.map((a) => (a === "missing" ? "never" : a)),
			{ timeout, encoding: "utf8" },
		);
		return {
			status: result.status,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			timedOut: result.error?.code === "ETIMEDOUT",
		};
	});
	if (!probe.ok) throw new Error();
	const disk = checkDisk(scale * 500000, probe.bytes);
	console.log(disk.message);
	if (!disk.enough) throw new Error();
	return probe.bytes;
}
async function freePort() {
	const listener = createServer();
	await new Promise((resolve, reject) => {
		listener.once("error", reject);
		listener.listen(0, "127.0.0.1", resolve);
	});
	const { port } = listener.address();
	await new Promise((resolve) => listener.close(resolve));
	return port;
}

function sampler() {
	const ids = SERVICES.map((name) => [
		name,
		docker("ps", "-q", name).stdout.trim(),
	]);
	const run = promisify(execFile);
	return async () =>
		Object.fromEntries(
			await Promise.all(
				ids.map(async ([name, id]) => {
					const { stdout } = await run(
						"docker",
						["exec", id, "cat", "/sys/fs/cgroup/memory.current"],
						{ timeout: 4000 },
					);
					return [name, Number(stdout.trim())];
				}),
			),
		);
}

async function run() {
	// Shell variables override even an explicit env file. Bind to the checked
	// Compose file, its isolated volumes and only fresh install settings.
	for (const name of Object.keys(process.env)) {
		if (
			name.startsWith("METRICS_") ||
			name.startsWith("COMPOSE_") ||
			name === "POSTGRES_PASSWORD"
		)
			delete process.env[name];
	}
	process.env.COMPOSE_FILE = join(root, "docker-compose.yml");
	const commit = sh("git", ["rev-parse", "HEAD"]).stdout.trim();
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const info = {
		size,
		commit,
		started: new Date().toISOString(),
		diskBefore: freeDisk(),
	};
	const secrets = writeEnvFile(envFile, [
		`METRICS_PORT=${port}`,
		`METRICS_IMAGE=${imageTag(project)}`,
	]);
	stage = "building the isolated stack";
	console.log(stage, project);
	started = true;
	const built = sh("docker", [
		"build",
		"--pull=false",
		"-t",
		imageTag(project),
		"--build-arg",
		`METRICS_COMMIT=${commit}`,
		".",
	]);
	if (built.status !== 0) throw new Error();
	info.diskAfterBuild = freeDisk();
	stage = "starting services";
	if (
		docker(
			"up",
			"-d",
			"--no-build",
			"--pull",
			"never",
			"--wait",
			"--wait-timeout",
			"240",
		).status !== 0
	)
		throw new Error();
	stage = "setting limits";
	info.limits = setLimits(project, envFile, limits);
	info.postgres = sql("show server_version");
	const sample = sampler();
	await sample();
	stage = "seeding";
	const end = new Date().toISOString().slice(0, 10);
	const sites = sitesFor(planSites, new Date(end), scale);
	console.log(stage, scale * 500000);
	if (sql("select count(*) from sites") !== "0") throw new Error();
	const source = readFileSync(new URL("./seed.mjs", import.meta.url), "utf8");
	const seeded = sh(
		"docker",
		[
			"compose",
			"-p",
			project,
			"--env-file",
			envFile,
			"exec",
			"-T",
			"server",
			"node",
			"--input-type=module",
			"-",
			String(scale),
			end,
		],
		{
			input:
				source +
				"\nawait seedStack(Number(process.argv[2]),new Date(process.argv[3]));",
			timeout: 3600000,
		},
	);
	if (seeded.status !== 0) throw new Error();
	stage = "checking the dataset";
	sql("analyze");
	info.end = end;
	info.databaseBytes = Number(
		sql("select pg_database_size(current_database())"),
	);
	info.sites = distribution(sql);
	info.payments = Number(sql("select count(*) from revenue_events"));
	const expected = sites.toSorted((a, b) => b.events - a.events);
	if (
		info.sites.length !== 20 ||
		info.sites.some(
			({ events, actors }, i) =>
				events !== expected[i].events || actors !== expected[i].actors,
		) ||
		info.payments !== 1215 * scale
	)
		throw new Error();
	stage = "claiming and saving the funnel";
	const { headers } = await claimAndSignIn(
		origin,
		secrets.METRICS_BOOTSTRAP_TOKEN,
	);
	let statuses = {};
	const ask = async ({ path, body, method }) => {
		const { status, text } = await request(origin + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		statuses[status] = (statuses[status] ?? 0) + 1;
		if (status !== (path.endsWith("/funnels") ? 201 : 200)) return null;
		try {
			return JSON.parse(text);
		} catch {
			return null;
		}
	};
	const { queries, setup } = reports(sites[0], end, ask);
	if (!(await ask(setup))) throw new Error();
	const out = join(root, "test-results", "sizing");
	mkdirSync(out, { recursive: true });
	const file = join(out, `${size}-${project}.json`);
	const save = () =>
		writeFileSync(file, JSON.stringify(info, null, 2), { mode: 0o600 });
	info.reports = {};
	save();
	for (const [name, query] of Object.entries(queries)) {
		stage = name;
		statuses = {};
		const result = await measure(marks[size][name], query);
		info.reports[name] = { ...result, statuses };
		save();
		console.log(name, result);
	}
	stage = "ingest";
	info.ingest = await ingest(
		origin,
		headers,
		sites,
		() => counters(sql),
		sample,
	);
	info.pass =
		Object.values(info.reports).every((row) => row.pass) && info.ingest.pass;
	save();
	console.log("ingest", info.ingest);
	console.log(info.pass ? "PASS" : "FAIL", file);
	return info.pass ? 0 : 1;
}

try {
	process.exitCode = await run();
} catch {
	console.error("Could not complete #101 during", stage);
	process.exitCode = 2;
} finally {
	cleanup();
}
