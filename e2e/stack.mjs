// One seeded compose stack for every flow that needs one. The first flow that
// asks for it builds the image, starts the stack under its own project name
// and port, and seeds the demo data inside the server container. Later flows
// reuse it, also after Playwright has started a new worker because a flow
// failed. `global-teardown.mjs` removes the stack and its image once, at the
// end of the run, in every outcome. A run that asks for no stack never starts
// one.
//
// The state lives in a folder under the system temporary folder, named after
// the project, so a worker and the teardown find the same stack. The folder
// holds the env file with the secrets (mode 0600) and a small state file. The
// secrets are never printed.
//
// The stack is claimed as soon as it is seeded (#47), with the bootstrap token
// the harness generated, by an owner made at run time, and signed in. The
// owner and the session are kept in the same folder, mode 0600, and never
// printed. A flow signs a browser context in with `stack.signIn(context)` and
// sends `await stack.headers()` with a request to /v1. A session that ended
// (the sign-in flow removes the owner and claims again) is replaced by a new
// sign-in.
//
// Set MM_E2E_PROJECT and METRICS_PORT to choose another project name or port.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this test does not run under turbo

import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildAndStart,
	compose,
	imageTag,
	tearDown,
	writeEnvFile,
} from "../scripts/stack/harness.mjs";
import {
	browserCookie,
	claimAndSignIn,
	signIn,
} from "../scripts/stack/owner.mjs";

export const project = process.env.MM_E2E_PROJECT ?? "mm-e2e-test";
export const port = process.env.METRICS_PORT ?? "3298";
export const origin = `http://127.0.0.1:${port}`;

/** The same two values every run, so every run shows the same data. */
export const SEED = "e2e";
export const SEED_END = "2026-12-01";

const dir = join(tmpdir(), `mm-e2e-stack-${project}`);
const envFile = join(dir, "env");
const stateFile = join(dir, "state.json");
const ownerFile = join(dir, "owner.json");

function readOwner() {
	try {
		return JSON.parse(readFileSync(ownerFile, "utf8"));
	} catch {
		return null;
	}
}

function writeOwner(held) {
	writeFileSync(ownerFile, JSON.stringify(held), { mode: 0o600 });
}

function readState() {
	try {
		return JSON.parse(readFileSync(stateFile, "utf8"));
	} catch {
		return null;
	}
}

/** Seeds inside the server container. The database never opens to the host. */
function seed() {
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
		SEED,
		"--end",
		SEED_END,
	);
	if (run.status !== 0) {
		throw new Error(`The demo seed failed\n${run.out.slice(-2000)}`);
	}
}

/** Starts, seeds and claims the stack once, or finds the one this run already made. */
export async function ensureStack() {
	const state = readState();
	if (state?.phase === "ready") return { project, port, origin };
	if (state?.phase === "failed") {
		throw new Error(
			`The stack failed to start earlier in this run. ${state.why}`,
		);
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	// The state is written before anything starts, so the teardown finds a
	// half-built stack too.
	writeFileSync(stateFile, JSON.stringify({ phase: "starting" }));
	try {
		const secrets = writeEnvFile(envFile, [
			`METRICS_PORT=${port}`,
			`METRICS_IMAGE=${imageTag(project)}`,
			// The flows load the kit and the page of hostile text.
			"METRICS_DEV_PAGES=1",
		]);
		buildAndStart(project, envFile);
		seed();
		const { owner, cookieValue, headers } = await claimAndSignIn(
			origin,
			secrets.METRICS_BOOTSTRAP_TOKEN,
		);
		writeOwner({ owner, session: { cookieValue, headers } });
	} catch (error) {
		writeFileSync(
			stateFile,
			JSON.stringify({
				phase: "failed",
				why: String(error.message).slice(0, 500),
			}),
		);
		throw error;
	}
	writeFileSync(stateFile, JSON.stringify({ phase: "ready" }));
	return { project, port, origin };
}

/** The bootstrap token of this stack, from its env file. Never printed. */
export function bootstrapToken() {
	const line = readFileSync(envFile, "utf8")
		.split("\n")
		.find((entry) => entry.startsWith("METRICS_BOOTSTRAP_TOKEN="));
	return line?.slice("METRICS_BOOTSTRAP_TOKEN=".length) ?? "";
}

/** The email and password of the stack's owner. */
export function storedOwner() {
	const held = readOwner();
	if (held === null) throw new Error("The stack has no owner yet.");
	return held.owner;
}

/** The owner's live session, signing in again when the kept one has ended. */
export async function ownerSession() {
	const held = readOwner();
	if (held === null) throw new Error("The stack has no owner yet.");
	const check = await fetch(`${origin}/v1/auth/session`, {
		headers: { cookie: held.session.headers.cookie },
	});
	await check.arrayBuffer();
	if (check.status === 200) return held.session;
	const session = await signIn(origin, held.owner);
	writeOwner({ owner: held.owner, session });
	return session;
}

/** Puts the owner's session cookie into a browser context. */
export async function signInContext(context) {
	const session = await ownerSession();
	await context.addCookies([browserCookie(origin, session.cookieValue)]);
}

/**
 * A test-only step of the sign-in flow. It removes the owner, and with it
 * every session, inside the server container, so the install reads as new
 * and the claim form shows. The flow then claims it again with the same
 * owner, so the other flows keep working.
 */
export function unclaim() {
	return runInServer(`
import { createPool } from "./dist/db/pool.js";
const pool = createPool(process.env.METRICS_DATABASE_URL);
const removed = await pool.query("delete from owner");
await pool.end();
console.log(JSON.stringify({ removed: removed.rowCount }));
`);
}

/** Removes the stack and its image, and the folder. Safe to call when there is none. */
export function removeStack() {
	if (existsSync(envFile)) tearDown(project, envFile);
	rmSync(dir, { recursive: true, force: true });
}

/** The server container's log lines, parsed, for a flow that reads what the server saw. */
export function serverLogs() {
	const logs = compose(project, envFile, "logs", "--no-log-prefix", "server");
	return logs.stdout
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line));
}

/**
 * Runs a module script inside the server container and returns its standard
 * output as JSON. The script may import the server's built modules by their
 * path under the current directory, as the seeding does. The container's
 * database is not reachable from the host, and a script that does not need it
 * does not open it.
 */
export function runInServer(script) {
	const run = compose(
		project,
		envFile,
		"exec",
		"-T",
		"server",
		"node",
		"--input-type=module",
		"-e",
		script,
	);
	if (run.status !== 0) {
		throw new Error(`A script in the server failed\n${run.out.slice(-2000)}`);
	}
	return JSON.parse(run.stdout);
}
