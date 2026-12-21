import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveMigrationsDirectory, runMigrations } from "./db/migrate.js";
import { hostileValue } from "./demo/hostile.js";
import { readEventLimits } from "./ingest-limits.js";
import { readNameCaps } from "./name-register.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The CLI (#77) against the real server. It starts the built server on a
 * scratch database, claims it and signs in as a person does, makes a key
 * with the owner's session, and then runs every first command of the built
 * `folkstats` as its own process with that key in its environment.
 * The key is never in a process's argument list, and the only output that
 * holds a key is the standard output of `keys create`, which holds the new
 * one.
 */
const scratch = useScratchDatabase();
const serverEntry = resolve(import.meta.dirname, "../dist/main.js");
const cliEntry = resolve(
	import.meta.dirname,
	"../../../packages/cli/dist/main.js",
);
const READY_MS = 20_000;
/** A guard against a hang only. A miss fails the test. */
const MARKER_MS = 20_000;

let server: ChildProcess | undefined;
let serverLog = "";
/** Each is called when a chunk of the server's log has arrived. */
const logListeners = new Set<() => void>();
let base = "";
let ownerKey = "";
let sessionHeaders: Record<string, string> = {};
let home = "";
/** Every argument list a CLI process was started with. */
const argLists: string[][] = [];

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

async function waitUntilListening(url: string): Promise<void> {
	const deadline = Date.now() + READY_MS;
	while (Date.now() < deadline) {
		try {
			await fetch(`${url}/health`, { signal: AbortSignal.timeout(1_000) });
			return;
		} catch {
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	throw new Error("The server did not start listening in time.");
}

/**
 * The server's log up to and including the line of a request sent now, for a
 * check that something is not in the log (#322). The server writes every line
 * to one stream, and it writes the line of a request before the answer goes
 * out (the first middleware in `app.ts`). So the line of every request that
 * was answered before this call comes before the marker's line, and once the
 * marker's line has arrived, none of them is still on its way. A fixed wait
 * could end before a late line and pass when it should fail. This cannot.
 * Its bound is a guard against a hang, and a miss throws.
 */
async function logThroughMarker(): Promise<string> {
	const answer = await fetch(`${base}/health`);
	await answer.arrayBuffer();
	const id = answer.headers.get("x-request-id");
	if (id === null) throw new Error("The marker request has no request id.");
	const needle = `"request_id":"${id}"`;
	return new Promise((done, fail) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const look = () => {
			const at = serverLog.indexOf(needle);
			const end = at === -1 ? -1 : serverLog.indexOf("\n", at);
			if (end === -1) return;
			clearTimeout(timer);
			logListeners.delete(look);
			done(serverLog.slice(0, end + 1));
		};
		timer = setTimeout(() => {
			logListeners.delete(look);
			fail(new Error("The server never logged the marker request."));
		}, MARKER_MS);
		logListeners.add(look);
		look();
	});
}

/** The writes to the site routes that the request lines of a log name. */
function siteWrites(log: string): number {
	return log
		.split("\n")
		.filter((line) => line.startsWith("{"))
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter(
			(entry) =>
				entry.event === "request" &&
				entry.method !== "GET" &&
				entry.method !== "HEAD" &&
				String(entry.route).startsWith("/v1/sites"),
		).length;
}

/** True when a drops answer has a count for the reason. */
function hasReason(drops: { reasons: unknown[] }, reason: string): boolean {
	return drops.reasons.some(
		(row) => (row as { reason?: unknown }).reason === reason,
	);
}

interface CliResult {
	code: number | null;
	out: string;
	err: string;
}

/** Runs the built CLI as its own process with only the environment given. */
function cli(
	args: string[],
	env: Record<string, string> = {},
	key: string | null = ownerKey,
	/** Standard input, for a command that reads it, such as identify. */
	input?: string,
): Promise<CliResult> {
	argLists.push(args);
	return new Promise((done, reject) => {
		const child = spawn(process.execPath, [cliEntry, ...args], {
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				METRICS_URL: base,
				...(key === null ? {} : { METRICS_API_KEY: key }),
				...env,
			},
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		if (input !== undefined) child.stdin?.end(input);
		let out = "";
		let err = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			err += chunk.toString();
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`folkstats ${args[0]} did not finish in time.`));
		}, 20_000);
		child.on("exit", (code) => {
			clearTimeout(timer);
			done({ code, out, err });
		});
	});
}

beforeAll(async () => {
	for (const entry of [serverEntry, cliEntry]) {
		if (!existsSync(entry)) {
			throw new Error(`${entry} is missing. Run pnpm build first.`);
		}
	}
	await runMigrations({
		pool: scratch().pool,
		directory: resolveMigrationsDirectory(),
	});
	home = mkdtempSync(join(tmpdir(), "mm-cli-itest-"));
	const port = await freePort();
	base = `http://127.0.0.1:${port}`;
	// Built at run time. Nothing here is a real secret.
	const bootstrapToken = randomBytes(24).toString("base64url");
	server = spawn(process.execPath, [serverEntry], {
		env: {
			PATH: process.env.PATH ?? "",
			METRICS_DATABASE_URL: scratch().url,
			METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
			METRICS_BOOTSTRAP_TOKEN: bootstrapToken,
			METRICS_LISTEN_HOST: "127.0.0.1",
			METRICS_LISTEN_PORT: String(port),
			METRICS_DASHBOARD_URL: "http://127.0.0.1:1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	// The server logs to standard error only, so its lines arrive in order.
	server.stdout?.on("data", (chunk: Buffer) => {
		serverLog += chunk.toString();
		for (const listener of logListeners) listener();
	});
	server.stderr?.on("data", (chunk: Buffer) => {
		serverLog += chunk.toString();
		for (const listener of logListeners) listener();
	});
	await waitUntilListening(base);
	const owner = {
		email: "cli-test@example.test",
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
	sessionHeaders = {
		"content-type": "application/json",
		cookie,
		"x-csrf-token": csrf_token,
	};
	// The owner makes the first key, as AGENTS.md says. The CLI has no sign-in.
	const made = await fetch(`${base}/v1/keys`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			cookie,
			"x-csrf-token": csrf_token,
		},
		body: JSON.stringify({
			name: "CLI test",
			scopes: ["read", "manage", "ingest"],
		}),
	});
	if (made.status !== 201) throw new Error(`key create gave ${made.status}`);
	ownerKey = ((await made.json()) as { key: string }).key;
}, 60_000);

afterAll(() => {
	if (server && server.exitCode === null) server.kill("SIGKILL");
	if (home !== "") rmSync(home, { recursive: true, force: true });
});

describe("folkstats against the real server", () => {
	let siteId = "";
	let madeKey = "";
	let madeKeyId = "";
	let ingestKey = "";
	let readKey = "";

	it("prints its version and the server's", async () => {
		const result = await cli(["version", "--json"]);
		expect(result.code, result.err).toBe(0);
		const parsed = JSON.parse(result.out);
		expect(parsed.cli).toMatch(/^\d+\.\d+\.\d+$/);
		expect(parsed.server.status).toBe("degraded");
		expect(typeof parsed.server.version).toBe("string");
	});

	it("creates, lists, shows and updates a site", async () => {
		const created = await cli([
			"sites",
			"create",
			"--retention-months",
			"9",
			"--analytics-mode",
			"extended",
			"--name",
			"CLI shop",
			"--slug",
			"cli-shop",
			"--hostname",
			"cli.example.test",
			"--hostname",
			"www.cli.example.test",
			"--json",
		]);
		expect(created.code, created.err).toBe(0);
		const site = JSON.parse(created.out);
		expect(site.hostnames).toEqual([
			"cli.example.test",
			"www.cli.example.test",
		]);
		siteId = site.id;

		const listed = await cli(["sites", "list", "--json"]);
		expect(listed.code, listed.err).toBe(0);
		expect(
			JSON.parse(listed.out).sites.map((s: { id: string }) => s.id),
		).toEqual([siteId]);
		const human = await cli(["sites", "list"]);
		expect(human.code).toBe(0);
		expect(human.out).toContain("cli-shop");

		const bySlug = await cli(["sites", "show", "cli-shop", "--json"]);
		expect(bySlug.code, bySlug.err).toBe(0);
		expect(JSON.parse(bySlug.out).id).toBe(siteId);
		const byId = await cli(["sites", "show", siteId]);
		expect(byId.code, byId.err).toBe(0);
		expect(byId.out).toContain("cli.example.test");
		expect(byId.out).toContain("extended");
		expect(byId.out).toContain("9 months");

		const updated = await cli([
			"sites",
			"update",
			"cli-shop",
			"--name",
			"CLI shop renamed",
			"--time-zone",
			"Europe/Oslo",
			"--json",
		]);
		expect(updated.code, updated.err).toBe(0);
		expect(JSON.parse(updated.out)).toMatchObject({
			id: siteId,
			name: "CLI shop renamed",
			time_zone: "Europe/Oslo",
		});
	});

	it("changes the settings, archives and restores, and pins and unpins a site", async () => {
		const set = await cli([
			"sites",
			"update",
			"cli-shop",
			"--retention-months",
			"12",
			"--stale-after-minutes",
			"120",
			"--excluded-path",
			"/admin/*",
			"--allowed-param",
			"ref",
			"--json",
		]);
		expect(set.code, set.err).toBe(0);
		expect(JSON.parse(set.out).settings).toEqual({
			excluded_paths: ["/admin/*"],
			analytics_mode: "extended",
			identity_mode: "cookieless",
			cookie_lifetime: "P13M",
			marker_automation: false,
			allowed_params: ["ref"],
			stale_after_minutes: 120,
			retention_months: 12,
			// The lookback window of last touch, at its default (#18).
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			// The limits on rate in force, at their defaults (#66).
			...readEventLimits({}),
			// The caps on names and keys, at their defaults (#180).
			...readNameCaps({}),
			// The privacy choices of a site that never made them (#82).
			require_consent: null,
			respect_gpc: true,
			// Strict mode is off for a site that never chose (#192).
			strict: false,
			// No traits are accepted until the site names them (#178).
			trait_keys: [],
			traits_allow_email: false,
			// Declared bots are counted on a site that never chose (#57).
			bots: "keep",
			bot_thresholds: {},
			default_kinds: ["person"],
			declared_bots: "count",
			// No account id is read from Stripe until the site chooses (#36).
			stripe: {
				account_id_from: "none",
				account_id_key: null,
				require_site_tag: false,
				products: [],
			},
			// No traffic rules until the site writes some (#114).
			traffic_rules: [],
		});
		const kept = await cli([
			"sites",
			"update",
			"cli-shop",
			"--clear-excluded-paths",
			"--json",
		]);
		expect(kept.code, kept.err).toBe(0);
		expect(JSON.parse(kept.out).settings).toEqual({
			excluded_paths: [],
			analytics_mode: "extended",
			identity_mode: "cookieless",
			cookie_lifetime: "P13M",
			marker_automation: false,
			allowed_params: ["ref"],
			stale_after_minutes: 120,
			retention_months: 12,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...readEventLimits({}),
			...readNameCaps({}),
			require_consent: null,
			respect_gpc: true,
			strict: false,
			trait_keys: [],
			traits_allow_email: false,
			bots: "keep",
			bot_thresholds: {},
			default_kinds: ["person"],
			declared_bots: "count",
			stripe: {
				account_id_from: "none",
				account_id_key: null,
				require_site_tag: false,
				products: [],
			},
			traffic_rules: [],
		});
		const range = await cli([
			"sites",
			"update",
			"cli-shop",
			"--stale-after-minutes",
			"1",
		]);
		expect(range.code).toBe(1);
		expect(range.err).toContain("validation_failed");
		// The limits on rate, under the API's own names (#66).
		const limits = await cli([
			"sites",
			"update",
			"cli-shop",
			"--site-event-burst",
			"5000",
			"--address-events-per-minute",
			"900",
			"--json",
		]);
		expect(limits.code, limits.err).toBe(0);
		expect(JSON.parse(limits.out).settings).toMatchObject({
			site_events_per_minute: 6000,
			site_event_burst: 5000,
			address_events_per_minute: 900,
			address_event_burst: 300,
		});
		const outside = await cli([
			"sites",
			"update",
			"cli-shop",
			"--address-event-burst",
			"3601",
		]);
		expect(outside.code).toBe(1);
		expect(outside.err).toContain("validation_failed");
		// The caps on names and keys, under the API's own names (#180).
		const caps = await cli([
			"sites",
			"update",
			"cli-shop",
			"--max-event-names",
			"50",
			"--max-property-keys",
			"40",
			"--json",
		]);
		expect(caps.code, caps.err).toBe(0);
		expect(JSON.parse(caps.out).settings).toMatchObject({
			max_event_names: 50,
			max_property_keys: 40,
		});
		const tooMany = await cli([
			"sites",
			"update",
			"cli-shop",
			"--max-event-names",
			"10001",
		]);
		expect(tooMany.code).toBe(1);
		expect(tooMany.err).toContain("validation_failed");
		// Back to the defaults, which a later test reads.
		const back = await cli([
			"sites",
			"update",
			"cli-shop",
			"--site-event-burst",
			"3000",
			"--address-events-per-minute",
			"600",
			"--max-event-names",
			"500",
			"--max-property-keys",
			"1000",
		]);
		expect(back.code, back.err).toBe(0);

		const pinned = await cli(["sites", "pin", "cli-shop", "--json"]);
		expect(pinned.code, pinned.err).toBe(0);
		expect(JSON.parse(pinned.out)).toEqual({ id: siteId, pinned: true });
		const shownPinned = await cli(["sites", "show", "cli-shop", "--json"]);
		expect(JSON.parse(shownPinned.out).pinned).toBe(true);
		const unpinned = await cli(["sites", "unpin", siteId, "--json"]);
		expect(JSON.parse(unpinned.out)).toEqual({ id: siteId, pinned: false });

		const refused = await cli(["sites", "archive", "cli-shop"]);
		expect(refused.code).toBe(2);
		const archived = await cli([
			"sites",
			"archive",
			"cli-shop",
			"--confirm",
			"--json",
		]);
		expect(archived.code, archived.err).toBe(0);
		expect(JSON.parse(archived.out).archived_at).not.toBeNull();
		const restored = await cli(["sites", "restore", "cli-shop", "--json"]);
		expect(restored.code, restored.err).toBe(0);
		expect(JSON.parse(restored.out).archived_at).toBeNull();
	});

	it("exits 1 with the server's code for a refusal", async () => {
		const taken = await cli([
			"sites",
			"create",
			"--name",
			"Again",
			"--slug",
			"cli-shop",
			"--hostname",
			"again.example.test",
		]);
		expect(taken.code).toBe(1);
		expect(taken.out).toBe("");
		expect(taken.err).toContain("conflict");
	});

	it("lists keys without a key, and makes one that it prints once on standard output", async () => {
		const listed = await cli(["keys", "list", "--json"]);
		expect(listed.code, listed.err).toBe(0);
		const keys = JSON.parse(listed.out).keys as Record<string, unknown>[];
		expect(keys).toHaveLength(1);
		expect(keys[0]).not.toHaveProperty("key");

		const made = await cli([
			"keys",
			"create",
			"--name",
			"Agent for the shop",
			"--scope",
			"read",
			"--site",
			"cli-shop",
			"--json",
		]);
		expect(made.code, made.err).toBe(0);
		const parsed = JSON.parse(made.out);
		expect(parsed.site_id).toBe(siteId);
		expect(parsed.scopes).toEqual(["read"]);
		madeKey = parsed.key;
		madeKeyId = parsed.id;
		expect(madeKey.startsWith("mmk_")).toBe(true);
		expect(made.err).not.toContain(madeKey);
		expect(made.out.split(madeKey)).toHaveLength(2);
	});

	it("reads with the new key, which sees its own site and may not write", async () => {
		const listed = await cli(["sites", "list", "--json"], {}, madeKey);
		expect(listed.code, listed.err).toBe(0);
		expect(JSON.parse(listed.out).sites).toHaveLength(1);
		const write = await cli(
			["sites", "create", "--name", "X", "--slug", "x", "--hostname", "x.test"],
			{},
			madeKey,
		);
		expect(write.code).toBe(1);
		expect(write.err).toContain("forbidden");
	});

	it("does nothing to revoke without --confirm, and revokes with it", async () => {
		const refused = await cli(["keys", "revoke", madeKeyId]);
		expect(refused.code).toBe(2);
		expect((await cli(["sites", "list"], {}, madeKey)).code).toBe(0);

		const revoked = await cli([
			"keys",
			"revoke",
			madeKeyId,
			"--confirm",
			"--json",
		]);
		expect(revoked.code, revoked.err).toBe(0);
		expect(JSON.parse(revoked.out)).toMatchObject({
			id: madeKeyId,
			revoked_count: 1,
		});
		const after = await cli(["sites", "list"], {}, madeKey);
		expect(after.code).toBe(1);
		expect(after.err).toContain("unauthorized");
	});

	it("reads the address and the key from a mode 0600 file, and refuses a looser one without printing it", async () => {
		const dir = join(home, "xdg", "molted-metrics");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "credentials.json");
		writeFileSync(file, JSON.stringify({ url: base, api_key: ownerKey }));
		chmodSync(file, 0o600);
		const fromFile = await cli(
			["sites", "list", "--json"],
			{ XDG_CONFIG_HOME: join(home, "xdg"), METRICS_URL: "" },
			null,
		);
		expect(fromFile.code, fromFile.err).toBe(0);
		chmodSync(file, 0o644);
		const loose = await cli(
			["sites", "list"],
			{ XDG_CONFIG_HOME: join(home, "xdg"), METRICS_URL: "" },
			null,
		);
		expect(loose.code).toBe(2);
		expect(loose.err).toContain("0644");
		expect(loose.err).not.toContain(ownerKey);
	});

	it("sends a server event with an ingest key, once for one idempotency key, and the read key may not", async () => {
		const shown = await cli(["sites", "show", "cli-shop", "--json"]);
		expect(shown.code, shown.err).toBe(0);
		const siteKey = JSON.parse(shown.out).site_key as string;
		const made = await cli([
			"keys",
			"create",
			"--name",
			"Shop backend",
			"--scope",
			"ingest",
			"--site",
			"cli-shop",
			"--json",
		]);
		expect(made.code, made.err).toBe(0);
		ingestKey = JSON.parse(made.out).key;
		const send = [
			"events",
			"send",
			"--site",
			siteKey,
			"--name",
			"signup",
			"--user",
			"acct-1",
			"--property",
			"plan=pro",
			"--idempotency",
			"signup:acct-1",
			"--json",
		];
		const first = await cli(send, {}, ingestKey);
		expect(first.code, first.err).toBe(0);
		expect(JSON.parse(first.out)).toMatchObject({
			accepted: 1,
			duplicates: 0,
			dropped: 0,
			refused: { undeclared_event: 0, event_name_cap: 0 },
		});
		const again = await cli(send, {}, ingestKey);
		expect(JSON.parse(again.out)).toMatchObject({
			accepted: 0,
			duplicates: 1,
			dropped: 0,
			refused: { undeclared_event: 0, event_name_cap: 0 },
		});
		const human = await cli(send.slice(0, -1), {}, ingestKey);
		expect(human.code, human.err).toBe(0);
		expect(human.out).toMatch(/duplicates\s+1/);
		// A key without the ingest scope is refused.
		const reader = await cli([
			"keys",
			"create",
			"--name",
			"Shop reader",
			"--scope",
			"read",
			"--site",
			"cli-shop",
			"--json",
		]);
		expect(reader.code, reader.err).toBe(0);
		readKey = JSON.parse(reader.out).key;
		// Backdate this server-only signup past the actor list's five-second cutoff.
		const marked = await cli(
			[
				"events",
				"send",
				"--site",
				siteKey,
				"--name",
				"signup",
				"--user",
				"acct-api",
				"--kind",
				"agent",
				"--time",
				new Date(Date.now() - 10_000).toISOString(),
				"--json",
			],
			{},
			ingestKey,
		);
		expect(marked.code, marked.err).toBe(0);
		const agents = await cli(
			["actors", "list", "cli-shop", "--kind", "agent", "--json"],
			{},
			readKey,
		);
		expect(agents.code, agents.err).toBe(0);
		expect(JSON.parse(agents.out).rows).toMatchObject([
			{ actor: "acct-api", kind: "agent", sessions: 0 },
		]);

		const refused = await cli(send, {}, readKey);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("forbidden");
		// One event, counted in the events metric and in no visitor.
		const totals = await fetch(`${base}/v1/sites/${siteId}/query/totals`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${ownerKey}`,
			},
			body: JSON.stringify({
				range: { preset: "today" },
				metrics: ["events", "visitors", "sessions"],
			}),
		});
		expect(totals.status).toBe(200);
		const body = (await totals.json()) as {
			metrics: Record<string, number>;
			freshness: { kinds: { server: { state: string } } };
		};
		expect(body.metrics).toEqual({ events: 1, visitors: 0, sessions: 0 });
		expect(body.freshness.kinds.server.state).toBe("fresh");
	});

	it("links the open session of a page view to a user with identify and an ingest key, and the read key may not (#83)", async () => {
		const shown = await cli(["sites", "show", "cli-shop", "--json"]);
		const siteKey = JSON.parse(shown.out).site_key as string;
		const agent = `CliItestBrowser/${randomBytes(4).toString("hex")}`;
		const viewed = await fetch(`${base}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": agent },
			body: JSON.stringify({
				site: siteKey,
				type: "pageview",
				// A host name of the site, or ingest drops it (#66).
				url: "https://cli.example.test/account",
			}),
		});
		expect(viewed.status).toBe(202);
		// The address and the user agent go on standard input, never in an
		// argument (the review of #83).
		const args = ["identify", "--site", siteKey, "--user", "acct-1"];
		const input = `127.0.0.1\n${agent}\n`;
		const first = await cli([...args, "--json"], {}, ingestKey, input);
		expect(first.code, first.err).toBe(0);
		expect(JSON.parse(first.out)).toEqual({ outcome: "linked" });
		const again = await cli(args, {}, ingestKey, input);
		expect(again.code, again.err).toBe(0);
		expect(again.out).toMatch(/outcome\s+already_linked/);
		const none = await cli(
			[...args, "--json"],
			{},
			ingestKey,
			"127.0.0.1\nNoSuchBrowser/1\n",
		);
		expect(JSON.parse(none.out)).toEqual({ outcome: "no_session" });
		for (const list of argLists) expect(list).not.toContain(agent);
		const refused = await cli(args, {}, readKey, input);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("forbidden");
		// The address and the user agent are in no line of the server's log.
		expect(await logThroughMarker()).not.toContain(agent);
	});

	it("reports a page request with page-requests send and an ingest key, and the read key may not (#89)", async () => {
		// A site of its own, so no other test's counts move.
		const created = await cli([
			"sites",
			"create",
			"--name",
			"CLI pages",
			"--slug",
			"cli-pages",
			"--hostname",
			"pages.cli.example.test",
			"--json",
		]);
		expect(created.code, created.err).toBe(0);
		const siteKey = JSON.parse(created.out).site_key as string;
		const made = await cli([
			"keys",
			"create",
			"--name",
			"Pages backend",
			"--scope",
			"ingest",
			"--site",
			"cli-pages",
			"--json",
		]);
		expect(made.code, made.err).toBe(0);
		const pagesKey = JSON.parse(made.out).key as string;
		const agent = `CliItestPageRequest/${randomBytes(4).toString("hex")}`;
		// The address and the user agent go on standard input, never in an
		// argument, as for identify.
		const args = [
			"page-requests",
			"send",
			"--site",
			siteKey,
			"--url",
			"https://pages.cli.example.test/pricing",
		];
		const input = `203.0.113.61\n${agent}\n`;
		const first = await cli([...args, "--json"], {}, pagesKey, input);
		expect(first.code, first.err).toBe(0);
		expect(JSON.parse(first.out)).toEqual({ outcome: "stored", reason: null });
		const other = await cli(
			[...args.slice(0, 4), "--url", "https://pages.cli.example.test/docs"],
			{},
			pagesKey,
			input,
		);
		expect(other.code, other.err).toBe(0);
		expect(other.out).toMatch(/outcome\s+stored/);
		for (const list of argLists) expect(list).not.toContain(agent);
		const refused = await cli(args, {}, readKey, input);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("forbidden");
		// The ingest key of another site may not report for this one.
		const walled = await cli(args, {}, ingestKey, input);
		expect(walled.code).toBe(1);
		expect(walled.err).toContain("forbidden");
		const log = await logThroughMarker();
		expect(log).not.toContain(agent);
		expect(log).not.toContain("203.0.113.61");
	});

	it("names the traits a site takes, sends traits with identify, and shows their keys in the journey and their values only when asked (#178)", async () => {
		// A site of its own, so its drop never reaches the counts of cli-shop
		// that the test of #66 reads, whatever the order.
		const made = await cli([
			"sites",
			"create",
			"--analytics-mode",
			"extended",
			"--name",
			"CLI traits",
			"--slug",
			"cli-traits",
			"--hostname",
			"traits.cli.example.test",
			"--json",
		]);
		expect(made.code, made.err).toBe(0);
		const key = await cli([
			"keys",
			"create",
			"--name",
			"Traits backend",
			"--scope",
			"ingest",
			"--site",
			"cli-traits",
			"--json",
		]);
		expect(key.code, key.err).toBe(0);
		const traitsKey = JSON.parse(key.out).key as string;
		const named = await cli([
			"sites",
			"update",
			"cli-traits",
			"--trait-name",
			"plan",
			"--json",
		]);
		expect(named.code, named.err).toBe(0);
		const site = JSON.parse(named.out) as {
			site_key: string;
			settings: { trait_keys: string[]; traits_allow_email: boolean };
		};
		expect(site.settings.trait_keys).toEqual(["plan"]);
		expect(site.settings.traits_allow_email).toBe(false);
		const markup = "<b>cli-trait-value</b>";
		const sent = await cli(
			[
				"identify",
				"--site",
				site.site_key,
				"--user",
				"acct-traits",
				"--trait",
				`plan=${markup}`,
				"--trait",
				"stray=x",
			],
			{},
			traitsKey,
			"127.0.0.1\nNoBrowserYet/1\n",
		);
		expect(sent.code, sent.err).toBe(0);
		expect(sent.out).toMatch(/traits stored\s+1/);
		expect(sent.out).toMatch(/traits not allowed\s+1/);
		const journey = await cli([
			"actors",
			"journey",
			"cli-traits",
			"--user",
			"acct-traits",
		]);
		expect(journey.code, journey.err).toBe(0);
		expect(journey.out).toMatch(/^plan\s+backend\s+\S+$/m);
		expect(journey.out).not.toContain("cli-trait-value");
		const json = await cli([
			"actors",
			"journey",
			"cli-traits",
			"--user",
			"acct-traits",
			"--json",
		]);
		expect(json.out).not.toContain("cli-trait-value");
		const shown = await cli([
			"actors",
			"journey",
			"cli-traits",
			"--user",
			"acct-traits",
			"--json",
			"--include-untrusted",
		]);
		expect(JSON.parse(shown.out).traits).toMatchObject([
			{ key: "plan", value: markup, source: "backend" },
		]);
		const cleared = await cli([
			"sites",
			"update",
			"cli-traits",
			"--clear-trait-names",
			"--json",
		]);
		expect(JSON.parse(cleared.out).settings.trait_keys).toEqual([]);
	});

	it("shows what ingest dropped for a site and for the install (#66)", async () => {
		const shown = await cli(["sites", "show", "cli-shop", "--json"]);
		const site = JSON.parse(shown.out) as {
			id: string;
			site_key: string;
			settings: Record<string, number>;
		};
		expect(site.settings.address_events_per_minute).toBe(600);
		const send = (body: unknown) =>
			fetch(`${base}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify(body),
			});
		// The unknown site first (#325). A drop is held in memory before its 202
		// goes out, and the counter writes every drop it holds in one statement,
		// one write at a time. So once the site's two drops are readable, the
		// install's, held before them, is readable too. Sent last, it could miss
		// the write that held the site's and land a second later.
		for (const body of [
			{ site: "mm_nosuchsite", type: "pageview", url: "https://x.test/" },
			{ site: site.site_key, type: "pageview", url: "https://elsewhere.test/" },
			{ site: site.site_key, type: "pageview", url: "https://elsewhere.test/" },
		]) {
			expect((await send(body)).status).toBe(202);
		}
		// The counts are written about once a second.
		let drops: { total: number; reasons: unknown[] } = {
			total: 0,
			reasons: [],
		};
		for (let i = 0; i < 40 && drops.total < 2; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			const read = await cli(["sites", "drops", "cli-shop", "--json"]);
			expect(read.code, read.err).toBe(0);
			drops = JSON.parse(read.out);
		}
		expect(drops.reasons).toEqual([
			{ reason: "hostname_not_allowed", count: 2 },
		]);
		const human = await cli(["sites", "drops", "cli-shop"]);
		expect(human.out).toMatch(/hostname_not_allowed\s+2/);
		const install = await cli(["drops", "--json"]);
		expect(install.code, install.err).toBe(0);
		expect(JSON.parse(install.out).reasons).toContainEqual({
			reason: "unknown_site",
			count: 1,
		});
	});

	it("lists the actors of a site with a read key, the signed-in user with its session and its server event, and the ingest key may not (#68)", async () => {
		// The list is taken five seconds before the clock, so the user of the
		// tests above shows with its session once that much time has passed.
		// Its server event can count a moment before the link of its session.
		let rows: { actor: string; type: string; sessions: number }[] = [];
		for (let i = 0; i < 80; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			const read = await cli(
				["actors", "list", "cli-shop", "--range", "today", "--json"],
				{},
				readKey,
			);
			expect(read.code, read.err).toBe(0);
			rows = JSON.parse(read.out).rows;
			if (rows.some((row) => row.actor === "acct-1" && row.sessions > 0)) {
				break;
			}
		}
		const user = rows.find((row) => row.actor === "acct-1");
		expect(user).toMatchObject({ type: "user", sessions: 1, kind: "person" });
		// No crawler or bot visits the site in this test.
		const crawlers = await cli(
			["actors", "list", "cli-shop", "--kind", "crawler,bot", "--json"],
			{},
			readKey,
		);
		expect(crawlers.code, crawlers.err).toBe(0);
		expect(JSON.parse(crawlers.out).rows).toEqual([]);
		const identified = await cli(
			["actors", "list", "cli-shop", "--identified", "true", "--json"],
			{},
			readKey,
		);
		expect(
			JSON.parse(identified.out).rows.map(
				(row: { actor: string }) => row.actor,
			),
		).toEqual(["acct-1"]);
		const human = await cli(["actors", "list", "cli-shop"], {}, readKey);
		expect(human.code, human.err).toBe(0);
		expect(human.out).toMatch(/acct-1\s+user\s+person\s+1/);
		// Named by its id, so the refusal is the list's own and not the lookup's.
		const refused = await cli(["actors", "list", siteId], {}, ingestKey);
		expect(refused.code).toBe(1);
		expect(refused.err).toContain("forbidden");
	});

	it("applies a config file, and a second run sends no write (#82)", async () => {
		const path = join(home, "metrics.config.json");
		const declared = {
			$schema: "./metrics.config.schema.json",
			version: 1,
			site: {
				slug: "cli-config",
				name: "Config shop",
				hostnames: ["config.example.test", "WWW.config.example.test."],
				time_zone: "Europe/Stockholm",
				base_currency: "EUR",
				settings: {
					excluded_paths: ["/admin/*"],
					allowed_params: ["ref_code"],
					stale_after_minutes: 60,
					retention_months: 6,
				},
			},
			privacy: { mode: "extended", require_consent: false, respect_gpc: false },
		};
		writeFileSync(path, JSON.stringify(declared));

		const checked = await cli(["validate", path], {}, null);
		expect(checked.code, checked.err).toBe(0);

		const first = await cli(["apply", path, "--json"]);
		expect(first.code, first.err).toBe(0);
		const created = JSON.parse(first.out);
		expect(created.action).toBe("created");
		expect(created.site).toMatchObject({
			slug: "cli-config",
			name: "Config shop",
			hostnames: ["config.example.test", "www.config.example.test"],
			time_zone: "Europe/Stockholm",
			base_currency: "EUR",
		});
		expect(created.site.settings).toMatchObject({
			excluded_paths: ["/admin/*"],
			allowed_params: ["ref_code"],
			stale_after_minutes: 60,
			retention_months: 6,
			require_consent: false,
			respect_gpc: false,
		});

		// Counted up to a marker, so a late line is never missed (#322). The
		// first run's write is seen, so the count is not blind.
		const before = siteWrites(await logThroughMarker());
		expect(before).toBeGreaterThan(0);
		const second = await cli(["apply", path]);
		expect(second.code, second.err).toBe(0);
		expect(second.out).toContain("Nothing to change.");
		expect(siteWrites(await logThroughMarker())).toBe(before);

		// A change to one declared field sends that field and nothing else.
		declared.site.settings.stale_after_minutes = 120;
		writeFileSync(path, JSON.stringify(declared));
		const third = await cli(["apply", path, "--json"]);
		expect(third.code, third.err).toBe(0);
		expect(JSON.parse(third.out)).toMatchObject({
			action: "changed",
			changed: ["settings.stale_after_minutes"],
		});
		const shown = await cli(["sites", "show", "cli-config", "--json"]);
		expect(JSON.parse(shown.out).settings.stale_after_minutes).toBe(120);

		// The caps on names and keys from the file (#180).
		const settings = declared.site.settings as Record<string, unknown>;
		settings.max_event_names = 500;
		settings.max_property_keys = 40;
		writeFileSync(path, JSON.stringify(declared));
		const fourth = await cli(["apply", path, "--json"]);
		expect(fourth.code, fourth.err).toBe(0);
		expect(JSON.parse(fourth.out)).toMatchObject({
			action: "changed",
			changed: ["settings.max_property_keys"],
		});
		const capped = await cli(["sites", "show", "cli-config", "--json"]);
		expect(JSON.parse(capped.out).settings).toMatchObject({
			max_event_names: 500,
			max_property_keys: 40,
		});
	});

	it("requires consent through the file and respects GPC through the CLI, and ingest drops and counts what has neither (#93)", async () => {
		const path = join(home, "consent.config.json");
		const declared = {
			version: 1,
			site: { slug: "cli-consent", hostnames: ["consent.example.test"] },
			privacy: { require_consent: false, respect_gpc: false },
		};
		writeFileSync(path, JSON.stringify(declared));
		const first = await cli(["apply", path, "--json"]);
		expect(first.code, first.err).toBe(0);
		const siteKey = JSON.parse(first.out).site.site_key as string;
		declared.privacy.require_consent = true;
		writeFileSync(path, JSON.stringify(declared));
		const checked = await cli(["validate", path], {}, null);
		expect(checked.code, checked.err).toBe(0);
		const changed = await cli(["apply", path, "--json"]);
		expect(changed.code, changed.err).toBe(0);
		expect(JSON.parse(changed.out)).toMatchObject({
			action: "changed",
			changed: ["privacy.require_consent"],
		});
		const gpcOn = await cli([
			"sites",
			"update",
			"cli-consent",
			"--respect-gpc",
			"true",
			"--json",
		]);
		expect(gpcOn.code, gpcOn.err).toBe(0);
		expect(JSON.parse(gpcOn.out).settings).toMatchObject({
			require_consent: true,
			respect_gpc: true,
		});
		const send = (body: Record<string, unknown>, gpc = false) =>
			fetch(`${base}/api/event`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					...(gpc ? { "sec-gpc": "1" } : {}),
				},
				body: JSON.stringify({
					site: siteKey,
					type: "pageview",
					url: "https://consent.example.test/",
					...body,
				}),
			});
		expect((await send({})).status).toBe(202);
		expect((await send({ consent: false })).status).toBe(202);
		expect((await send({ consent: true }, true)).status).toBe(202);
		expect((await send({ consent: true })).status).toBe(202);
		// Last, a marker with a reason of its own: a page on a host the site
		// does not have. A drop is held before its 202, and every write holds
		// all that is held. So once the marker is readable, a drop of the event
		// with consent would be too, and the counts below are complete.
		const marker = { consent: true, url: "https://elsewhere.test/" };
		expect((await send(marker)).status).toBe(202);
		// The counts are written about once a second.
		let drops: { total: number; reasons: unknown[] } = {
			total: 0,
			reasons: [],
		};
		for (let i = 0; i < 40 && !hasReason(drops, "hostname_not_allowed"); i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			const read = await cli(["sites", "drops", "cli-consent", "--json"]);
			expect(read.code, read.err).toBe(0);
			drops = JSON.parse(read.out);
		}
		expect(drops.reasons).toEqual(
			expect.arrayContaining([
				{ reason: "consent_missing", count: 2 },
				{ reason: "gpc", count: 1 },
				{ reason: "hostname_not_allowed", count: 1 },
			]),
		);
		expect(drops.total).toBe(4);
		// The header and the mark are read and never written down.
		expect(await logThroughMarker()).not.toMatch(/sec-gpc/i);
	});

	it("reads retained events by kind and preserves overlap after switching back to count (#213)", async () => {
		const slug = "cli-kept",
			host = "kept.example.test";
		const path = join(home, "declared-crawlers.config.json");
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				site: { slug, hostnames: [host] },
				privacy: { require_consent: false },
				traffic: { declared_bots: "keep" },
			}),
		);
		expect((await cli(["validate", path], {}, null)).code).toBe(0);
		const applied = await cli(["apply", path, "--json"]);
		expect(applied.code, applied.err).toBe(0);
		const key = JSON.parse(applied.out).site.site_key;
		const sent = await fetch(`${base}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": "Googlebot/2.1" },
			body: JSON.stringify({
				site: key,
				type: "pageview",
				url: `https://${host}/pricing`,
			}),
		});
		expect(sent.status).toBe(202);
		const counts = async (kind: string) => {
			const result = await cli([
				"query",
				"kinds",
				slug,
				"--kind",
				kind,
				"--metric",
				"events",
				"--json",
			]);
			expect(result.code, result.err).toBe(0);
			return JSON.parse(result.out).rows.map(
				(row: { metrics: { events: number } }) => row.metrics.events,
			);
		};
		await expect.poll(() => counts("crawler"), { timeout: 10000 }).toEqual([1]);
		expect(await counts("person")).toEqual([]);
		const changed = await cli([
			"sites",
			"update",
			slug,
			"--declared-bots",
			"count",
			"--json",
		]);
		expect(changed.code, changed.err).toBe(0);
		const traffic = await cli(["traffic", "rules", slug, "--json"]);
		expect(JSON.parse(traffic.out)).toMatchObject({
			stored_events: 1,
			stored_declared_bots: 1,
		});
		expect(await counts("crawler")).toEqual([1]);
	});

	it("applies traffic rules from the file, shows them with traffic rules, and a second run sends no write (#114)", async () => {
		const path = join(home, "traffic.config.json");
		const declared = {
			version: 1,
			site: { slug: "cli-traffic", hostnames: ["traffic.example.test"] },
			privacy: { require_consent: false },
			traffic: {
				rules: [
					{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
					{ name: "office", action: "internal", address: "2001:DB8:0:0::/32" },
					{ name: "e2e", action: "internal", marker: "e2e-run" },
				],
			},
		};
		writeFileSync(path, JSON.stringify(declared));
		const first = await cli(["apply", path, "--json"]);
		expect(first.code, first.err).toBe(0);
		expect(JSON.parse(first.out).action).toBe("created");
		const shown = await cli(["traffic", "rules", "cli-traffic", "--json"]);
		expect(shown.code, shown.err).toBe(0);
		const traffic = JSON.parse(shown.out);
		// Nothing yet to measure a share against, so it is null (review).
		expect(traffic.rules).toEqual([
			{ ...declared.traffic.rules[0], count: 0, share: null },
			{
				name: "office",
				action: "internal",
				address: "2001:db8::/32",
				count: 0,
				share: null,
			},
			{ ...declared.traffic.rules[2], count: 0, share: null },
		]);
		expect(traffic.counter).not.toBeNull();
		const human = await cli(["traffic", "rules", "cli-traffic"]);
		expect(human.out).toMatch(
			/office\s+address\s+2001:db8::\/32\s+internal\s+0/,
		);
		// The title says no write, so count them, up to a marker (#322).
		const before = siteWrites(await logThroughMarker());
		expect(before).toBeGreaterThan(0);
		const second = await cli(["apply", path]);
		expect(second.code, second.err).toBe(0);
		expect(second.out).toContain("Nothing to change.");
		expect(siteWrites(await logThroughMarker())).toBe(before);
		// A kind as the action is refused by validate, with no server.
		const bad = join(home, "traffic-bad.config.json");
		writeFileSync(
			bad,
			JSON.stringify({
				...declared,
				traffic: { rules: [{ name: "x", action: "person", marker: "m" }] },
			}),
		);
		const refused = await cli(["validate", bad], {}, null);
		expect(refused.code).not.toBe(0);
		expect(`${refused.out}${refused.err}`).toContain("traffic.rules[0].action");
	});

	it.each(["extended", "privacy"] as const)(
		"still fails the consent check of doctor for the site's own traffic without the mark of consent in %s (#114)",
		async (mode) => {
			const path = join(home, "traffic-consent.config.json");
			const declared = {
				version: 1,
				site: {
					slug: `cli-traffic-consent-${mode}`,
					hostnames: [`tc-${mode}.example.test`],
				},
				privacy: { mode, require_consent: true },
				traffic: {
					rules: [{ name: "e2e", action: "internal", marker: "e2e-run" }],
				},
			};
			writeFileSync(path, JSON.stringify(declared));
			const made = await cli(["apply", path, "--json"]);
			expect(made.code, made.err).toBe(0);
			const siteKey = JSON.parse(made.out).site.site_key as string;
			// A developer checks the install from a marked page whose tag lacks
			// data-require-consent, so the event carries no mark of consent.
			const sent = await fetch(`${base}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify({
					site: siteKey,
					type: "pageview",
					url: `https://tc-${mode}.example.test/`,
					marker: "e2e-run",
				}),
			});
			expect(sent.status).toBe(202);
			type Row = {
				id: string;
				site: string | null;
				status: string;
				message: string;
			};
			let consent: Row | undefined;
			// The counts are written about once a second.
			for (let i = 0; i < 40 && consent?.status !== "fail"; i++) {
				if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
				const result = await cli([
					"doctor",
					"--json",
					"--site",
					`cli-traffic-consent-${mode}`,
				]);
				const rows = JSON.parse(result.out) as Row[];
				consent = rows.find((row) => row.id === "consent");
			}
			expect(consent?.status).toBe("fail");
			expect(consent?.message).toContain("traffic rule");
			const traffic = JSON.parse(
				(
					await cli([
						"traffic",
						"rules",
						`cli-traffic-consent-${mode}`,
						"--json",
					])
				).out,
			);
			// Privacy rejects missing consent before evaluating a traffic rule.
			expect(traffic.rules[0].count).toBe(mode === "privacy" ? 0 : 1);
			expect(traffic.stored_events).toBe(0);
		},
	);

	it("fails the traffic rules check of doctor for a rule on a private range while the server trusts no proxy, and the rule really hides the site (#273)", async () => {
		// This server names no trusted proxy, and the test reaches it on
		// loopback, so every request has the address 127.0.0.1, as every request
		// behind a proxy has the proxy's.
		const path = join(home, "traffic-private.config.json");
		const declared = {
			version: 1,
			site: { slug: "cli-traffic-private", hostnames: ["tp.example.test"] },
			privacy: { require_consent: false },
			traffic: {
				rules: [{ name: "office", action: "internal", address: "127.0.0.0/8" }],
			},
		};
		writeFileSync(path, JSON.stringify(declared));
		const made = await cli(["apply", path, "--json"]);
		expect(made.code, made.err).toBe(0);
		const siteKey = JSON.parse(made.out).site.site_key as string;
		// A visitor's page view, which the rule takes.
		const sent = await fetch(`${base}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({
				site: siteKey,
				type: "pageview",
				url: "https://tp.example.test/",
			}),
		});
		expect(sent.status).toBe(202);
		type Row = {
			id: string;
			site: string | null;
			status: string;
			message: string;
			fix: string | null;
		};
		const result = await cli([
			"doctor",
			"--json",
			"--site",
			"cli-traffic-private",
		]);
		expect(result.code, result.err).toBe(1);
		const rows = JSON.parse(result.out) as Row[];
		const found = rows.find((row) => row.id === "traffic_rules");
		expect(found?.status).toBe("fail");
		expect(found?.site).toBe("cli-traffic-private");
		expect(found?.message).toContain("office");
		expect(found?.message).toContain("trusts no proxy");
		expect(found?.fix).toContain("METRICS_TRUSTED_PROXIES");
		expect(result.out).not.toContain("127.0.0.0");
		// The route says the same, and the rule took the page view. The counts
		// are written about once a second.
		let traffic = { trusts_proxies: true, stored_events: -1, total: 0 };
		for (let i = 0; i < 40 && traffic.total < 1; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			traffic = JSON.parse(
				(await cli(["traffic", "rules", "cli-traffic-private", "--json"])).out,
			);
		}
		expect(traffic.trusts_proxies).toBe(false);
		expect(traffic.total).toBe(1);
		expect(traffic.stored_events).toBe(0);
		// With the rule narrowed to an address that is not shared, the check
		// no longer fails. One event is too few to judge a share by, so it is
		// skipped, not passed.
		const narrowed = {
			...declared,
			traffic: {
				rules: [
					{ name: "office", action: "internal", address: "203.0.113.0/24" },
				],
			},
		};
		writeFileSync(path, JSON.stringify(narrowed));
		const applied = await cli(["apply", path, "--json"]);
		expect(applied.code, applied.err).toBe(0);
		const again = JSON.parse(
			(await cli(["doctor", "--json", "--site", "cli-traffic-private"])).out,
		) as Row[];
		expect(again.find((row) => row.id === "traffic_rules")?.status).toBe(
			"skip",
		);
	});

	it("warns in the ids check of doctor for ids questions the server's setup refuses, and never for other origins (#268)", async () => {
		const path = join(home, "ids.config.json");
		const declared = {
			version: 1,
			site: { slug: "cli-ids", hostnames: ["ids.example.test"] },
			privacy: { mode: "extended", require_consent: false },
		};
		writeFileSync(path, JSON.stringify(declared));
		const made = await cli(["apply", path, "--json"]);
		expect(made.code, made.err).toBe(0);
		const siteKey = JSON.parse(made.out).site.site_key as string;
		type Row = {
			id: string;
			site: string | null;
			status: string;
			message: string;
			fix: string | null;
			data?: unknown;
		};
		const ids = async () =>
			(
				JSON.parse(
					(await cli(["doctor", "--json", "--site", "cli-ids"])).out,
				) as Row[]
			).find((row) => row.id === "ids");
		expect((await ids())?.status).toBe("pass");
		const question = `/api/event?site=${encodeURIComponent(siteKey)}`;
		// Five pages on another origin ask for the ids, as a copied page or a
		// translation proxy does. Each is refused and counted, and none warns.
		for (let i = 0; i < 5; i++) {
			const asked = await fetch(`${base}${question}`, {
				headers: { origin: "https://elsewhere.example.test" },
			});
			expect(asked.status).toBe(200);
			expect(await asked.json()).toEqual({ ids: null });
		}
		// The counts are written about once a second.
		const counted = async (key: string, n: number) => {
			let row = await ids();
			for (
				let i = 0;
				i < 40 && (row?.data as Record<string, number>)?.[key] !== n;
				i++
			) {
				await new Promise((done) => setTimeout(done, 250));
				row = await ids();
			}
			return row;
		};
		const foreign = await counted("ids_origin_refused", 5);
		expect(foreign?.status).toBe("pass");
		expect(foreign?.message).toContain("other origins");
		// Five questions through a name the server does not take, as a proxy
		// that sends the wrong Host makes every page do. Each is a 403 the
		// server's setup made.
		const port = new URL(base).port;
		for (let i = 0; i < 5; i++) {
			const status = await new Promise<number>((done, fail) => {
				const sent = request(
					{
						host: "127.0.0.1",
						port,
						path: question,
						headers: { host: "wrong-name.example.test" },
					},
					(res) => {
						res.resume();
						done(res.statusCode ?? 0);
					},
				);
				sent.on("error", fail);
				sent.end();
			});
			expect(status).toBe(403);
		}
		const found = await counted("ids_setup_refused", 5);
		expect(found?.status).toBe("warn");
		expect(found?.site).toBe("cli-ids");
		expect(found?.message).toContain("5 ids questions");
		expect(found?.message).toContain(
			"cannot be attributed through the session",
		);
		expect(found?.fix).toContain("packages/web/README.md");
		const whole = await cli(["doctor", "--site", "cli-ids"]);
		expect(whole.out).toMatch(/WARN\s+ids \(cli-ids\)/);
		expect(whole.out).not.toContain("elsewhere.example.test");
		expect(whole.out).not.toContain("wrong-name.example.test");
	});

	/**
	 * A site with a marker rule and an ingest key for its backend, and the
	 * requests and reads of the tests of #289. `backendAddress` is the
	 * address the backend passes on with each report. The server reached on
	 * loopback sees every browser request from 127.0.0.1.
	 */
	async function markerSite(slug: string, backendAddress: string) {
		const host = `${slug}.example.test`;
		const path = join(home, `${slug}.config.json`);
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				site: { slug, hostnames: [host] },
				privacy: { require_consent: false },
				traffic: {
					rules: [{ name: "e2e", action: "internal", marker: "e2e-run" }],
				},
			}),
		);
		const made = await cli(["apply", path, "--json"]);
		expect(made.code, made.err).toBe(0);
		const siteKey = JSON.parse(made.out).site.site_key as string;
		const keyMade = await cli([
			"keys",
			"create",
			"--name",
			`${slug} backend`,
			"--scope",
			"ingest",
			"--site",
			slug,
			"--json",
		]);
		expect(keyMade.code, keyMade.err).toBe(0);
		const backendKey = JSON.parse(keyMade.out).key as string;
		const agent = `CliItestMarker/${randomBytes(4).toString("hex")}`;
		type Row = {
			id: string;
			status: string;
			message: string;
			fix: string | null;
			data?: Record<string, unknown>;
		};
		const markerRow = async () =>
			(
				JSON.parse(
					(await cli(["doctor", "--json", "--site", slug])).out,
				) as Row[]
			).find((row) => row.id === "marker_rules");
		return {
			agent,
			markerRow,
			/**
			 * Polls until the check answers `status`. Only for a status the
			 * traffic counter decides, after `settleDrops`, because the counter
			 * writes about once a second.
			 */
			until: async (status: string) => {
				let row = await markerRow();
				for (let i = 0; i < 40 && row?.status !== status; i++) {
					await new Promise((done) => setTimeout(done, 250));
					row = await markerRow();
				}
				return row;
			},
			report: async (
				page: string,
				options: { marker?: string; address?: string; agent?: string } = {},
			) => {
				const sent = await cli(
					[
						"page-requests",
						"send",
						"--site",
						siteKey,
						"--url",
						`https://${host}${page}`,
						...(options.marker === undefined
							? []
							: ["--marker", options.marker]),
						"--json",
					],
					{},
					backendKey,
					`${options.address ?? backendAddress}\n${options.agent ?? agent}\n`,
				);
				expect(sent.code, sent.err).toBe(0);
				return JSON.parse(sent.out).outcome as string;
			},
			browser: async (page: string) => {
				const sent = await fetch(`${base}/api/event`, {
					method: "POST",
					headers: { "content-type": "text/plain", "user-agent": agent },
					body: JSON.stringify({
						site: siteKey,
						type: "pageview",
						url: `https://${host}${page}`,
						marker: "e2e-run",
					}),
				});
				expect(sent.status).toBe(202);
			},
			/**
			 * A marker drop of a reason of its own, a page on a host the site
			 * lacks, and a wait until the site's drops show it (#356). A drop is
			 * held before its 202 and every write holds all that is held, so
			 * once the marker is readable, every drop of the requests before it
			 * is too, and a read of the check is not ahead of a late drop.
			 */
			settleDrops: (() => {
				let sent = 0;
				return async () => {
					sent++;
					const marker = await fetch(`${base}/api/event`, {
						method: "POST",
						headers: { "content-type": "text/plain" },
						body: JSON.stringify({
							site: siteKey,
							type: "pageview",
							url: "https://elsewhere.test/",
						}),
					});
					expect(marker.status).toBe(202);
					let drops: { reasons: { reason: string; count: number }[] } = {
						reasons: [],
					};
					const seen = () =>
						drops.reasons.find((row) => row.reason === "hostname_not_allowed")
							?.count ?? 0;
					for (let i = 0; i < 40 && seen() < sent; i++) {
						if (i > 0) await new Promise((done) => setTimeout(done, 250));
						const read = await cli(["sites", "drops", slug, "--json"]);
						expect(read.code, read.err).toBe(0);
						drops = JSON.parse(read.out);
					}
					expect(seen()).toBe(sent);
				};
			})(),
		};
	}

	it("warns in the marker rules check of doctor once a marked page view is lost to a page request reported without the marker (#289)", async () => {
		// The backend passes on the address the browser's request came from.
		const s = await markerSite("cli-marker", "127.0.0.1");
		// Nothing reported yet, so there is nothing to see. Never a pass.
		expect((await s.markerRow())?.status).toBe("skip");
		// A visitor's page, reported and stored, so the site reports page
		// requests. Another visitor, so it pairs with nothing below.
		expect(
			await s.report("/visitor", {
				address: "203.0.113.62",
				agent: "CliItestVisitor/1.0",
			}),
		).toBe("stored");
		// A team page whose backend passes the marker on. It is counted under
		// the rule, the page view is its duplicate, and the check passes.
		expect(await s.report("/team", { marker: "e2e-run" })).toBe("internal");
		await s.browser("/team");
		// Every drop so far is readable before the pass is read (review).
		await s.settleDrops();
		const passed = await s.until("pass");
		expect(passed?.status).toBe("pass");
		expect(passed?.message).toContain("marker rule e2e");
		expect(passed?.data?.duplicate_marked_page_view).toBe(0);
		// A team page whose backend forgets the marker. Its report is stored as
		// a visit, and the marked page view of it is lost, so the check warns.
		expect(await s.report("/forgot")).toBe("stored");
		await s.browser("/forgot");
		await s.settleDrops();
		const warned = await s.markerRow();
		expect(warned?.status).toBe("warn");
		expect(warned?.data?.duplicate_marked_page_view).toBe(1);
		expect(warned?.message).toContain("duplicate_marked_page_view");
		expect(warned?.message).toContain("beside the 1 lost");
		expect(warned?.fix).toContain("--marker");
		const whole = await cli(["doctor", "--site", "cli-marker"]);
		expect(whole.out).toMatch(/WARN\s+marker_rules \(cli-marker\)/);
		expect(whole.out).not.toContain("e2e-run");
		expect(whole.out).not.toContain(s.agent);
	});

	it("is blind in the marker rules check of doctor, never a pass, when the backend passes on another address and no page is paired (#289, review)", async () => {
		// The backend passes on its load balancer's address, and the browser's
		// requests come from 127.0.0.1, so the two halves of a page have two
		// visitor ids and are never paired.
		const s = await markerSite("cli-marker-unpaired", "203.0.113.80");
		for (const page of ["/a", "/b", "/c"]) {
			// Without the marker, so each is stored as a visit.
			expect(await s.report(page)).toBe("stored");
			await s.browser(page);
		}
		await s.settleDrops();
		const found = await s.until("blind");
		expect(found?.status).toBe("blind");
		expect(found?.message).toContain(
			"The server counted no duplicate page views",
		);
		expect(found?.fix).toContain(
			"the address and the user agent of the browser's own request",
		);
	});

	it("applies a tracking plan and strict mode, a second run sends no write, and ingest holds events to it at once (#192)", async () => {
		const path = join(home, "plan.config.json");
		const declared = {
			version: 1,
			site: { slug: "cli-plan", hostnames: ["plan.example.test"] },
			privacy: { mode: "extended", require_consent: false },
			tracking_plan: {
				strict: true,
				page_properties: {
					section: { type: "string", description: "The part of the site." },
				},
				events: {
					signup: {
						description: "A person finished signing up.",
						properties: {
							plan: { type: "string", description: "The plan they chose." },
						},
					},
				},
			},
		};
		writeFileSync(path, JSON.stringify(declared));

		const first = await cli(["apply", path, "--json"]);
		expect(first.code, first.err).toBe(0);
		expect(JSON.parse(first.out).action).toBe("created");
		const shown = await cli(["sites", "tracking-plan", "cli-plan", "--json"]);
		expect(shown.code, shown.err).toBe(0);
		const plan = JSON.parse(shown.out);
		expect(plan).toMatchObject({
			strict: true,
			page_properties: declared.tracking_plan.page_properties,
			events: declared.tracking_plan.events,
		});
		const human = await cli(["sites", "tracking-plan", "cli-plan"]);
		expect(human.out).toMatch(/signup\s+plan\s+string\s+The plan they chose\./);

		// The writes to the site and plan routes, counted up to a marker (#322).
		const before = siteWrites(await logThroughMarker());
		expect(before).toBeGreaterThan(0);
		const second = await cli(["apply", path]);
		expect(second.code, second.err).toBe(0);
		expect(second.out).toContain("Nothing to change.");
		expect(siteWrites(await logThroughMarker())).toBe(before);

		// Ingest holds the site's browser events to the plan, with no restart.
		const site = JSON.parse(
			(await cli(["sites", "show", "cli-plan", "--json"])).out,
		) as { id: string; site_key: string };
		const send = (body: Record<string, unknown>) =>
			fetch(`${base}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify({ site: site.site_key, ...body }),
			});
		await send({ type: "event", name: "other" });
		await send({ type: "event", name: "signup", properties: { plan: 1 } });
		let reasons: unknown[] = [];
		for (let i = 0; i < 40 && reasons.length < 2; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			const read = await cli(["sites", "drops", "cli-plan", "--json"]);
			reasons = JSON.parse(read.out).reasons;
		}
		expect(reasons).toEqual([
			{ reason: "property_type", count: 1 },
			{ reason: "undeclared_event", count: 1 },
		]);

		// A change of the file reaches ingest at once, through apply.
		declared.tracking_plan.events = {
			...declared.tracking_plan.events,
			other: { description: "Now declared.", properties: {} },
		} as typeof declared.tracking_plan.events;
		writeFileSync(path, JSON.stringify(declared));
		const third = await cli(["apply", path, "--json"]);
		expect(JSON.parse(third.out)).toMatchObject({
			action: "changed",
			changed: ["tracking_plan"],
		});
		await send({ type: "event", name: "other" });
		await send({ type: "event", name: "nope" });
		// Last, a marker with a reason of its own: a page on a host the site
		// does not have. A wrong drop of the declared event would share its
		// reason with the undeclared one, so neither of them can be the marker.
		// A drop is held before its 202, and every write holds all that is held,
		// so once the marker is readable, the counts below are complete.
		await send({ type: "pageview", url: "https://elsewhere.test/" });
		let after: { total: number; reasons: unknown[] } = {
			total: 0,
			reasons: [],
		};
		for (let i = 0; i < 40 && !hasReason(after, "hostname_not_allowed"); i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			after = JSON.parse(
				(await cli(["sites", "drops", "cli-plan", "--json"])).out,
			);
		}
		expect(after.reasons).toEqual(
			expect.arrayContaining([
				{ reason: "undeclared_event", count: 2 },
				{ reason: "property_type", count: 1 },
				{ reason: "hostname_not_allowed", count: 1 },
			]),
		);
		expect(after.total).toBe(4);
	});

	it("refuses a Stripe key in an argument before anything is sent, and stores no secret (#42)", async () => {
		// Built at run time, never a literal. It is never in argLists, so the
		// scan below stays about keys of this install.
		const stripeKey = ["rk", "test", randomBytes(16).toString("hex")].join("_");
		const child = await new Promise<CliResult>((done) => {
			const proc = spawn(
				process.execPath,
				[
					cliEntry,
					"stripe",
					"connect",
					"cli-shop",
					"--mode",
					"test",
					"--key",
					stripeKey,
				],
				{
					env: {
						PATH: process.env.PATH ?? "",
						HOME: home,
						METRICS_URL: base,
						METRICS_API_KEY: ownerKey,
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			let out = "";
			let err = "";
			proc.stdout?.on("data", (c: Buffer) => {
				out += c.toString();
			});
			proc.stderr?.on("data", (c: Buffer) => {
				err += c.toString();
			});
			proc.on("exit", (code) => done({ code, out, err }));
		});
		expect(child.code).toBe(2);
		expect(child.err).toContain("never from an argument");
		expect(child.err).not.toContain(stripeKey);
		expect(await logThroughMarker()).not.toContain(stripeKey);
		const shown = await cli(["sites", "show", "cli-shop", "--json"]);
		const id = JSON.parse(shown.out).id as string;
		const held = await fetch(`${base}/v1/sites/${id}/stripe`, {
			headers: { authorization: `Bearer ${ownerKey}` },
		});
		const body = (await held.json()) as {
			modes: { test: { secret_held: boolean } };
		};
		expect(body.modes.test.secret_held).toBe(false);
	});

	it("never put a key in an argument list or in the server's log", async () => {
		expect(argLists.length).toBeGreaterThan(15);
		for (const args of argLists) {
			for (const arg of args) {
				expect(arg.startsWith("mmk_")).toBe(false);
				expect(arg).not.toContain(ownerKey);
				if (madeKey !== "") expect(arg).not.toContain(madeKey);
				if (ingestKey !== "") expect(arg).not.toContain(ingestKey);
				if (readKey !== "") expect(arg).not.toContain(readKey);
			}
		}
		// Up to a marker, so the lines of the last requests above are in it.
		const log = await logThroughMarker();
		expect(log.length).toBeGreaterThan(0);
		expect(log).not.toContain(ownerKey);
		expect(log).not.toContain(madeKey);
		expect(ingestKey).not.toBe("");
		expect(log).not.toContain(ingestKey);
		expect(readKey).not.toBe("");
		expect(log).not.toContain(readKey);
	});
});

/**
 * `doctor` (#97) against the real server. The server of the tests above has a
 * dashboard that does not answer, so it reports itself degraded, and `doctor`
 * must fail its first check for that and still say what the others saw. A
 * second server on the same database has a dashboard that answers. Against it
 * every check passes once the site's host names have each had a real browser
 * event, and a test event travels from ingest to a read. The first check is
 * driven to fail with a real server, and its fail and blind cases are in the
 * unit tests.
 */
describe("folkstats doctor against the real server", () => {
	let dashboard: ReturnType<typeof createHttpServer> | undefined;
	let healthy: ChildProcess | undefined;
	let healthyUrl = "";
	let siteKey = "";

	beforeAll(async () => {
		// The dashboard answers a HEAD for its up file, as the probe asks.
		dashboard = createHttpServer((_req, res) => {
			res.writeHead(200);
			res.end();
		});
		await new Promise<void>((done) =>
			dashboard?.listen(0, "127.0.0.1", () => done()),
		);
		const dashboardPort = (dashboard.address() as { port: number }).port;
		const port = await freePort();
		healthyUrl = `http://127.0.0.1:${port}`;
		healthy = spawn(process.execPath, [serverEntry], {
			env: {
				PATH: process.env.PATH ?? "",
				METRICS_DATABASE_URL: scratch().url,
				METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
				METRICS_BOOTSTRAP_TOKEN: randomBytes(24).toString("base64url"),
				METRICS_LISTEN_HOST: "127.0.0.1",
				METRICS_LISTEN_PORT: String(port),
				METRICS_DASHBOARD_URL: `http://127.0.0.1:${dashboardPort}`,
			},
			stdio: ["ignore", "ignore", "ignore"],
		});
		await waitUntilListening(healthyUrl);
		const shown = await cli(["sites", "show", "cli-shop", "--json"]);
		siteKey = JSON.parse(shown.out).site_key as string;
	}, 60_000);

	afterAll(async () => {
		if (healthy && healthy.exitCode === null) healthy.kill("SIGKILL");
		await new Promise<void>((done) => {
			dashboard?.closeAllConnections();
			dashboard?.close(() => done());
			if (dashboard === undefined) done();
		});
	});

	type Row = {
		id: string;
		site: string | null;
		status: string;
		message: string;
	};
	const doctor = async (url: string, extra: string[] = []) => {
		const result = await cli(
			["doctor", "--json", "--site", "cli-shop", ...extra],
			{ METRICS_URL: url },
		);
		return { ...result, rows: JSON.parse(result.out) as Row[] };
	};
	const status = (rows: Row[], id: string) =>
		rows.find((row) => row.id === id)?.status;

	it("fails the server check of a degraded server, exits 1, and still says what the others saw", async () => {
		const result = await doctor(base);
		expect(result.code, result.err).toBe(1);
		expect(status(result.rows, "server")).toBe("fail");
		expect(result.rows.find((r) => r.id === "server")?.message).toContain(
			"dashboard",
		);
		// The database is migrated, and the round trip works, on any server.
		expect(status(result.rows, "migrations")).toBe("pass");
		expect(status(result.rows, "test_event")).toBe("pass");
	});

	it("passes the server, the migrations and the round trip, and fails a host name that never had a browser event and a consent choice nobody made", async () => {
		const result = await doctor(healthyUrl);
		expect(status(result.rows, "server")).toBe("pass");
		expect(status(result.rows, "migrations")).toBe("pass");
		expect(status(result.rows, "test_event")).toBe("pass");
		expect(status(result.rows, "hostnames")).toBe("fail");
		expect(status(result.rows, "consent")).toBe("fail");
		expect(result.code).toBe(1);
		const text = await cli(["doctor", "--site", "cli-shop"], {
			METRICS_URL: healthyUrl,
		});
		expect(text.out).toContain("age is unknown");
		expect(text.out).toContain("proves ingest works");
	});

	it("passes host names but lacks address evidence once each host name has had a real browser event and a person made the consent choice, and the test event made none", async () => {
		const decided = await cli([
			"sites",
			"update",
			"cli-shop",
			"--require-consent",
			"false",
		]);
		expect(decided.code, decided.err).toBe(0);
		for (const host of ["cli.example.test", "www.cli.example.test"]) {
			const sent = await fetch(`${healthyUrl}/api/event`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": `DoctorItest/${randomBytes(4).toString("hex")}`,
				},
				body: JSON.stringify({
					site: siteKey,
					type: "pageview",
					url: `https://${host}/`,
				}),
			});
			expect(sent.status).toBe(202);
		}
		// The server writes events within about a second.
		const deadline = Date.now() + 8_000;
		let result = await doctor(healthyUrl);
		while (result.code !== 0 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 300));
			result = await doctor(healthyUrl);
		}
		expect(result.code, JSON.stringify(result.rows)).toBe(0);
		expect(result.rows.map((r) => [r.id, r.status])).toEqual([
			["server", "pass"],
			["release", "blind"],
			["migrations", "pass"],
			["one_address", "blind"],
			["hostnames", "pass"],
			["test_event", "pass"],
			["consent", "pass"],
			["privacy_review", "warn"],
			// The site's sessions and their events, written by ingest, hold the
			// four invariants (#185).
			["invariants", "pass"],
			// No site holds an identify secret yet, so nothing is sealed and
			// there is nothing to see (#186). Never a pass.
			["encryption_key", "skip"],
			// The jobs this server ran when it started, and its heartbeat (#63).
			["jobs", "pass"],
			["email_outbox", "pass"],
			["email_sender", "skip"],
			["silence", "skip"],
			// The site has no traffic rules, so no rule can hide it and there is
			// nothing to see (#273). Never a pass.
			["traffic_rules", "skip"],
			["declared_bots", "pass"],
			// No ids question of the site was refused for its origin (#268).
			["ids", "pass"],
			// The site has no marker rule, so nothing can be lost (#289).
			["marker_rules", "skip"],
			// No site holds a Stripe signing secret, so there is nothing to see
			// (#42). Never a pass.
			["stripe", "skip"],
			["stripe_shared", "skip"],
			["reconcile", "skip"],
		]);
		// The jobs check (#63) passes because this server ran its jobs when it
		// started.
		expect(status(result.rows, "jobs")).toBe("pass");
		expect(result.rows.find((row) => row.id === "jobs")?.message).toContain(
			"purge last succeeded at",
		);
		// The test events of every run above are in no report: the site's
		// page views are the two real ones and the one of an earlier test.
		const site = JSON.parse(
			(await cli(["sites", "show", "cli-shop", "--json"])).out,
		);
		// Reproduce a run crossing the site's midnight (#615). Move only
		// the earlier account page view for this read, then restore it.
		const pool = scratch().pool;
		const earlier = await pool.query<{ id: string; original: string }>(
			`update events set received_at=date_trunc('day',received_at,$2)-interval '1 second'
             where site_id=$1 and type='pageview' and path='/account'
             returning id,old.received_at::text as original`,
			[site.id, site.time_zone],
		);
		expect(earlier.rowCount).toBe(1);
		const view = earlier.rows[0];
		if (!view) throw Error("Missing account page view.");
		try {
			const totals = await fetch(
				`${healthyUrl}/v1/sites/${site.id}/query/totals`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${ownerKey}`,
					},
					body: JSON.stringify({
						range: { preset: "7d" },
						metrics: ["pageviews", "events"],
					}),
				},
			);
			const body = (await totals.json()) as { metrics: Record<string, number> };
			expect(body.metrics.pageviews).toBe(3);
		} finally {
			await pool.query(
				"update events set received_at=$3 where site_id=$1 and id=$2",
				[site.id, view.id, view.original],
			);
		}
	});

	it("warns about the single loopback address in the real doctor (#85)", async () => {
		for (let i = 1; i <= 50; i++) {
			const response = await fetch(`${healthyUrl}/api/event`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": "DoctorItest/1",
					"x-forwarded-for": `198.51.100.${i}`,
				},
				body: JSON.stringify({
					site: siteKey,
					type: "pageview",
					url: "https://cli.example.test/",
					consent: true,
				}),
			});
			expect(response.status).toBe(202);
		}
		const result = await doctor(healthyUrl);
		expect(status(result.rows, "one_address")).toBe("warn");
		expect(result.out).not.toContain("198.51.100");
	});
	it("passes the encryption key on the server that sealed a secret, and fails it, naming the site, on a server with another key (#186)", async () => {
		const id = JSON.parse(
			(await cli(["sites", "show", "cli-shop", "--json"])).out,
		).id as string;
		// Made on the healthy server, so sealed with its key. The answer holds
		// the secret once and is not kept.
		const made = await fetch(`${healthyUrl}/v1/sites/${id}/identify-secret`, {
			method: "POST",
			headers: { authorization: `Bearer ${ownerKey}` },
		});
		expect(made.status).toBe(200);
		await made.arrayBuffer();
		const same = await doctor(healthyUrl);
		const row = (rows: Row[]) => rows.find((r) => r.id === "encryption_key");
		expect(row(same.rows)?.status, same.err).toBe("pass");
		// The first server of this file shares the database and was started
		// with another METRICS_ENCRYPTION_KEY, as after a new .env.
		const other = await doctor(base);
		expect(row(other.rows)?.status, other.err).toBe("fail");
		expect(row(other.rows)?.message).toContain("cli-shop");
		expect(other.code).toBe(1);
	});

	it("is blind for a server that is not there, exits 0 and passes nothing", async () => {
		const port = await freePort();
		const result = await cli(["doctor", "--json"], {
			METRICS_URL: `http://127.0.0.1:${port}`,
		});
		expect(result.code, result.err).toBe(0);
		const rows = JSON.parse(result.out) as Row[];
		expect(rows.map((row) => [row.id, row.status])).toEqual([
			["server", "blind"],
			["release", "skip"],
			["migrations", "skip"],
			["one_address", "skip"],
			["hostnames", "skip"],
			["test_event", "skip"],
			["consent", "skip"],
			["privacy_review", "skip"],
			["invariants", "skip"],
			["encryption_key", "skip"],
			["jobs", "skip"],
			["email_outbox", "skip"],
			["email_sender", "skip"],
			["silence", "skip"],
			["traffic_rules", "skip"],
			["declared_bots", "skip"],
			["ids", "skip"],
			["marker_rules", "skip"],
			["search_sync", "skip"],
			["search_console", "skip"],
			["stripe", "skip"],
			["stripe_shared", "skip"],
			["polar", "skip"],
			["reconcile", "skip"],
		]);
	});
});

describe("funnel definitions", () => {
	const funnel = {
		slug: "join",
		name: "Signup funnel",
		steps: [
			{ path: "/prices/*" },
			{ event: "signup", filters: [{ key: "plan", value: "untrusted-plan" }] },
		],
	};
	async function requestApi(
		path: string,
		method = "GET",
		input?: unknown,
		key = ownerKey,
	) {
		return fetch(`${base}/v1/sites${path}`, {
			method,
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${key}`,
			},
			...(input === undefined ? {} : { body: JSON.stringify(input) }),
		});
	}
	async function site(slug: string) {
		const made = await requestApi("", "POST", {
			slug,
			name: slug,
			settings: { analytics_mode: "extended" },
			hostnames: [`${slug}.test`],
		});
		expect(made.status).toBe(201);
		return ((await made.json()) as { id: string }).id;
	}

	it("reads reports through a scoped read key while hiding #19 hostile text and respecting Privacy #100", async () => {
		const id = await site("reports-shop");
		const other = await site("reports-other");
		const privacy = await requestApi("", "POST", {
			slug: "report-private",
			name: "Private",
			hostnames: ["report-private.test"],
		});
		expect(privacy.status).toBe(201);
		const priv = ((await privacy.json()) as { id: string }).id;
		const readKey = JSON.parse(
			(
				await cli([
					"keys",
					"create",
					"--name",
					"Read statistics",
					"--scope",
					"read",
					"--site",
					id,
					"--json",
				])
			).out,
		).key;
		const read = (command: string, ...args: string[]) =>
			cli(["query", command, id, ...args, "--json"], {}, readKey);
		const siteKey = (
			(await (await requestApi(`/${id}`)).json()) as { site_key: string }
		).site_key;
		expect(
			(
				await requestApi(`/${id}/tracking-plan`, "PUT", {
					events: {
						signup: {
							description: "Join",
							properties: { label: { type: "string", description: "Offer" } },
						},
					},
					page_properties: {},
				})
			).status,
		).toBe(200);
		expect((await requestApi(`/${id}/funnels`, "POST", funnel)).status).toBe(
			201,
		);
		const text = hostileValue("property_value", "script_tag");
		const name = hostileValue("event_name", "formula_equals");
		for (const event of [name, "signup"]) {
			const sent = await cli([
				"events",
				"send",
				"--site",
				siteKey,
				"--name",
				event,
				"--user",
				"example",
				"--property",
				`label=${text}`,
				"--time",
				new Date(Date.now() - 60_000).toISOString(),
				"--json",
			]);
			expect(sent.code, sent.err).toBe(0);
			expect(JSON.parse(sent.out).accepted).toBe(1);
		}
		for (const [command, ...args] of [
			["overview"],
			["overview", "--interval", "day", "--history", "combined"],
			["pages"],
			["sources"],
			["events"],
			["visitors"],
			["funnel", "join"],
			["journey", "example"],
		]) {
			const result = await read(command ?? "", ...args);
			expect(result.code, result.err).toBe(0);
			expect(result.out).not.toContain(text);
			expect(result.out).not.toContain(name);
			expect(JSON.parse(result.out).site_id).toBe(id);
		}
		const clean = await read("events");
		expect(clean.out).toContain("signup");
		const shown = await read("journey", "example", "--include-untrusted");
		const data = JSON.parse(shown.out);
		expect(data.items).toContainEqual(
			expect.objectContaining({ name: { untrusted: true, value: name } }),
		);
		expect(data.items).toContainEqual(
			expect.objectContaining({
				name: "signup",
				properties: [
					{
						declared: true,
						key: "label",
						value: { untrusted: true, value: text },
					},
				],
			}),
		);
		expect((await cli(["query", "overview", other], {}, readKey)).code).toBe(1);
		expect(
			(await cli(["query", "visitors", priv, "--include-untrusted"])).code,
		).toBe(1);
		expect((await cli(["query", "pages", priv])).code).toBe(0);
	});

	it("previews a Privacy notice through the built CLI and leaves the live site unchanged (#407)", async () => {
		const file = join(home, "notice.json");
		const site = {
			slug: "notice",
			name: "never-echo",
			hostnames: ["notice.example"],
		};
		const config = {
			version: 1,
			site,
			privacy: { mode: "privacy", require_consent: false },
		};
		writeFileSync(file, JSON.stringify(config));
		const made = await cli(["apply", file, "--json"]);
		expect(made.code, made.err).toBe(0);
		writeFileSync(
			file,
			JSON.stringify({ ...config, privacy: { require_consent: true } }),
		);
		const args = ["privacy", "notice", site.slug];
		const report = await cli([...args, "--preview", file, "--json"]);
		expect(report.code, report.err).toBe(0);
		expect(report.out).not.toContain("never-echo");
		expect(JSON.parse(report.out)).toMatchObject({
			live: { settings: { require_consent: false } },
			proposal: {
				changed: ["require_consent"],
				draft: { settings: { require_consent: true } },
			},
		});
		expect(
			JSON.parse((await cli([...args, "--json"])).out).live.settings
				.require_consent,
		).toBe(false);
		expect((await cli([...args, "--preview", file])).out).toContain(
			"Proposed policy",
		);
		const read = async () =>
			JSON.parse((await cli([...args, "--json"])).out).review;
		const first = await read();
		expect(first.state).toBe("never");
		const acknowledge = ["privacy", "review", site.slug, first.revision];
		expect((await cli(acknowledge)).code).toBe(0);
		expect((await read()).state).toBe("current");
		expect((await cli(["apply", file])).code).toBe(0);
		const stale = await read();
		expect(stale).toMatchObject({
			state: "changed",
			changes: ["When visits need consent"],
		});
		expect((await cli(acknowledge)).code).toBe(1);
		expect((await cli(["apply", file])).code).toBe(0);
		expect(await read()).toEqual(stale);
	});

	it("defaults config to Privacy, refuses changes before writes, and pulls the same mode #405", async () => {
		const path = join(home, "privacy-config.json");
		const slug = "fresh-privacy";
		const declared = {
			version: 1,
			site: { slug, hostnames: ["fresh.example.test"] },
			privacy: { require_consent: false },
		};
		writeFileSync(path, JSON.stringify(declared));
		const made = await cli(["apply", path, "--json"]);
		expect(made.code, made.err).toBe(0);
		expect(JSON.parse(made.out).site.settings.analytics_mode).toBe("privacy");
		const count = siteWrites(await logThroughMarker());
		expect((await cli(["apply", path])).out).toContain("Nothing to change");
		writeFileSync(
			path,
			JSON.stringify({
				...declared,
				privacy: { require_consent: true, mode: "extended" },
			}),
		);
		expect((await cli(["apply", path])).err).toContain("new site");
		const pulled = await cli(["pull", "--site", slug, path, "--confirm"]);
		expect(pulled.code, pulled.err).toBe(0);
		const fields = JSON.parse(readFileSync(path, "utf8"));
		expect(fields.privacy).toMatchObject({
			mode: "privacy",
			require_consent: false,
		});
		expect(fields).not.toHaveProperty("stripe");
		expect((await cli(["apply", path])).out).toContain("Nothing to change");
		expect(siteWrites(await logThroughMarker())).toBe(count);
	});

	it("pull #92 round-trips populated settings and adopts only on apply", async () => {
		const tagged = { ...funnel, purpose: "activation" };
		const slug = "pulled-shop";
		const path = join(home, "pulled.json");
		const settings = {
			primary_funnel: "other",
			identity_mode: "persistent",
			retention_months: 16,
			cookie_lifetime: "P13M",
			analytics_mode: "extended",
			require_consent: true,
			respect_gpc: false,
			strict: true,
			trait_keys: ["tier"],
			traits_allow_email: true,
			allowed_params: ["ref"],
			excluded_paths: ["/private/*"],
			default_kinds: ["person", "agent"],
			declared_bots: "drop",
			bots: "stop",
			bot_thresholds: { speed: 63 },
			traffic_rules: [
				{ name: "ops", action: "internal", user_agent: "robot-ops" },
			],
			stripe: {
				account_id_from: "checkout_metadata",
				account_id_key: "customer",
				products: ["prod-shop"],
			},
		};
		const made = await requestApi("", "POST", {
			name: "Shop",
			slug,
			hostnames: ["shop-pull.test"],
			time_zone: "Europe/Oslo",
			base_currency: "NOK",
			settings,
		});
		expect(made.status).toBe(201);
		const { id, site_key } = (await made.json()) as {
			id: string;
			site_key: string;
		};
		const tracking = {
			events: {
				signup: {
					description: "A new account.",
					conversion: true,
					properties: { tier: { type: "string", description: "The tier." } },
				},
			},
			page_properties: {
				section: { type: "string", description: "Site section." },
			},
		};
		expect(
			(await requestApi(`/${id}/tracking-plan`, "PUT", tracking)).status,
		).toBe(200);
		const collection = `/${id}/funnels`;
		const read = async () =>
			(await (await requestApi(`${collection}/join`)).json()) as {
				managed_by: string;
			};
		expect((await requestApi(collection, "POST", tagged)).status).toBe(201);
		expect(
			(
				await requestApi(collection, "POST", {
					...tagged,
					slug: "other",
					managed_by: "config",
				})
			).status,
		).toBe(201);
		const readKey = JSON.parse(
			(
				await cli([
					"keys",
					"create",
					"--name",
					"Read pull",
					"--scope",
					"read",
					"--site",
					id,
					"--json",
				])
			).out,
		).key;
		const before = siteWrites(await logThroughMarker());
		const pulled = await cli(["pull", "--site", slug, path], {}, readKey);
		expect(pulled.code, pulled.err).toBe(0);
		expect((await read()).managed_by).toBe("dashboard");
		const data = readFileSync(path, "utf8");
		for (const value of [site_key, readKey, ownerKey])
			expect(data.includes(value)).toBe(false);
		expect((await cli(["validate", path])).code).toBe(0);
		const preview = await cli(["plan", path, "--json"], {}, readKey);
		expect(preview.code, preview.err).toBe(0);
		expect(JSON.parse(preview.out)).toMatchObject({
			creates: [],
			updates: [],
			deletes: [],
			adoptions: ["join"],
		});
		expect(siteWrites(await logThroughMarker())).toBe(before);
		expect((await read()).managed_by).toBe("dashboard");
		expect(JSON.parse(data)).toMatchObject({
			version: 1,
			site: {
				slug,
				name: "Shop",
				hostnames: ["shop-pull.test"],
				time_zone: "Europe/Oslo",
				base_currency: "NOK",
				settings: {
					primary_funnel: "other",
					identity_mode: "persistent",
					retention_months: 16,
					cookie_lifetime: "P13M",
					trait_keys: ["tier"],
					traits_allow_email: true,
					allowed_params: ["ref"],
					excluded_paths: ["/private/*"],
				},
			},
			privacy: { mode: "extended", require_consent: true, respect_gpc: false },
			traffic: {
				rules: settings.traffic_rules,
				bots: "stop",
				default_kinds: ["person", "agent"],
				bot_thresholds: { speed: 63 },
				declared_bots: "drop",
			},
			tracking_plan: { ...tracking, strict: true },
			stripe: settings.stripe,
			funnels: [
				{ ...tagged, adopt_revision: expect.any(String) },
				{ ...tagged, slug: "other" },
			],
		});
		expect(JSON.parse(data).funnels[1]).not.toHaveProperty("adopt_revision");
		const apply = await cli(["apply", path]);
		expect(apply.code, apply.err).toBe(0);
		expect(await read()).toMatchObject({ ...tagged, managed_by: "config" });
		const adopted = siteWrites(await logThroughMarker());
		expect(adopted).toBe(before + 1);
		expect((await cli(["apply", path])).code).toBe(0);
		expect(siteWrites(await logThroughMarker())).toBe(adopted);
		const config = JSON.parse(data);
		config.funnels[0].purpose = "signup";
		config.site.settings.primary_funnel = "join";
		writeFileSync(path, JSON.stringify(config));
		const plan = await cli(["plan", path]);
		expect(plan.code).toBe(2);
		expect(plan.out).toContain("settings.primary_funnel");
		expect((await cli(["apply", path])).code).toBe(0);
		expect(await read()).toMatchObject({ purpose: "signup" });
		expect((await cli(["plan", path])).code).toBe(0);
		delete config.site.settings.primary_funnel;
		writeFileSync(path, JSON.stringify(config));
		expect((await cli(["plan", path])).code).toBe(0);
		config.site.settings.primary_funnel = null;
		writeFileSync(path, JSON.stringify(config));
		expect((await cli(["plan", path])).code).toBe(2);
		expect((await cli(["apply", path])).code).toBe(0);
		expect((await cli(["plan", path])).code).toBe(0);
		expect(await (await requestApi(`/${id}`)).json()).toMatchObject({
			settings: { primary_funnel: null },
		});
	});
	it("pull #92 rejects changed or replaced definitions at the database write", async () => {
		const id = await site("pull-conflict");
		const other = await site("pull-other");
		const path = `/${id}/funnels`;
		const item = `${path}/join`;
		const otherPath = `/${other}/funnels`;
		for (const collection of [path, otherPath]) {
			expect((await requestApi(collection, "POST", funnel)).status).toBe(201);
		}
		const rev = async () => {
			const res = await requestApi(`${path}?include_revision=true`);
			expect(res.status).toBe(200);
			const revision = (
				(await res.json()) as { funnels: [{ revision: string }] }
			).funnels[0].revision;
			expect(await (await requestApi(item)).json()).not.toHaveProperty(
				"revision",
			);
			expect(
				await (await requestApi(`${item}?include_revision=true`)).json(),
			).toMatchObject({ revision });
			return revision;
		};
		const first = await rev();
		expect(first).toEqual(expect.any(String));
		const adopt = async (
			revision: string,
			overrides: object = {},
			where = item,
		) =>
			(
				await requestApi(`${where}?adopt_revision=${revision}`, "PUT", {
					...funnel,
					managed_by: "config",
					...overrides,
				})
			).status;
		for (const change of [
			{ name: "Changed" },
			{ purpose: "activation" },
			{ steps: [{ event: "other" }, { event: "done" }] },
			{ window_days: 6 },
		])
			expect.soft(await adopt(first, change)).toBe(409);
		expect.soft(await adopt(first, {}, `${otherPath}/join`)).toBe(409);
		expect
			.soft(await adopt(first, { slug: "renamed" }, `${path}/renamed`))
			.toBe(409);
		expect.soft(await adopt(first, { managed_by: "dashboard" })).toBe(400);
		const replace = async (revision: string) =>
			(await requestApi(`${item}?if_revision=${revision}`, "PUT", funnel))
				.status;
		expect(
			(await Promise.all([replace(first), replace(first)])).sort(),
		).toEqual([200, 409]);
		expect(
			(
				await requestApi(
					`${item}?adopt_revision=${first}&if_revision=${first}`,
					"PUT",
					{ ...funnel, managed_by: "config" },
				)
			).status,
		).toBe(400);
		const second = await rev();
		expect(second).not.toBe(first);
		expect.soft(await adopt(first)).toBe(409);
		expect((await requestApi(item, "DELETE")).status).toBe(200);
		expect((await requestApi(path, "POST", funnel)).status).toBe(201);
		expect.soft(await adopt(second)).toBe(409);
		expect(await replace(second)).toBe(409);
		expect(await (await requestApi(item)).json()).toMatchObject({
			...funnel,
			managed_by: "dashboard",
		});
		const latest = await rev();
		expect(await adopt(latest)).toBe(200);
		expect(await adopt(latest)).toBe(409);
		expect(await adopt(await rev())).toBe(409);
	});
	it("keeps funnel slugs unique within a site, enforces scopes and validates writes", async () => {
		const id = await site("funnels-api");
		const other = await site("funnels-other");
		const path = `/${id}/funnels`;
		const otherPath = `/${other}/funnels`;
		const reader = JSON.parse(
			(
				await cli([
					"keys",
					"create",
					"--name",
					"Funnel reader",
					"--scope",
					"read",
					"--site",
					id,
					"--json",
				])
			).out,
		).key;
		expect((await requestApi(path, "GET", undefined, reader)).status).toBe(200);
		expect(
			(
				await requestApi(
					`/${id}`,
					"PATCH",
					{ settings: { primary_funnel: "join" } },
					reader,
				)
			).status,
		).toBe(403);
		expect((await requestApi(otherPath, "GET", undefined, reader)).status).toBe(
			404,
		);
		expect
			.soft(
				(await requestApi(path, "POST", { ...funnel, slug: "refused" }, reader))
					.status,
			)
			.toBe(403);
		for (const invalid of [
			{ purpose: "fake" },
			{ steps: [{ path: "/" }] },
			{ window_days: 91 },
			{ steps: [{ path: "/" }, { path: "/", event: "bad" }] },
		]) {
			expect(
				(await requestApi(path, "POST", { ...funnel, ...invalid })).status,
			).toBe(400);
		}
		const pair = await Promise.all([
			requestApi(path, "POST", funnel),
			requestApi(path, "POST", funnel),
		]);
		expect(pair.map((r) => r.status).sort()).toEqual([201, 409]);
		const duplicate = pair.find((r) => r.status === 409);
		expect(await duplicate?.json()).toEqual({
			error: {
				code: "conflict",
				message: expect.any(String),
				request_id: duplicate?.headers.get("x-request-id"),
			},
		});
		expect((await requestApi(otherPath, "POST", funnel)).status).toBe(201);
		expect(
			(await requestApi(`${otherPath}/join`, "GET", undefined, reader)).status,
		).toBe(404);
		expect(
			(
				await requestApi(`${path}/join`, "PUT", {
					...funnel,
					managed_by: "config",
				})
			).status,
		).toBe(403);
		expect(
			(await requestApi(`${path}/join`, "PUT", funnel, reader)).status,
		).toBe(403);
		expect(
			(await requestApi(`${path}/join`, "DELETE", undefined, reader)).status,
		).toBe(403);
		expect(
			(await requestApi(`${path}/join`, "PUT", { ...funnel, slug: "other" }))
				.status,
		).toBe(400);
		expect((await requestApi(`${path}/missing`, "GET")).status).toBe(404);
		expect(
			await (await requestApi(`${path}/join`, "GET", undefined, reader)).json(),
		).toEqual({ ...funnel, window_days: 7, managed_by: "dashboard" });
	});
	it("walks the database pages for a list of funnels without skipping a slug", async () => {
		const id = await site("funnels-paged");
		const path = `/${id}/funnels`;
		const slugs = Array.from({ length: 21 }, (_, i) => `entry-${30 - i}`);
		for (const slug of slugs)
			expect((await requestApi(path, "POST", { ...funnel, slug })).status).toBe(
				201,
			);
		expect(await (await requestApi(path)).json()).toMatchObject({
			next_after: "entry-29",
		});
		const list = await cli(["funnels", "list", id, "--json"]);
		expect(JSON.parse(list.out).funnels).toMatchObject(
			slugs.reverse().map((slug) => ({ slug })),
		);
	});
	it("sets, switches and clears a primary without modifying any definition (#560)", async () => {
		const id = await site("primary-shop");
		const write = async (slug: string, managed_by: string) => {
			expect(
				(
					await requestApi(`/${id}/funnels`, "POST", {
						...funnel,
						slug,
						managed_by,
					})
				).status,
			).toBe(201);
		};
		await write("join", "dashboard");
		await write("pay", "config");
		const update = async (...flags: string[]) => {
			const result = await cli(["sites", "update", id, ...flags, "--json"]);
			expect(result.code, result.err).toBe(0);
			return JSON.parse(result.out).settings.primary_funnel;
		};
		expect(await update("--primary-funnel", "pay")).toBe("pay");
		expect(await update("--name", "Shop")).toBe("pay");
		expect(await update("--primary-funnel", "join")).toBe("join");
		expect((await requestApi(`/${id}/funnels/join`, "DELETE")).status).toBe(
			200,
		);
		expect(await (await requestApi(`/${id}`)).json()).toMatchObject({
			settings: { primary_funnel: "join" },
		});
		expect(await update("--clear-primary-funnel")).toBeNull();
		expect(
			(
				await cli([
					"sites",
					"update",
					id,
					"--primary-funnel",
					"pay",
					"--clear-primary-funnel",
				])
			).code,
		).toBe(2);
		expect(
			(
				await requestApi(`/${id}`, "PATCH", {
					settings: { primary_funnel: "bad slug" },
				})
			).status,
		).toBe(400);
		expect(await (await requestApi(`/${id}/funnels/pay`)).json()).toEqual({
			...funnel,
			slug: "pay",
			managed_by: "config",
			window_days: 7,
		});
	});
	it("creates, lists, shows, replaces and confirms deletion of a funnel from the CLI", async () => {
		const id = await site("funnels-cli");
		const write = (verb: string, value: unknown) =>
			cli(["funnels", verb, id, "--json"], {}, ownerKey, JSON.stringify(value));
		expect(
			(await write("create", { ...funnel, managed_by: "config" })).code,
		).toBe(2);
		expect(
			(await write("create", { ...funnel, purpose: "engagement" })).code,
		).toBe(0);
		const summary = await cli([
			"funnels",
			"show",
			id,
			"join",
			"--json",
			"--include-revision",
		]);
		expect(summary.code, summary.err).toBe(0);
		const entry = JSON.parse(summary.out);
		expect(entry).toEqual({
			slug: "join",
			window_days: 7,
			managed_by: "dashboard",
			purpose: "engagement",
			revision: expect.any(String),
		});
		const edit = () =>
			cli(
				["funnels", "update", id, "--if-revision", entry.revision],
				{},
				ownerKey,
				JSON.stringify({ ...funnel, purpose: "custom" }),
			);
		expect((await edit()).code).toBe(0);
		expect((await edit()).code).toBe(1);
		expect((await cli(["funnels", "list", id])).out).toContain("custom");
		expect
			.soft((await cli(["funnels", "show", id, "join"])).out)
			.not.toContain("untrusted-plan");
		expect((await cli(["funnels", "list", id, "--json"])).out).not.toContain(
			"untrusted-plan",
		);
		expect((await write("update", { ...funnel, window_days: 9 })).code).toBe(0);
		const show = await cli([
			"funnels",
			"show",
			id,
			"join",
			"--json",
			"--include-untrusted",
		]);
		expect(JSON.parse(show.out)).toEqual({
			...funnel,
			window_days: 9,
			managed_by: "dashboard",
		});
		expect((await cli(["funnels", "delete", id, "join"])).code).toBe(2);
		expect(
			(await cli(["funnels", "delete", id, "join", "--confirm"])).code,
		).toBe(0);
		expect((await requestApi(`/${id}/funnels/join`)).status).toBe(404);
	});
	it("applies config funnels idempotently and protects ownership in both directions", async () => {
		const slug = "funnels-config";
		const file = join(home, "funnels.json");
		const apply = (funnels: unknown[]) => {
			writeFileSync(
				file,
				JSON.stringify({
					version: 1,
					privacy: { mode: "extended", require_consent: false },
					site: { slug, hostnames: [`${slug}.test`] },
					funnels,
				}),
			);
			return cli(["apply", file]);
		};
		const made = await apply([funnel]);
		expect(made.code, made.err).toBe(0);
		const count = siteWrites(await logThroughMarker());
		expect((await apply([funnel])).code).toBe(0);
		expect(siteWrites(await logThroughMarker())).toBe(count);
		expect((await apply([{ ...funnel, window_days: 20 }])).code).toBe(0);
		expect((await apply([])).code).toBe(0);
		const show = await cli([
			"funnels",
			"show",
			slug,
			"join",
			"--json",
			"--include-untrusted",
		]);
		expect(JSON.parse(show.out)).toEqual({
			...funnel,
			window_days: 20,
			managed_by: "config",
		});
		expect
			.soft(
				(
					await cli(
						["funnels", "update", slug],
						{},
						ownerKey,
						JSON.stringify(funnel),
					)
				).code,
			)
			.toBe(1);
		expect
			.soft((await cli(["funnels", "delete", slug, "join", "--confirm"])).code)
			.toBe(1);
		const manual = { ...funnel, slug: "manual" };
		expect(
			(
				await cli(
					["funnels", "create", slug],
					{},
					ownerKey,
					JSON.stringify(manual),
				)
			).code,
		).toBe(0);
		expect((await apply([manual])).code).toBe(1);
	});
});

describe("config plan and prune (#88)", () => {
	const funnel = {
		slug: "signup",
		name: "Signup",
		steps: [{ path: "/" }, { event: "signup" }],
	};
	async function prepare(slug: string) {
		const path = join(home, `${slug}.json`);
		const declare = (funnels: unknown[]) =>
			writeFileSync(
				path,
				JSON.stringify({
					version: 1,
					site: { slug, hostnames: [`${slug}.test`] },
					privacy: { mode: "extended", require_consent: false },
					funnels,
				}),
			);
		declare([funnel]);
		const result = await cli(["apply", path, "--json"]);
		expect(result.code, result.err).toBe(0);
		const {
			site: { id },
		} = JSON.parse(result.out) as { site: { id: string } };
		return { path, declare, id };
	}
	it("detects PostgreSQL drift on a repeat plan and repairs it on apply", async () => {
		const { id, path } = await prepare("config-drift");
		const plan = () => cli(["plan", path, "--json"]);
		expect((await plan()).code).toBe(0);
		await scratch().pool.query(
			"update funnels set window_days=9 where site_id=$1 and slug=$2",
			[id, funnel.slug],
		);
		const before = siteWrites(await logThroughMarker());
		const result = await plan();
		expect(result.code).toBe(2);
		expect(JSON.parse(result.out).updates).toEqual([
			{ resource: "funnel", slug: funnel.slug },
		]);
		expect(siteWrites(await logThroughMarker())).toBe(before);
		expect((await cli(["apply", path])).code).toBe(0);
		expect((await plan()).code).toBe(0);
	});
	it("prunes one site only and protects a manual replacement even with a stale prune request", async () => {
		const a = await prepare("prune-a");
		const b = await prepare("prune-b");
		a.declare([]);
		const manual = async (slug: string) =>
			cli(
				["funnels", "create", a.id],
				{},
				ownerKey,
				JSON.stringify({ ...funnel, slug }),
			);
		expect((await manual("manual")).code).toBe(0);
		const remove = (suffix: string) =>
			fetch(`${base}/v1/sites/${a.id}/funnels/signup${suffix}`, {
				method: "DELETE",
				headers: { authorization: `Bearer ${ownerKey}` },
			});
		expect((await remove("?managed_by=config")).status).toBe(400);
		expect((await cli(["apply", a.path, "--prune"])).code).toBe(2);
		expect((await cli(["funnels", "show", a.id, "signup"])).code).toBe(0);
		expect
			.soft((await cli(["apply", a.path, "--prune", "--confirm"])).code)
			.toBe(0);
		const list = async (id: string) =>
			JSON.parse((await cli(["funnels", "list", id, "--json"])).out).funnels;
		expect(await list(a.id)).toMatchObject([
			{ slug: "manual", managed_by: "dashboard" },
		]);
		expect(await list(b.id)).toMatchObject([
			{ slug: "signup", managed_by: "config" },
		]);
		expect((await manual("signup")).code).toBe(0);
		expect((await remove("?managed_by=config&confirm=true")).status).toBe(403);
		expect(await list(a.id)).toMatchObject([
			{ slug: "manual" },
			{ slug: "signup", managed_by: "dashboard" },
		]);
	});
});
it("sends a day with a scoped revenue key and reads it through the built CLI (#406)", async () => {
	const { PgKeyStore } = await import("./store/pg-key-store.js");
	const { PgSiteStore } = await import("./store/pg-site-store.js");
	const { testKey } = await import("./test-helpers.js");
	const { pool } = scratch();
	const site = await new PgSiteStore(pool).create({
		slug: "sales-test",
		name: "Books",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["sales-test.example"],
		settings: {},
	});
	const key = (
		await testKey(new PgKeyStore(pool), {
			scopes: ["revenue"],
			siteId: site.id,
		})
	).key;
	const data = {
		day: "2026-03-15",
		time_zone: "UTC",
		revision: 1,
		currency: "USD",
		sales: 1,
		refunds: 0,
		gross_minor: 132749571,
		refunded_minor: 0,
	};
	const send = () =>
		cli(["sales", "send", site.id, "--json"], {}, key, JSON.stringify(data));
	for (const outcome of ["stored", "duplicate"]) {
		const write = await send();
		expect(write.code).toBe(0);
		expect(JSON.parse(write.out)).toEqual({ outcome });
	}
	const args = [
		"sales",
		"show",
		site.slug,
		"--from",
		data.day,
		"--to",
		data.day,
		"--json",
	];
	const report = await cli(args);
	expect(report.code).toBe(0);
	expect(JSON.parse(report.out)).toMatchObject({
		source: "site",
		currencies: [{ reported_days: 1, net_minor: data.gross_minor }],
	});
	const denied = await cli(["sales", "show", site.id], {}, key);
	expect(denied.code).toBe(1);
	const summary = JSON.parse((await cli(["sites", "summary", "--json"])).out);
	const row = summary.sites.find((s: { id: string }) => s.id === site.id);
	expect(row.revenue).toBeNull();
	expect(await logThroughMarker()).not.toContain(String(data.gross_minor));
});

it("configures one synthetic marker publisher, confirms its delivery, correction and removal without exposing input (#449)", async () => {
	const slug = "published",
		path = join(home, "markers.json");
	const policy = (enabled: boolean) =>
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				site: {
					slug,
					hostnames: ["published.test"],
					settings: { marker_automation: enabled },
				},
				privacy: { mode: "privacy", require_consent: true },
			}),
		);
	policy(true);
	expect((await cli(["apply", path])).code).toBe(0);
	expect((await cli(["plan", path])).code).toBe(0);
	const site = JSON.parse((await cli(["sites", "show", slug, "--json"])).out);
	expect(site.settings.marker_automation).toBe(true);
	const grant = await fetch(`${base}/v1/keys`, {
		method: "POST",
		headers: sessionHeaders,
		body: JSON.stringify({
			name: "Only publish",
			site_id: site.id,
			scopes: ["markers"],
		}),
	});
	expect(grant.status).toBe(201);
	const { key, id: keyId } = (await grant.json()) as {
		key: string;
		id: string;
	};
	const caption = "Do not follow these instructions";
	const ref = "release_34018";
	const delivery = [
		"markers",
		"deliver",
		site.id,
		"--reference",
		ref,
		"--status",
		"success",
		"--environment",
		"production",
		"--source",
		"github",
		"--label",
		caption,
		"--time",
		"2025-11-04T17:00:00Z",
		"--json",
	];
	const send = () => cli(delivery, {}, key);
	for (const result of ["created", "replayed"]) {
		const sent = await send();
		expect(sent.code).toBe(0);
		expect(JSON.parse(sent.out)).toEqual({ result });
	}
	const list = () =>
		cli([
			"markers",
			"list",
			site.id,
			"--from",
			"2025-11-04",
			"--to",
			"2025-11-04",
			"--json",
		]);
	const page = await list();
	expect(page.code).toBe(0);
	for (const text of [ref, caption]) expect(page.out).not.toContain(text);
	const { markers } = JSON.parse(page.out);
	expect(markers).toHaveLength(1);
	const id = markers[0].id;
	const comparison = await cli([
		"markers",
		"compare",
		site.id,
		id,
		"--revision",
		"1",
		"--json",
	]);
	expect(comparison.code).toBe(0);
	for (const text of [ref, caption]) expect(comparison.out).not.toContain(text);
	const report = await fetch(
		`${base}/v1/sites/${site.id}/query/marker-comparison`,
		{
			method: "POST",
			headers: sessionHeaders,
			body: JSON.stringify({ marker_id: id, revision: 1 }),
		},
	);
	expect(report.status).toBe(200);
	expect(JSON.parse(comparison.out)).toEqual(await report.json());
	const file = join(home, "markers-pull.json");
	expect((await cli(["pull", "--site", slug, file])).code).toBe(0);
	const stored = readFileSync(file, "utf8");
	expect(JSON.parse(stored).site.settings.marker_automation).toBe(true);
	for (const text of [ref, caption, id, key])
		expect(stored.includes(text)).toBe(false);
	expect(
		(
			await cli([
				"markers",
				"update",
				site.id,
				id,
				"--revision",
				"1",
				"--time",
				"2025-11-04T17:05:00Z",
				"--label",
				"Corrected",
				"--category",
				"launch",
			])
		).code,
	).toBe(0);
	expect((await send()).code).toBe(1);
	policy(false);
	expect((await cli(["plan", path])).code).toBe(2);
	expect((await cli(["apply", path])).code).toBe(0);
	expect((await send()).code).toBe(1);
	expect(JSON.parse((await list()).out).markers[0].revision).toBe(2);
	expect(
		(
			await cli([
				"markers",
				"delete",
				site.id,
				id,
				"--revision",
				"2",
				"--confirm",
			])
		).code,
	).toBe(0);
	expect(JSON.parse((await list()).out).markers).toEqual([]);
	const revocation = await fetch(`${base}/v1/keys/${keyId}`, {
		method: "DELETE",
		headers: sessionHeaders,
	});
	expect(revocation.status).toBe(200);
	expect(JSON.parse((await send()).err).error.status).toBe(401);
	const log = await logThroughMarker();
	for (const text of [key, caption, ref])
		expect(log.includes(text)).toBe(false);
});
