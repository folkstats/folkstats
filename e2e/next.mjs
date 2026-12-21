import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
export const nextBin = fileURLToPath(
	new URL("../packages/web/node_modules/next/dist/bin/next", import.meta.url),
);

export function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/** Runs the Next.js command line in the example folder. */
export function next(example, args, env) {
	const child = spawn(process.execPath, [nextBin, ...args], {
		cwd: example,
		env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	child.stdout.on("data", (chunk) => {
		output += chunk;
	});
	child.stderr.on("data", (chunk) => {
		output += chunk;
	});
	return { child, output: () => output };
}

export function finished(run) {
	return new Promise((resolve, reject) => {
		run.child.on("exit", (code) =>
			code === 0
				? resolve()
				: reject(new Error(`next exited with ${code}:\n${run.output()}`)),
		);
	});
}

export async function waitForApp(url, run, path = "/tag", timeoutMs = 60_000) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		try {
			const res = await fetch(`${url}${path}`);
			if (res.ok) return;
		} catch {}
		if (Date.now() > end) {
			throw new Error(
				`The example app did not start. Exit code ${run.child.exitCode}.`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}
