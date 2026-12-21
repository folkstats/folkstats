import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { startApi } from "./boot.mjs";
import { cleanEnvironment } from "./checks.mjs";

const root = `${import.meta.dirname}/../..`;
export const publicOrigin = "https://stats.example.com";
export const loopback = "127.0.0.1";

// Load the actual test fake (excluded from server builds). Its sole
// production import uses the emitted path in the server build.
const file = new URL(
	"../../apps/server/src/testing/fake-stripe.ts",
	import.meta.url,
);
const hook = registerHooks({
	resolve(name, context, next) {
		if (context.parentURL === file.href && name === "../stripe/version.js")
			return next(
				new URL("../../apps/server/dist/stripe/version.js", import.meta.url)
					.href,
			);
		return next(name);
	},
});
export const stripe = await import(file.href);
hook.deregister();

export async function listen(app) {
	app.listen(0, loopback);
	await once(app, "listening");
	return app.address().port;
}
async function available() {
	const app = createServer();
	const port = await listen(app);
	await new Promise((resolve) => app.close(resolve));
	return port;
}
export async function until(fn) {
	for (let attempt = 0; attempt < 65; attempt++) {
		if (await fn()) return;
		await wait(300);
	}
	throw Error("not ready");
}
export function dispose() {
	const cleanup = [];
	let ending;
	return {
		add: (fn) => cleanup.push(fn),
		close: () =>
			(ending ??= (async () => {
				let ok = true;
				while (cleanup.length)
					try {
						await cleanup.pop()();
					} catch {
						ok = false;
					}
				if (!ok) process.exitCode = 1;
			})()),
	};
}

export async function services(lifetime, home, token) {
	cleanEnvironment(join(root, "apps/dashboard"));
	const password = randomBytes(24).toString("hex");
	const docker = (...args) =>
		spawnSync("docker", args, {
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				// biome-ignore lint/suspicious/noUndeclaredEnvVars: One-off operator command, outside Turbo.
				DOCKER_CONTEXT: process.env.DOCKER_CONTEXT,
				POSTGRES_PASSWORD: password,
			},
			encoding: "utf8",
			timeout: 30000,
		});
	const daemon = docker(
		"context",
		"inspect",
		"--format",
		"{{.Endpoints.docker.Host}}",
	);
	if (daemon.status !== 0 || !daemon.stdout.startsWith("unix://"))
		throw Error();
	const pg = docker(
		"run",
		"--rm",
		"--pull=never",
		"-d",
		"--tmpfs",
		"/var/lib/postgresql:rw,size=2048m",
		"-e",
		"POSTGRES_PASSWORD",
		"-p",
		"127.0.0.1::5432",
		"postgres:19-alpine",
	);
	const id = pg.stdout?.trim();
	if (pg.status !== 0 || !/^[0-9a-f]{64}$/.test(id)) throw Error();
	lifetime.add(() => {
		if (docker("stop", "--time", "3", id).status !== 0) throw Error();
	});
	const address = docker("port", id, "5432/tcp").stdout.trim();
	if (!/^127\.0\.0\.1:[0-9]+$/.test(address)) throw Error();
	await until(
		() =>
			docker("exec", id, "pg_isready", "-U", "postgres", "-h", loopback)
				.status === 0,
	);
	const apiPort = await available();
	const uiPort = await available();
	const api = `http://${loopback}:${apiPort}`,
		ui = `http://${loopback}:${uiPort}`;
	function start(args, cwd, env) {
		const child = spawn(process.execPath, args, {
			cwd,
			env: { HOME: home, PATH: process.env.PATH, ...env },
			stdio: "ignore",
		});
		lifetime.add(async () => {
			if (child.exitCode !== null || child.signalCode) return;
			const killed = once(child, "exit");
			child.kill("SIGTERM");
			const force = setTimeout(() => child.kill("SIGKILL"), 10000);
			try {
				await killed;
			} finally {
				clearTimeout(force);
			}
		});
	}
	start(
		[
			"node_modules/next/dist/bin/next",
			"start",
			"--hostname",
			loopback,
			"-p",
			String(uiPort),
		],
		join(root, "apps/dashboard"),
		{ METRICS_API_URL: api, NEXT_TELEMETRY_DISABLED: "1" },
	);
	startApi(start, join(root, "apps/server"), {
		METRICS_DATABASE_URL: `postgresql://postgres:${password}@${address}/postgres`,
		METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
		METRICS_BOOTSTRAP_TOKEN: token,
		METRICS_PUBLIC_URL: publicOrigin,
		METRICS_LISTEN_HOST: loopback,
		METRICS_LISTEN_PORT: String(apiPort),
		METRICS_DASHBOARD_URL: ui,
	});
	await until(async () => {
		try {
			for (const target of [`${ui}/up.txt`, `${api}/health`]) {
				const res = await fetch(target, {
					redirect: "error",
					signal: AbortSignal.timeout(2000),
				});
				await res.arrayBuffer();
				if (res.status !== 200) return false;
			}
			return true;
		} catch {
			return false;
		}
	});
	return api;
}
