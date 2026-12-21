// Manual only. A fresh stack, fresh credentials and one child process per
// application phase. No user-supplied SQL, database, URLs or credentials.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { seedEmbedded } from "../../apps/server/src/testing/embedded-fixture.mjs";
import {
	buildAndStart,
	imageTag,
	root,
	sh,
	tearDown,
	writeEnvFile,
} from "../stack/harness.mjs";
import { claimAndSignIn } from "../stack/owner.mjs";
import { containerStats, psql, setLimits } from "../timing/containers.mjs";
import {
	checkDisk,
	measureFreeDisk,
	PROBE_TIMEOUT_MS,
} from "../timing/helpers.mjs";
import { measure } from "./measure.mjs";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const random = () => randomBytes(16).toString("hex");
async function freePort() {
	const server = createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const port = server.address().port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function provision(origin, token, plan) {
	const { headers } = await claimAndSignIn(origin, token);
	async function write(path, body, method = "POST") {
		const res = await fetch(origin + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(15000),
		});
		if (!res.ok) throw new Error("Cannot provision site");
		return res.status === 204 ? null : res.json();
	}
	const site = await write("/v1/sites", {
		name: "Profiles",
		slug: "profiles",
		hostnames: ["profiles.test"],
		time_zone: "UTC",
		settings: { strict: true, require_consent: true },
	});
	await write(`/v1/sites/${site.id}/tracking-plan`, plan, "PUT");
	const { key } = await write("/v1/keys", {
		name: "Example reports",
		scopes: ["read"],
		site_id: site.id,
	});
	return { site, key };
}

const project = `mm-embedded-${random().slice(0, 12)}`;
const dir = mkdtempSync(join(tmpdir(), "mm-embedded-"));
const envFile = join(dir, "env");
let started = false;
function cleanup() {
	if (started) tearDown(project, envFile);
	rmSync(dir, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => {
		cleanup();
		process.exit(2);
	});

let stage = "checking dependencies and free disk";
async function run() {
	// Compose gives shell variables priority over the generated env file.
	// Keep any inherited install settings out of this disposable stack.
	for (const name of Object.keys(process.env)) {
		if (name.startsWith("METRICS_") || name === "POSTGRES_PASSWORD")
			delete process.env[name];
	}
	const { strict, ...plan } = JSON.parse(
		read("../../packages/web/example/metrics.config.json"),
	).tracking_plan;
	if (!strict || !plan.events.outbound_click) throw new Error();
	read("../../examples/page-report/app.mjs");
	const probe = measureFreeDisk((command, args, timeout = PROBE_TIMEOUT_MS) => {
		const result = spawnSync(command, args, { encoding: "utf8", timeout });
		return {
			status: result.status,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? "",
			timedOut: result.error?.code === "ETIMEDOUT",
		};
	});
	if (!probe.ok || !checkDisk(158844, probe.bytes).enough) throw new Error();
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const commit = sh("git", ["rev-parse", "HEAD"]).stdout.trim();
	const info = {
		project,
		commit,
		started: new Date().toISOString(),
		host: {
			kernel: sh("uname", ["-sr"]).stdout.trim(),
			cpus: cpus().length,
			model: cpus()[0]?.model,
			memory: totalmem(),
			docker: sh("docker", [
				"version",
				"--format",
				"{{.Server.Version}}",
			]).stdout.trim(),
		},
	};
	stage = "building the isolated stack";
	console.log(stage, project);
	const secrets = writeEnvFile(envFile, [
		`METRICS_PORT=${port}`,
		`METRICS_IMAGE=${imageTag(project)}`,
		`METRICS_COMMIT=${commit}`,
	]);
	started = true;
	buildAndStart(project, envFile);
	stage = "bounding the containers";
	info.limits = setLimits(
		project,
		envFile,
		JSON.parse(read("../timing/mark.json")),
	);
	stage = "creating the synthetic site and read key";
	const { site, key } = await provision(
		origin,
		secrets.METRICS_BOOTSTRAP_TOKEN,
		plan,
	);
	const sql = (text) => psql(project, envFile, text);
	stage = "seeding the isolated database";
	const { counters, ...history } = seedEmbedded(sql);
	Object.assign(info, history);
	if (
		info.distribution.length !== 100 ||
		info.distribution.some((r) => r.days !== 366 || r.placements !== 2) ||
		info.distribution.reduce((n, r) => n + r.views + r.clicks, 0) !== 158844
	)
		throw new Error();
	stage = "checking serial reports and measuring the three phases";
	console.log(stage);
	const result = await measure(
		{
			origin,
			siteId: site.id,
			key,
			logins: [
				["fern", random()],
				["moss", random()],
			],
		},
		site.site_key,
		history.exclusiveEnd,
		counters,
	);
	info.containerStats = containerStats(project, envFile);
	const folder = join(root, "test-results", "embedded");
	mkdirSync(folder, { recursive: true });
	const output = join(folder, `${project}.json`);
	writeFileSync(
		output,
		`${JSON.stringify({ ...info, ...result }, null, 2)}\n`,
		{ flag: "wx", mode: 0o600 },
	);
	console.log(output);
	return result.pass ? 0 : 1;
}

try {
	process.exitCode = await run();
} catch {
	// Errors from Docker or the setup API can include credentials.
	console.error(`Could not run during ${stage}`);
	process.exitCode = 2;
} finally {
	cleanup();
}
