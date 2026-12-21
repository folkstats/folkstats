// Needs Docker. Run with `pnpm test:stack`. It is not part of `pnpm test`.
//
// It builds the image with a known commit, starts the whole stack under its
// own project name and port, checks what the compose file promises, and
// tears everything down in every outcome. Set MM_STACK_PROJECT and
// METRICS_PORT to choose another project name or port.
//
// It never passes -f to compose, so COMPOSE_FILE keeps working. It reads the
// secrets it needs from a temporary env file that the init script writes, and
// it never prints one.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this test does not run under turbo
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildAndStart,
	compose as composeIn,
	imageTag,
	sh,
	tearDown,
	writeEnvFile,
} from "./harness.mjs";
import { offlineControl } from "./offline.mjs";
import { claimAndSignIn, signIn } from "./owner.mjs";

const project = process.env.MM_STACK_PROJECT ?? "mm-stack-test";
const port = process.env.METRICS_PORT ?? "3299";
const commit = randomBytes(20).toString("hex");
const pathMarker = randomBytes(8).toString("hex");

let dir;
let envFile;
let partialEnvFile;
let secrets;

/**
 * The stack's owner (#47). The first request that needs the owner claims the
 * stack with the bootstrap token this run generated, and signs in. That is
 * after the first test, which must see no request to the API at all.
 */
let owner;
const origin = `http://127.0.0.1:${port}`;
async function signedIn() {
	owner ??= await claimAndSignIn(origin, secrets.METRICS_BOOTSTRAP_TOKEN);
	return owner;
}

/** fetch with the owner's cookie and CSRF token. */
async function authed(url, init = {}) {
	const { headers } = await signedIn();
	return fetch(url, { ...init, headers: { ...headers, ...init.headers } });
}

function compose(file, ...args) {
	return composeIn(project, file, ...args);
}

function containerId(service) {
	const result = compose(envFile, "ps", "-a", "-q", service);
	return result.stdout.trim().split("\n")[0];
}

function inspect(id) {
	const result = sh("docker", ["inspect", id]);
	return JSON.parse(result.stdout)[0];
}

function sql(statement, database = "metrics") {
	const result = compose(
		envFile,
		"exec",
		"-T",
		"postgres",
		"psql",
		"-U",
		"metrics",
		"-d",
		database,
		"-At",
		"-v",
		"ON_ERROR_STOP=1",
		"-c",
		statement,
	);
	expect(result.status).toBe(0);
	return result.stdout.trim();
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "mm-stack-"));
	envFile = join(dir, "env");
	partialEnvFile = join(dir, "env-partial");
	secrets = writeEnvFile(envFile, [
		`METRICS_PORT=${port}`,
		`METRICS_COMMIT=${commit}`,
		`METRICS_IMAGE=${imageTag(project)}`,
	]);
	// The same file without the encryption key, to see a missing variable stop the server.
	writeFileSync(
		partialEnvFile,
		readFileSync(envFile, "utf8")
			.split("\n")
			.filter((line) => !line.startsWith("METRICS_ENCRYPTION_KEY="))
			.join("\n"),
		{ mode: 0o600 },
	);

	// #307. On demand, keep the very first migration in its transaction
	// longer than the server's whole health-check budget. No production
	// switch, changed migration file or longer health timeout.
	if (process.env.MM_STACK_SLOW_MIGRATION === "1") {
		expect(compose(envFile, "up", "-d", "--wait", "postgres").status).toBe(0);
		sql(`
			create table schema_migrations (number integer primary key, name text not null,
				applied_at timestamptz not null default now());
			create function delay_migration() returns trigger language plpgsql as $$
			begin
				perform pg_sleep(95);
				return new;
			end $$;
			create trigger delay_migration before insert on schema_migrations
				for each row when (new.number = 1) execute function delay_migration();
		`);
	}
	buildAndStart(project, envFile);
});

afterAll(() => {
	if (envFile) tearDown(project, envFile);
	if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("the compose stack", () => {
	// First on purpose. Nothing has sent a request yet, so every /v1 line in
	// the server's log would be one that a health check caused (#157). The
	// dashboard's own check and the server's check of the dashboard used to ask
	// for the Sites page, which asks the API for two heavy reads each time.
	it("lets the health checks run for a while without one request to the API", async () => {
		// Two intervals of the checks (10 seconds each), after the start period.
		await new Promise((resolve) => setTimeout(resolve, 25_000));
		const result = compose(envFile, "logs", "--no-log-prefix", "server");
		const entries = result.stdout
			.split("\n")
			.filter((line) => line.trim() !== "")
			.map((line) => JSON.parse(line));
		const routes = entries
			.filter((entry) => entry.event === "request")
			.map((entry) => entry.route);
		// The window is not blind. The server's own check asked /health at least twice.
		expect(
			routes.filter((route) => route === "/health").length,
		).toBeGreaterThanOrEqual(2);
		expect(routes.filter((route) => String(route).startsWith("/v1"))).toEqual(
			[],
		);
		// The file the checks ask for is in the image, and the dashboard serves it.
		const file = await fetch(`http://127.0.0.1:${port}/up.txt`);
		expect(file.status).toBe(200);
		expect((await file.text()).trim()).toBe("ok");
	}, 60_000);

	it("starts Postgres with parallel query off and a shared memory area of 256 MB", () => {
		const psql = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"psql",
			"-U",
			"metrics",
			"-d",
			"metrics",
			"-At",
			"-c",
			"show max_parallel_workers_per_gather",
		);
		expect(psql.status, psql.out).toBe(0);
		expect(psql.stdout.trim()).toBe("0");
		// Megabytes of the area Postgres puts its parallel workers' memory in.
		const df = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"df",
			"-m",
			"/dev/shm",
		);
		expect(df.status, df.out).toBe(0);
		const row = df.stdout.trim().split("\n").at(-1)?.split(/\s+/);
		expect(Number(row?.[1])).toBe(256);
	});

	it("gives Postgres 16 MB for a sort or a hash and 384 MB of its own cache", () => {
		// The two settings of #158. A report counts a site's visitors in a hash,
		// which spills to disk at the default of 4 MB, and reads three indexes in
		// turn, which do not fit the default cache of 128 MB together.
		const show = (name) => {
			const psql = compose(
				envFile,
				"exec",
				"-T",
				"postgres",
				"psql",
				"-U",
				"metrics",
				"-d",
				"metrics",
				"-At",
				"-c",
				`show ${name}`,
			);
			expect(psql.status, psql.out).toBe(0);
			return psql.stdout.trim();
		};
		expect(show("work_mem")).toBe("16MB");
		expect(show("shared_buffers")).toBe("384MB");
	});

	it("runs three healthy services after the migration exits successfully", () => {
		const result = compose(envFile, "ps", "-a", "--format", "json");
		const text = result.stdout.trim();
		const rows = text.startsWith("[")
			? JSON.parse(text)
			: text
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line));
		expect(rows.map((row) => row.Service).sort()).toEqual([
			"dashboard",
			"migrate",
			"postgres",
			"server",
		]);
		for (const row of rows) {
			if (row.Service !== "migrate")
				expect(row.Health, row.Service).toBe("healthy");
		}
		const job = inspect(containerId("migrate"));
		const server = inspect(containerId("server"));
		expect(job.State.Status).toBe("exited");
		expect(job.State.ExitCode).toBe(0);
		expect(job.Config.User).toBe("node");
		expect(job.Config.Healthcheck).toBeUndefined();
		expect(job.Image).toBe(server.Image);
		const end = Date.parse(job.State.FinishedAt);
		expect(end).toBeLessThanOrEqual(Date.parse(server.State.StartedAt));
		if (process.env.MM_STACK_SLOW_MIGRATION === "1") {
			expect(end - Date.parse(job.State.StartedAt)).toBeGreaterThanOrEqual(
				95_000,
			);
		}
	});

	it("serves a dashboard page through the server's port", async () => {
		const res = await authed(`http://127.0.0.1:${port}/`);
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<html");
	});

	it("answers 404 for the kit page, which exists in development only, and for a site that does not exist", async () => {
		for (const path of ["/kit", "/s/no-such-site", "/s/Bad_Slug"]) {
			const res = await authed(`http://127.0.0.1:${port}${path}`);
			expect(res.status, path).toBe(404);
			const text = await res.text();
			expect(text, path).toContain("There is nothing at this address.");
			expect(text, path).not.toContain("<style");
		}
	});

	it("answers 404 for the kit and the page of hostile text, because this stack leaves the development switch empty", async () => {
		const compose = readFileSync(
			new URL("../../docker-compose.yml", import.meta.url),
			"utf8",
		);
		expect(compose).toContain("METRICS_DEV_PAGES: ${METRICS_DEV_PAGES:-}");
		for (const path of [
			"/kit",
			"/kit/",
			"/kit/hostile",
			"/kit/hostile?from=2026-09-02&to=2026-11-30",
		]) {
			const res = await authed(`http://127.0.0.1:${port}${path}`);
			expect(res.status, path).toBe(404);
			expect(await res.text(), path).toContain(
				"There is nothing at this address.",
			);
		}
	});

	it("puts the content security policy on every dashboard answer, with a nonce that is new each time and stamped on the scripts", async () => {
		const nonces = new Set();
		for (const path of ["/", "/", "/no-such-page", "/s/no-such-site"]) {
			const res = await authed(`http://127.0.0.1:${port}${path}`);
			const policy = res.headers.get("content-security-policy");
			expect(policy, path).toMatch(
				/^default-src 'self'; script-src 'self' 'nonce-/,
			);
			expect(policy, path).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
			expect(
				res.headers.get("content-security-policy-report-only"),
				path,
			).toBeNull();
			expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
			expect(res.headers.get("referrer-policy"), path).toBe("same-origin");
			const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
			nonces.add(nonce);
			const html = await res.text();
			const scripts = html.match(/<script\b[^>]*>/g) ?? [];
			expect(scripts.length, path).toBeGreaterThan(3);
			for (const tag of scripts)
				expect(tag, path).toContain(`nonce="${nonce}"`);
		}
		expect(nonces.size).toBe(4);
	});

	it("never lets a request choose the policy or the nonce", async () => {
		const chosen = "AAAAAAAAAAAAAAAAAAAAAAAA";
		const res = await authed(`http://127.0.0.1:${port}/`, {
			headers: {
				"content-security-policy": `script-src 'nonce-${chosen}' 'unsafe-inline'`,
				"content-security-policy-report-only": "default-src *",
			},
		});
		const policy = res.headers.get("content-security-policy");
		expect(policy).not.toContain(chosen);
		expect(policy).not.toContain("unsafe-inline");
		const html = await res.text();
		expect(html).not.toContain(chosen);
	});

	it("leaves the server's own JSON and script routes without a page policy", async () => {
		for (const path of ["/health", "/script.js", "/v1/sites"]) {
			const res = await fetch(`http://127.0.0.1:${port}${path}`);
			expect(res.headers.get("content-security-policy"), path).toBeNull();
		}
	});

	it("serves the tracker the image holds, as JavaScript", async () => {
		const res = await fetch(`http://127.0.0.1:${port}/script.js`);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe(
			"text/javascript; charset=utf-8",
		);
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		const text = await res.text();
		expect(text).toContain("/api/event");
		// A classic script. A module would be refused by a plain script tag.
		expect(text).not.toMatch(/^\s*(import|export)\b/m);
		// The budget, on what the image really serves and not only on the
		// build output. Node's gzip at its default level, as the size test.
		expect(gzipSync(text).length).toBeLessThanOrEqual(3072);
	});

	it("answers an event with 202 and no body, stores it for its site, and the dashboard reads the count over the compose network", async () => {
		const made = await authed(`http://127.0.0.1:${port}/v1/sites`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Ingest test site",
				slug: `i${randomBytes(6).toString("hex")}`,
				hostnames: [`i${randomBytes(6).toString("hex")}.example.test`],
			}),
		});
		expect(made.status).toBe(201);
		const site = await made.json();
		expect(site.settings.analytics_mode).toBe("privacy");
		const send = (body, headers = { "content-type": "text/plain" }) =>
			fetch(`http://127.0.0.1:${port}/api/event`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
			});
		// The summary of every site adds page views over the last 24 hours, and
		// this event is sent now.
		const dayTotal = async () =>
			(await (await authed(`http://127.0.0.1:${port}/v1/sites/summary`)).json())
				.totals.pageviews;
		const before = await dayTotal();
		// On one of the site's host names, or ingest drops it (#66).
		const sent = await send({
			site: site.site_key,
			type: "pageview",
			url: `https://${site.hostnames[0]}/pricing`,
		});
		expect(sent.status).toBe(202);
		expect(await sent.text()).toBe("");
		// An unknown key is answered the same way and stores nothing.
		const unknown = await send({
			site: `mm_${"0".repeat(32)}`,
			type: "pageview",
			url: "https://shop.example.test/pricing",
		});
		expect(unknown.status).toBe(202);
		expect(await unknown.text()).toBe("");
		// The old skeleton body, with no site key, stores nothing.
		expect((await send({ type: "pageview" })).status).toBe(202);
		// 202 means accepted into the write buffer. The row lands within about a
		// second, so look again until it has, for at most 15 seconds.
		let pageviews = before;
		for (let i = 0; i < 60 && pageviews !== before + 1; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			pageviews = await dayTotal();
		}
		expect(pageviews).toBe(before + 1);
		// The per site query reads the same event. One page view and one
		// visitor, for this site only (#13).
		const queried = await authed(
			`http://127.0.0.1:${port}/v1/sites/${site.id}/query/totals`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					range: { preset: "7d" },
					metrics: ["pageviews", "visitors", "sessions"],
				}),
			},
		);
		expect(queried.status).toBe(200);
		const answer = await queried.json();
		expect(answer.site_id).toBe(site.id);
		expect(answer.metrics).toEqual({ pageviews: 1, visitors: 1, sessions: 1 });
		expect(answer.freshness.last_event_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		// The install holds this one site, so the home page sends the visitor
		// straight to its Overview, and the dashboard read the site's name over
		// the compose network to draw it.
		const home = await authed(`http://127.0.0.1:${port}/`);
		expect(home.status).toBe(200);
		expect(new URL(home.url).pathname).toBe(`/s/${site.slug}`);
		expect(await home.text()).toContain("Ingest test site");
		// With one site the home page is a redirect. A HEAD to it must still
		// answer like the GET (the health check used to ask for it with HEAD,
		// and now asks for /up.txt), and /health must still say ok. A HEAD sent to the server's own port
		// answers the same status as the GET and is sent here too.
		const manual = await authed(`http://127.0.0.1:${port}/`, {
			redirect: "manual",
		});
		expect(manual.status).toBe(307);
		const headHome = await authed(`http://127.0.0.1:${port}/`, {
			method: "HEAD",
			redirect: "manual",
		});
		expect(headHome.status).toBe(manual.status);
		expect(headHome.headers.get("location")).toBe(
			manual.headers.get("location"),
		);
		expect(
			new URL(manual.headers.get("location") ?? "", "http://x").pathname,
		).toBe(`/s/${site.slug}`);
		await manual.arrayBuffer();
		const health = await fetch(`http://127.0.0.1:${port}/health`);
		expect(health.status).toBe(200);
		// The preflight answers for a host on the site's list and for no other.
		const host = site.hostnames[0];
		const allowed = await fetch(`http://127.0.0.1:${port}/api/event`, {
			method: "OPTIONS",
			headers: { origin: `https://${host}` },
		});
		expect(allowed.status).toBe(204);
		expect(allowed.headers.get("access-control-allow-origin")).toBe(
			`https://${host}`,
		);
		const other = await fetch(`http://127.0.0.1:${port}/api/event`, {
			method: "OPTIONS",
			headers: { origin: "https://elsewhere.example.test" },
		});
		expect(other.status).toBe(204);
		expect(other.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("puts a server-made x-request-id on /health and on a forwarded page", async () => {
		const sent = "client-sent-id";
		for (const path of ["/health", "/"]) {
			const res = await authed(`http://127.0.0.1:${port}${path}`, {
				headers: { "x-request-id": sent },
			});
			const id = res.headers.get("x-request-id");
			expect(id, path).toMatch(/^[0-9a-f-]{36}$/);
			expect(id, path).not.toBe(sent);
		}
		// A page the dashboard does not know. Its path must stay out of the logs.
		await authed(`http://127.0.0.1:${port}/p-${pathMarker}?q=${pathMarker}`);
		// A HEAD to a page and to a path the dashboard does not know. The adapter
		// once printed a stack trace into the log for each of them.
		for (const path of ["/", `/p-${pathMarker}`]) {
			const head = await authed(`http://127.0.0.1:${port}${path}`, {
				method: "HEAD",
				redirect: "manual",
			});
			expect(head.status, path).toBe(
				(
					await authed(`http://127.0.0.1:${port}${path}`, {
						redirect: "manual",
					})
				).status,
			);
			expect(head.headers.get("x-request-id"), path).toMatch(/^[0-9a-f-]{36}$/);
			expect(await head.text(), path).toBe("");
		}
	});

	it("logs one JSON object per line on stderr and never the request path", () => {
		const result = compose(envFile, "logs", "--no-log-prefix", "server");
		const lines = result.stdout
			.split("\n")
			.filter((line) => line.trim() !== "");
		expect(lines.length).toBeGreaterThan(0);
		// Every line is the logger's. A stack trace from a dependency would fail
		// the parse here.
		const entries = lines.map((line) => JSON.parse(line));
		for (const entry of entries) expect(typeof entry.event).toBe("string");
		expect(entries.map((entry) => entry.event)).toContain("listening");
		const requests = entries.filter((entry) => entry.event === "request");
		expect(requests.map((entry) => entry.route)).toContain("/health");
		expect(requests.map((entry) => entry.route)).toContain("(dashboard)");
		expect(result.stdout).not.toContain(pathMarker);
	});

	it("shows the commit it was built from in /health", async () => {
		const res = await fetch(`http://127.0.0.1:${port}/health`);
		const body = await res.json();
		expect(res.status).toBe(200);
		expect(body.status).toBe("ok");
		expect(body.commit).toBe(commit);
		expect(body.database).toBe(true);
		expect(body.dashboard).toBe(true);
		expect(JSON.stringify(body)).not.toContain("postgres://");
	});

	it("has applied the migrations to the running database", () => {
		// Asks the postgres container itself, over its own socket, as the database user.
		const result = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"psql",
			"-U",
			"metrics",
			"-d",
			"metrics",
			"-At",
			"-c",
			"select number || ' ' || name from schema_migrations order by number; select to_regclass('events') is not null; select to_regclass('sites') is not null",
		);
		expect(result.status, result.out).toBe(0);
		expect(result.stdout.trim().split("\n")).toEqual([
			"1 events",
			"2 sites",
			"3 events_site_and_name",
			"4 events_partitioned",
			"5 visitors_and_sessions",
			"6 events_address",
			"7 session_sources",
			"8 sites_demo_mark",
			"9 sites_test_event_mark",
			"10 sites_pinned",
			"11 report_indexes",
			"12 owner",
			"13 api_keys",
			"14 server_events",
			"15 identity_links",
			"16 identify_previous_secret",
			"17 ingest_drops",
			"18 tracking_plans",
			"19 name_register",
			"20 revenue",
			"21 events_user_server_time",
			"22 user_traits",
			"23 attribution",
			"24 jobs",
			"25 declared_bot_counts",
			"26 stripe_webhook_secrets",
			"27 stripe_subscription_checkouts",
			"28 page_requests",
			"29 late_resolution",
			"30 traffic_rule_counts",
			"31 revenue_report_indexes",
			"32 held_checkout_session",
			"33 revenue_rows_index",
			"34 refund_figures",
			"35 journey_money",
			"36 actor_kinds",
			"37 payment_links",
			"38 refund_reversals",
			"39 stripe_endpoints",
			"40 automation",
			"41 bot_scores",
			"42 actor_overrides",
			"43 conversion_events",
			"44 session_devices",
			"45 session_country",
			"46 historical_aggregates",
			"47 funnels",
			"48 history_receipts",
			"49 funnel_revision",
			"50 analytics_mode",
			"51 history_allocations",
			"52 persistent_visitors",
			"53 daily_sales",
			"54 search_console",
			"55 site_markers",
			"56 search_sync",
			"57 polar",
			"58 email_outbox",
			"59 privacy_reviews",
			"60 email_sender",
			"61 sale_notifications",
			"62 silence_alerts",
			"63 retention",
			"64 actor_rights",
			"65 kept_crawlers",
			"66 funnel_purpose",
			"67 workspace",
			"t",
			"t",
		]);
	});

	it("gives an event sent through the published port a visitor and a session, and stores no address", async () => {
		const slug = `v${randomBytes(6).toString("hex")}`;
		const made = await authed(`http://127.0.0.1:${port}/v1/sites`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Visitor test site",
				slug,
				hostnames: [`${slug}.example.test`],
			}),
		});
		expect(made.status).toBe(201);
		const site = await made.json();
		const sent = await fetch(`http://127.0.0.1:${port}/api/event`, {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				// A forged header from a peer that is not a trusted proxy.
				"x-forwarded-for": "203.0.113.99",
			},
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${slug}.example.test/landing`,
			}),
		});
		expect(sent.status).toBe(202);
		const psql = (sql) =>
			compose(
				envFile,
				"exec",
				"-T",
				"postgres",
				"psql",
				"-U",
				"metrics",
				"-d",
				"metrics",
				"-At",
				"-c",
				sql,
			);
		const query = `select count(*) from events e join sessions s on s.id = e.session_id and s.visitor_id = e.visitor_id where e.site_id = '${site.id}' and s.site_id = e.site_id and s.entry_page = '/landing' and s.pageviews = 1 and s.bounce`;
		// 202 means accepted into memory. Look again until the row has landed.
		let found = "0";
		for (let i = 0; i < 60 && found !== "1"; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			found = psql(query).stdout.trim();
		}
		expect(found).toBe("1");
		// The address the server saw is the network's gateway, not the visitor.
		const network = sh("docker", [
			"network",
			"inspect",
			`${project}_default`,
			"--format",
			"{{range .IPAM.Config}}{{.Gateway}} {{end}}",
		]);
		const gateways = network.stdout
			.trim()
			.split(/\s+/)
			.filter((value) => /^\d{1,3}(\.\d{1,3}){3}$/.test(value));
		// Without a gateway the search below would prove nothing.
		expect(gateways.length).toBeGreaterThan(0);
		// Every row of every table, as the database writes them out.
		const dump = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"pg_dump",
			"-U",
			"metrics",
			"-d",
			"metrics",
			"--data-only",
			"--inserts",
		);
		expect(dump.status, dump.out).toBe(0);
		// The dump is real: it holds the site that was just made.
		expect(dump.stdout).toContain(slug);
		const hexOf = (value) => Buffer.from(value, "utf8").toString("hex");
		// Nor the owner's secrets (#47): the bootstrap token, the password and
		// the session's token, of which only a hash is stored.
		const { owner: who, cookieValue } = await signedIn();
		for (const secret of [
			secrets.METRICS_BOOTSTRAP_TOKEN,
			who.password,
			cookieValue,
		]) {
			expect(dump.stdout.includes(secret)).toBe(false);
		}
		for (const needle of [...gateways, "203.0.113.99", "127.0.0.1"]) {
			expect(dump.stdout, needle).not.toContain(needle);
			expect(dump.stdout, `${needle} as bytes`).not.toContain(hexOf(needle));
		}
	});

	it("stores the cleaned address of an event sent with a token in its query, and the token nowhere", async () => {
		const slug = `u${randomBytes(6).toString("hex")}`;
		const token = `tok${randomBytes(8).toString("hex")}`;
		const made = await authed(`http://127.0.0.1:${port}/v1/sites`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Address test site",
				slug,
				hostnames: [`${slug}.example.test`],
				settings: {
					analytics_mode: "extended",
					excluded_paths: ["/private/*"],
				},
			}),
		});
		expect(made.status).toBe(201);
		const site = await made.json();
		const send = (path) =>
			fetch(`http://127.0.0.1:${port}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify({
					site: site.site_key,
					type: "pageview",
					url: `https://${slug}.example.test${path}`,
					referrer: `https://ref.example.test/?r=${token}`,
				}),
			});
		expect(
			(
				await send(
					`/pricing;sid=${token}?utm_source=news&reset=${token}&gclid=${token}#${token}`,
				)
			).status,
		).toBe(202);
		expect((await send(`/private/${token}`)).status).toBe(202);
		const psql = (sql) =>
			compose(
				envFile,
				"exec",
				"-T",
				"postgres",
				"psql",
				"-U",
				"metrics",
				"-d",
				"metrics",
				"-At",
				"-c",
				sql,
			);
		const query = `select hostname || ' ' || path || ' ' || params::text || ' ' || has_click_id from events where site_id = '${site.id}'`;
		let found = "";
		for (let i = 0; i < 60 && found === ""; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			found = psql(query).stdout.trim();
		}
		// One row only. The event on the excluded path was dropped.
		expect(found).toBe(
			`${slug}.example.test /pricing {"utm_source": "news"} true`,
		);
		const dump = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"pg_dump",
			"-U",
			"metrics",
			"-d",
			"metrics",
			"--data-only",
			"--inserts",
		);
		expect(dump.status, dump.out).toBe(0);
		expect(dump.stdout).toContain(slug);
		expect(dump.stdout).not.toContain(token);
		const logs = compose(envFile, "logs", "--no-color", "server");
		expect(logs.stdout + logs.stderr).not.toContain(token);
	});

	it("labels a session from the referrer and the campaign parameters, and keeps the referrer's path nowhere", async () => {
		const slug = `s${randomBytes(6).toString("hex")}`;
		const token = `ref${randomBytes(8).toString("hex")}`;
		const made = await authed(`http://127.0.0.1:${port}/v1/sites`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Source test site",
				settings: { analytics_mode: "extended" },
				slug,
				hostnames: [`${slug}.example.test`],
			}),
		});
		expect(made.status).toBe(201);
		const site = await made.json();
		const sent = await fetch(`http://127.0.0.1:${port}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${slug}.example.test/landing?utm_source=news&utm_campaign=spring`,
				referrer: `https://www.google.com/${token}/path?q=${token}#${token}`,
			}),
		});
		expect(sent.status).toBe(202);
		const psql = (sql) =>
			compose(
				envFile,
				"exec",
				"-T",
				"postgres",
				"psql",
				"-U",
				"metrics",
				"-d",
				"metrics",
				"-At",
				"-c",
				sql,
			);
		const query = `select channel || '|' || source || '|' || referrer_host || '|' || utm_source || '|' || utm_campaign || '|' || landing_page || '|' || rules_version from sessions where site_id = '${site.id}'`;
		let found = "";
		for (let i = 0; i < 60 && found === ""; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			found = psql(query).stdout.trim();
		}
		// The version the code declares, read as text so the test never imports
		// the server's build. A bump of the rules changes this with no edit here.
		const version = /^\tversion: (\d+),/m.exec(
			readFileSync(
				new URL("../../apps/server/src/sources/rules.ts", import.meta.url),
				"utf8",
			),
		)?.[1];
		expect(version).toMatch(/^\d+$/);
		expect(found).toBe(
			`search|Google|www.google.com|news|spring|/landing|${version}`,
		);
		// The marker Google adds for the United Kingdom, with a Google referrer,
		// from another visitor so it is a session of its own (#151).
		const marked = await fetch(`http://127.0.0.1:${port}/api/event`, {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": `Marked/${randomBytes(6).toString("hex")}`,
			},
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${slug}.example.test/ramen?googsrc=ai-uk`,
				referrer: "https://www.google.co.uk/",
			}),
		});
		expect(marked.status).toBe(202);
		const labelled = `select channel || '|' || source from sessions where site_id = '${site.id}' and landing_page = '/ramen'`;
		let markedLabel = "";
		for (let i = 0; i < 60 && markedLabel === ""; i++) {
			if (i > 0) await new Promise((resolve) => setTimeout(resolve, 250));
			markedLabel = psql(labelled).stdout.trim();
		}
		expect(markedLabel).toBe("ai_assistant|Google");
		const dump = compose(
			envFile,
			"exec",
			"-T",
			"postgres",
			"pg_dump",
			"-U",
			"metrics",
			"-d",
			"metrics",
			"--data-only",
			"--inserts",
		);
		expect(dump.status, dump.out).toBe(0);
		// The dump is real: it holds the host that was kept.
		expect(dump.stdout).toContain("www.google.com");
		expect(dump.stdout).not.toContain(token);
		const logs = compose(envFile, "logs", "--no-color", "server");
		expect(logs.stdout + logs.stderr).not.toContain(token);
	});

	it("passes proxy and translation settings to the server, empty by default", () => {
		const env = inspect(containerId("server")).Config.Env;
		expect(env).toContain("METRICS_TRUSTED_PROXIES=");
		expect(env).toContain("METRICS_TRANSLATION_PREFIXES=");
	});

	it("creates a site and reads it back through the server's port", async () => {
		const base = `http://127.0.0.1:${port}/v1/sites`;
		const hostname = `h${randomBytes(6).toString("hex")}.example.test`;
		const slug = `s${randomBytes(6).toString("hex")}`;
		const created = await authed(base, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Stack test site",
				slug,
				hostnames: [hostname],
			}),
		});
		expect(created.status).toBe(201);
		const site = await created.json();
		expect(site.slug).toBe(slug);
		expect(site.hostnames).toEqual([hostname]);
		// The demo mark is read only, and a site made through the API is not demo data.
		expect(site.demo).toBe(false);
		const marked = await authed(base, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Marked",
				slug: `${slug}-m`,
				hostnames: [`m${hostname}`],
				demo: true,
			}),
		});
		expect(marked.status).toBe(400);
		const shown = await authed(`${base}/${site.id}`);
		expect(shown.status).toBe(200);
		expect(await shown.json()).toEqual(site);
		const listed = await (await authed(`${base}?q=${slug}`)).json();
		expect(listed.sites.map((entry) => entry.id)).toEqual([site.id]);
		// The same hostname on another site is refused by the database.
		const again = await authed(base, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				name: "Second",
				slug: `${slug}-2`,
				hostnames: [hostname],
			}),
		});
		expect(again.status).toBe(409);
		expect((await again.json()).error.code).toBe("conflict");
	});

	it("makes a read key with the owner's session, reads with it, cannot write with it, and refuses it once revoked", async () => {
		const made = await authed(`${origin}/v1/keys`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Stack test key", scopes: ["read"] }),
		});
		expect(made.status).toBe(201);
		const { id, key } = await made.json();
		expect(key).toMatch(/^mmk_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
		const auth = { authorization: `Bearer ${key}` };
		const read = await fetch(`${origin}/v1/sites`, { headers: auth });
		expect(read.status).toBe(200);
		expect(Array.isArray((await read.json()).sites)).toBe(true);
		const write = await fetch(`${origin}/v1/sites`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				name: "Written with a read key",
				slug: `k${randomBytes(6).toString("hex")}`,
				hostnames: [`k${randomBytes(6).toString("hex")}.example.test`],
			}),
		});
		expect(write.status).toBe(403);
		expect((await write.json()).error.code).toBe("forbidden");
		const listed = await (await authed(`${origin}/v1/keys`)).text();
		expect(listed).toContain(id);
		expect(listed).not.toContain(key);
		const revoked = await authed(`${origin}/v1/keys/${id}`, {
			method: "DELETE",
		});
		expect(revoked.status).toBe(200);
		await revoked.arrayBuffer();
		expect((await fetch(`${origin}/v1/sites`, { headers: auth })).status).toBe(
			401,
		);
		// The key is in no line of the server's log.
		const logs = compose(envFile, "logs", "--no-log-prefix", "server").stdout;
		expect(logs.includes(key)).toBe(false);
	});

	it("answers 401 on /v1 and sends a page to the sign-in page without the owner's session, and the claim is closed for good", async () => {
		await signedIn();
		const v1 = await fetch(`${origin}/v1/sites`);
		expect(v1.status).toBe(401);
		expect((await v1.json()).error.code).toBe("unauthorized");
		for (const path of ["/", "/s/demo", "/kit"]) {
			const page = await fetch(`${origin}${path}`, { redirect: "manual" });
			expect(page.status, path).toBe(303);
			expect(page.headers.get("location"), path).toBe("/sign-in");
			await page.arrayBuffer();
		}
		const signInPage = await fetch(`${origin}/sign-in`);
		expect(signInPage.status).toBe(200);
		const html = await signInPage.text();
		expect(html).toContain('action="/v1/auth/sign-in"');
		expect(signInPage.headers.get("content-security-policy")).toMatch(
			/^default-src 'self'/,
		);
		expect((await fetch(`${origin}/v1/claim`)).status).toBe(404);
		const again = await fetch(`${origin}/v1/claim`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				token: secrets.METRICS_BOOTSTRAP_TOKEN,
				email: "second@example.test",
				password: randomBytes(16).toString("hex"),
			}),
		});
		expect(again.status).toBe(404);
		const text = await again.text();
		expect(text).not.toContain(secrets.METRICS_BOOTSTRAP_TOKEN);
	});

	it("resets the owner's password with the command in the server container, signs every session out and sends no email", async () => {
		const { owner: who, headers } = await signedIn();
		const password = randomBytes(18).toString("base64url");
		const reset = sh(
			"docker",
			[
				"compose",
				"-p",
				project,
				"--env-file",
				envFile,
				"exec",
				"-T",
				"-e",
				"METRICS_OWNER_PASSWORD",
				"server",
				"node",
				"dist/owner-reset.js",
			],
			{ env: { ...process.env, METRICS_OWNER_PASSWORD: password } },
		);
		expect(reset.status, "the reset command failed").toBe(0);
		expect(reset.stdout.trim()).toMatch(
			/^The owner's password was changed and \d+ sessions? (was|were) signed out\. No email was sent\.$/,
		);
		expect(reset.out.includes(password)).toBe(false);
		// The session from before is gone, and so is the old password.
		const old = await fetch(`${origin}/v1/sites`, {
			headers: { cookie: headers.cookie },
		});
		expect(old.status).toBe(401);
		await expect(signIn(origin, who)).rejects.toThrow("answered 401");
		const fresh = await signIn(origin, { email: who.email, password });
		expect(
			(await fetch(`${origin}/v1/sites`, { headers: fresh.headers })).status,
		).toBe(200);
		owner = { owner: { email: who.email, password }, ...fresh };
		// The server's log names the routes and none of the secrets.
		const logs = compose(envFile, "logs", "--no-log-prefix", "server").stdout;
		for (const secret of [
			password,
			who.password,
			secrets.METRICS_BOOTSTRAP_TOKEN,
			fresh.cookieValue,
		]) {
			expect(logs.includes(secret)).toBe(false);
		}
	});

	it("publishes no port on the dashboard, migration or database", () => {
		for (const service of ["dashboard", "migrate", "postgres"]) {
			const info = inspect(containerId(service));
			expect(info.HostConfig.PortBindings ?? {}, service).toEqual({});
			const published = Object.values(info.NetworkSettings.Ports ?? {}).filter(
				(binding) => binding !== null,
			);
			expect(published, service).toEqual([]);
		}
	});

	it("binds the server's port to loopback only", () => {
		const info = inspect(containerId("server"));
		const bindings = Object.values(info.HostConfig.PortBindings).flat();
		expect(bindings).toHaveLength(1);
		expect(bindings[0].HostIp).toBe("127.0.0.1");
		expect(bindings[0].HostPort).toBe(port);
	});

	it("runs the server and the dashboard as a non-root user", () => {
		for (const service of ["server", "dashboard"]) {
			const id = containerId(service);
			const uid = sh("docker", ["exec", id, "id", "-u"]).stdout.trim();
			expect(uid, service).not.toBe("0");
			expect(uid, service).toMatch(/^[0-9]+$/);
		}
	});

	it("switches Next.js telemetry off in the image", () => {
		const info = inspect(containerId("dashboard"));
		const image = JSON.parse(
			sh("docker", ["image", "inspect", info.Image]).stdout,
		)[0];
		expect(image.Config.Env).toContain("NEXT_TELEMETRY_DISABLED=1");
	});

	it("gives the dashboard no database address and no secret", () => {
		const env = inspect(containerId("dashboard")).Config.Env.join("\n");
		expect(env).not.toContain("METRICS_DATABASE_URL");
		expect(env).not.toContain("POSTGRES_PASSWORD");
		for (const value of Object.values(secrets)) {
			expect(env).not.toContain(value);
		}
	});

	it("stops the server with a message that names a missing variable", () => {
		const result = compose(
			partialEnvFile,
			"run",
			"--rm",
			"--no-deps",
			"-T",
			"server",
		);
		expect(result.status).not.toBe(0);
		expect(result.out).toContain("METRICS_ENCRYPTION_KEY");
		for (const value of Object.values(secrets)) {
			expect(result.out).not.toContain(value);
		}
	});

	// Run synchronous dump and restore commands after all HTTP checks.
	it("restores a populated 0066 backup and preserves the upgraded workspace on a second restore", () => {
		// All three databases live only in this test's Postgres volume. None
		// has a listener or worker. Keep the archives inside the container.
		const postgres = (...args) => {
			const result = compose(envFile, "exec", "-T", "postgres", ...args);
			expect(result.status, args[0]).toBe(0);
		};
		const backup = (file) =>
			postgres(
				"sh",
				"-ec",
				'umask 077; pg_dump -U metrics -d upgrade_test -Fc --no-acl -f "$1"',
				"backup",
				file,
			);
		const restore = (file, database) => {
			sql(`create database ${database} template template0`);
			postgres(
				"pg_restore",
				"-U",
				"metrics",
				"-d",
				database,
				"--no-owner",
				"--no-acl",
				"--exit-on-error",
				"--single-transaction",
				file,
			);
		};

		// Run the image's real migration code against the original prefix
		// through each release. Rollback restores the untouched archive.
		const migrate = (database, version) => {
			const result = compose(
				envFile,
				"exec",
				"-T",
				"server",
				"node",
				"--input-type=module",
				"-e",
				`
					import { mkdtempSync, copyFileSync, readdirSync, rmSync } from "node:fs";
					import { createPool } from "./dist/db/pool.js";
					import { runMigrations, requireCurrent, loadMigrations } from "./dist/db/migrate.js";
					const url = new URL(process.env.METRICS_DATABASE_URL);
					url.pathname = "/" + process.argv[1];
					const pool = createPool(url.href);
					const source = "db/migrations";
					const directory = mkdtempSync("/tmp/upgrade-");
					try {
						for (const file of readdirSync(source)) {
							if (file.endsWith(".sql") && Number(file.slice(0, 4)) <= Number(process.argv[2]))
								copyFileSync(source + "/" + file, directory + "/" + file);
						}
						const applied = await runMigrations({ pool, directory });
						if (process.argv[2] === "67") await requireCurrent(pool, loadMigrations(directory));
						console.log(applied.length);
					} finally {
						await pool.end();
						rmSync(directory, { recursive: true });
					}
				`,
				database,
				String(version),
			);
			expect(result.status, `migrate ${database} through ${version}`).toBe(0);
			return Number.parseInt(result.stdout.trim(), 10);
		};

		sql("create database upgrade_test template template0");
		expect(migrate("upgrade_test", 66)).toBe(66);
		sql(
			`
			insert into owner (email, password_hash) values
				(gen_random_uuid()::text || '@example.test', '$argon2id$' || gen_random_uuid()::text);
			insert into sites (slug, name, site_key, time_zone, base_currency, settings)
				values ('studio', 'Studio', gen_random_uuid()::text, 'UTC', 'USD', '{"require_consent":true,"declared_bots":"keep"}');
			insert into site_hostnames (hostname, site_id, position) select 'studio.example.test', id, 0 from sites;
			insert into events (site_id, received_at, type, kind, declared_bot)
				select id, now(), 'pageview', 'crawler', 'synthetic' from sites;
			insert into api_keys (id, name, key_hash, scopes)
				values (left(gen_random_uuid()::text, 8) || 'root', 'parent',
					sha256(uuid_send(gen_random_uuid())), array['read','manage']);
			insert into api_keys (id, name, key_hash, scopes, site_id, created_by_key_id)
				select left(gen_random_uuid()::text, 8) || 'site', 'child',
					sha256(uuid_send(gen_random_uuid())), array['read'], s.id, k.id
				from sites s cross join api_keys k;
		`,
			"upgrade_test",
		);

		// Compare complete legacy rows without returning hashes, keys or
		// owner details to the assertion reporter.
		const snapshot = (database) =>
			sql(
				`
			select encode(sha256(convert_to(
				jsonb_build_array(o, to_jsonb(s) - 'workspace_slot', h, e, p, k)::text,
				'UTF8')), 'hex')
			from owner o cross join sites s
			join site_hostnames h on h.site_id = s.id
			join events e on e.site_id = s.id
			join api_keys k on k.site_id = s.id
			join api_keys p on p.id = k.created_by_key_id
		`,
				database,
			);
		const workspace = (database) =>
			sql(
				`
			select w.id from workspace w
			join owner o on o.id = w.slot
			join sites s on s.workspace_slot = w.slot
			where w.mode = 'self_hosted'
		`,
				database,
			);
		const original = snapshot("upgrade_test");
		expect(original.length).toBe(64);
		backup("/tmp/legacy.dump");
		expect(migrate("upgrade_test", 67)).toBe(1);
		const id = workspace("upgrade_test");
		expect(id.length).toBe(36);
		expect(migrate("upgrade_test", 67)).toBe(0);
		expect(workspace("upgrade_test")).toBe(id);
		expect(snapshot("upgrade_test") === original).toBe(true);
		backup("/tmp/current.dump");

		restore("/tmp/legacy.dump", "rollback_test");
		expect(
			sql(
				"select max(number), to_regclass('workspace') is null from schema_migrations",
				"rollback_test",
			),
		).toBe("66|t");
		expect(migrate("rollback_test", 66)).toBe(0);
		expect(snapshot("rollback_test") === original).toBe(true);
		sql("update sites set name = 'Rolled back'", "rollback_test");

		restore("/tmp/current.dump", "restore_test");
		expect(migrate("restore_test", 67)).toBe(0);
		expect(workspace("restore_test")).toBe(id);
		expect(snapshot("restore_test") === original).toBe(true);
		sql("update sites set name = 'Restored'", "restore_test");
		expect(sql("select name from sites", "restore_test")).toBe("Restored");
		expect(sql("select name from sites", "rollback_test")).toBe("Rolled back");
		expect(snapshot("upgrade_test") === original).toBe(true);
		expect(workspace("upgrade_test")).toBe(id);
	});

	// Another short-lived Compose project. Reuse this run's image and
	// allow for two health gates as well as a fresh cluster startup.
	it("upgrades, claims and queries without an external route (#585)", () => {
		offlineControl(dir, imageTag(project));
	}, 150_000);

	// Last. Stop the server to simulate an upgrade on an existing volume.
	// Use a synthetic future entry only in this throwaway database.
	it("blocks startup on migration failure and reruns the job on recovery", () => {
		const previous = inspect(containerId("server")).State.StartedAt;
		expect(compose(envFile, "stop", "server").status).toBe(0);
		sql("insert into schema_migrations (number, name) values (9999, 'future')");
		const up = () =>
			compose(envFile, "up", "-d", "--wait", "--wait-timeout", "30");
		expect(up().status).toBe(1);
		const failed = inspect(containerId("migrate")).State;
		expect(failed.Status).toBe("exited");
		expect(failed.ExitCode).toBe(1);
		const server = inspect(containerId("server")).State;
		expect(server.StartedAt).toBe(previous);
		expect(server.Running).toBe(false);
		const logs = compose(envFile, "logs", "--no-log-prefix", "migrate");
		expect(logs.status).toBe(0);
		expect(logs.out.includes("migrations_failed")).toBe(true);
		expect(logs.out.includes("migration 9999")).toBe(true);
		for (const value of Object.values(secrets)) {
			expect(logs.out.includes(value)).toBe(false);
		}

		sql("delete from schema_migrations where number = 9999");
		expect(up().status).toBe(0);
		const retried = inspect(containerId("migrate")).State;
		expect(retried.Status).toBe("exited");
		expect(retried.ExitCode).toBe(0);
		expect(Date.parse(retried.StartedAt)).toBeGreaterThanOrEqual(
			Date.parse(failed.FinishedAt),
		);
		expect(inspect(containerId("server")).State.Health.Status).toBe("healthy");
	});
});
