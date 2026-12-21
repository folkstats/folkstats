import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory, runMigrations } from "./db/migrate.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The kill test (#21). It starts the real server process on a scratch
 * database, sends a burst of events, sends SIGTERM in the middle of the burst
 * and counts rows against the requests that got a 202. A 202 means the event
 * was accepted into memory, so every one of them must be in the table once
 * the process has exited. Every wait here is bounded.
 */
const scratch = useScratchDatabase();
const entry = resolve(import.meta.dirname, "../dist/main.js");

const BURST = 700;
const SIGNAL_AFTER_ACCEPTED = 250;
const CONCURRENCY = 25;
const READY_MS = 20_000;
const EXIT_MS = 15_000;

let child: ChildProcess | undefined;
let stderr = "";
let exited: Promise<{ code: number | null; signal: string | null }>;

function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const probe = createServer();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => resolvePort(port));
		});
	});
}

const within = <T>(ms: number, what: string, work: Promise<T>): Promise<T> =>
	Promise.race([
		work,
		new Promise<never>((_, reject) =>
			setTimeout(
				() => reject(new Error(`Timed out waiting for ${what}.`)),
				ms,
			).unref(),
		),
	]);

async function waitUntilListening(base: string): Promise<void> {
	const deadline = Date.now() + READY_MS;
	while (Date.now() < deadline) {
		try {
			await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) });
			return;
		} catch {
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	throw new Error("The server did not start listening in time.");
}

let base = "";
let siteKey = "";
let siteId = "";

beforeAll(async () => {
	if (!existsSync(entry)) {
		throw new Error(
			"apps/server/dist/main.js is missing. Run pnpm build first.",
		);
	}
	await runMigrations({
		pool: scratch().pool,
		directory: resolveMigrationsDirectory(),
	});
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	// Built at run time. Nothing here is a real secret.
	const bootstrapToken = randomBytes(24).toString("base64url");
	const env = {
		PATH: process.env.PATH ?? "",
		METRICS_DATABASE_URL: scratch().url,
		METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
		METRICS_BOOTSTRAP_TOKEN: bootstrapToken,
		METRICS_LISTEN_HOST: "127.0.0.1",
		METRICS_LISTEN_PORT: String(port),
		METRICS_DASHBOARD_URL: "http://127.0.0.1:1",
	};
	child = spawn(process.execPath, [entry], {
		env,
		stdio: ["ignore", "ignore", "pipe"],
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	exited = new Promise((done) => {
		child?.on("exit", (code, signal) => done({ code, signal }));
	});
	await waitUntilListening(base);
	// Since #47 the site routes need the owner. The test claims the install
	// with its own token and signs in, as a person does.
	const owner = {
		email: "kill-test@example.test",
		password: randomBytes(16).toString("base64url"),
	};
	const claimed = await fetch(`${base}/v1/claim`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ token: bootstrapToken, ...owner }),
	});
	if (claimed.status !== 204) throw new Error(`claim gave ${claimed.status}`);
	const signedIn = await fetch(`${base}/v1/auth/sign-in`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(owner),
	});
	if (signedIn.status !== 200) {
		throw new Error(`sign-in gave ${signedIn.status}`);
	}
	const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
	const { csrf_token } = (await signedIn.json()) as { csrf_token: string };
	const made = await fetch(`${base}/v1/sites`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			cookie,
			"x-csrf-token": csrf_token,
		},
		body: JSON.stringify({
			name: "Kill test",
			slug: "kill-test",
			hostnames: ["kill.example.test"],
			// The burst comes from loopback, which has no address limit, and the
			// site's limit is raised, so no event is dropped for its rate (#66).
			settings: { analytics_mode: "extended", site_event_burst: 10_000 },
		}),
	});
	if (made.status !== 201) throw new Error(`site create gave ${made.status}`);
	const site = (await made.json()) as { id: string; site_key: string };
	siteKey = site.site_key;
	siteId = site.id;
}, 60_000);

afterAll(() => {
	if (child && child.exitCode === null) child.kill("SIGKILL");
});

describe("a kill signal in the middle of a burst", () => {
	it("loses no event that was answered with 202, and writes none twice", async () => {
		let next = 0;
		let accepted = 0;
		let signalled = false;
		let rowsAtSignal = -1;
		let acceptedAtSignal = -1;
		// The gate. Once the signal is due no worker starts a request, and the
		// count is taken when none is left in flight, so the row count and the
		// accepted count describe the same moment (#232).
		let gateClosed = false;
		let inFlight = 0;
		const names: string[] = [];
		const acceptedNames = new Set<string>();

		const send = async (i: number): Promise<void> => {
			const name = `burst_${i}`;
			names.push(name);
			inFlight++;
			try {
				const res = await fetch(`${base}/api/event`, {
					method: "POST",
					// Seven agents, so the burst makes seven visitors and seven sessions.
					headers: {
						"content-type": "text/plain",
						"user-agent": `Burst/${i % 7}`,
					},
					body: JSON.stringify({ site: siteKey, type: "event", name }),
					signal: AbortSignal.timeout(10_000),
				});
				await res.arrayBuffer();
				if (res.status === 202) {
					accepted++;
					acceptedNames.add(name);
				}
			} catch {
				// Refused or reset after the listener closed. Not accepted.
			} finally {
				inFlight--;
			}
		};
		const signalWhenSettled = async (): Promise<void> => {
			// Wait for the requests already sent to be answered. The buffer flushes
			// once a second, so this takes a few milliseconds and the buffer still
			// holds events.
			while (inFlight > 0) await new Promise((r) => setTimeout(r, 1));
			// Rows first, then the accepted count, which no request can change now.
			// If every accepted event were already stored this test would prove
			// nothing.
			rowsAtSignal = Number(
				(await scratch().pool.query("select count(*) as n from events")).rows[0]
					.n,
			);
			acceptedAtSignal = accepted;
			child?.kill("SIGTERM");
			gateClosed = false;
		};
		let signalling: Promise<void> | undefined;
		const worker = async () => {
			while (next < BURST) {
				if (gateClosed) {
					// Held until the count is taken and the signal is sent.
					await signalling;
					continue;
				}
				await send(next++);
				if (!signalled && accepted >= SIGNAL_AFTER_ACCEPTED) {
					signalled = true;
					gateClosed = true;
					signalling = signalWhenSettled();
				}
			}
		};
		await within(
			30_000,
			"the burst",
			Promise.all(Array.from({ length: CONCURRENCY }, worker)),
		);
		expect(signalled).toBe(true);
		// The buffer still held events when the signal came.
		expect(rowsAtSignal).toBeLessThan(acceptedAtSignal);

		const end = await within(EXIT_MS, "the server to exit", exited);
		expect(end).toEqual({ code: 0, signal: null });

		const { rows } = await scratch().pool.query(
			"select name from events order by id",
		);
		const stored = rows.map((r) => r.name as string);
		// Nothing doubled.
		expect(new Set(stored).size).toBe(stored.length);
		// Every accepted event is there.
		const storedSet = new Set(stored);
		const lost = [...acceptedNames].filter((name) => !storedSet.has(name));
		expect(lost).toEqual([]);
		expect(stored.length).toBeGreaterThanOrEqual(accepted);
		expect(stored.length).toBeLessThanOrEqual(names.length);
		// Every row belongs to the site, and the drain ran before the pool closed.
		const owners = await scratch().pool.query(
			"select count(*)::int as n from events where site_id <> $1",
			[siteId],
		);
		expect(owners.rows[0].n).toBe(0);
		// Every stored event has a session, and the sessions count exactly the
		// events that were stored: what the drain wrote is whole.
		const sessions = await scratch().pool.query(
			"select count(*)::int as n, coalesce(sum(events), 0)::int as events from sessions",
		);
		expect(sessions.rows[0].n).toBe(7);
		expect(sessions.rows[0].events).toBe(stored.length);
		const orphans = await scratch().pool.query(
			"select count(*)::int as n from events e where e.session_id is null or e.visitor_id is null or not exists (select 1 from sessions s where s.id = e.session_id)",
		);
		expect(orphans.rows[0].n).toBe(0);
		const perSession = await scratch().pool.query(
			"select count(*)::int as n from sessions s where s.events <> (select count(*) from events e where e.session_id = s.id)",
		);
		expect(perSession.rows[0].n).toBe(0);
		expect(stderr).toContain('"handler":"event buffer"');
		expect(stderr.indexOf('"handler":"event buffer"')).toBeLessThan(
			stderr.indexOf('"handler":"database pool"'),
		);
		expect(stderr).not.toContain("burst_");
	}, 60_000);
});
