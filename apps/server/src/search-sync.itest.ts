import { generateKeyPairSync, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { useScratchDatabase } from "./testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const boxKey =
	randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
const account = {
	type: "service_account",
	client_email: "server@fake.iam.gserviceaccount.com",
	private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
		.privateKey.export({ format: "pem", type: "pkcs8" })
		.toString(),
};
const property = "sc-domain:one.test",
	prefix = "https://two.test/docs/",
	secret = randomUUID(),
	term = "public book",
	metric = { clicks: 0, impressions: 32, ctr: 0, position: 4 };
const first = { property, hosts: ["one.test", "www.one.test"], revision: null };
const baseline = "2026-11-02T07:30:00Z"; // Nov 1, 23:30 PDT/PST transition day.
let clock = new Date(baseline),
	sites: PgSiteStore,
	owner: Record<string, string>,
	read: Record<string, string>,
	app: ReturnType<typeof createApp>,
	a: string,
	b: string,
	rev: string,
	other: string;
let problem = "",
	more = false,
	skip = false;
const requests: Record<string, unknown>[] = [];
let interrupt: (() => Promise<void>) | undefined;
const send = async (r: Request) => {
	if (r.redirect !== "error") throw Error();
	const u = new URL(r.url);
	if (u.hostname === "oauth2.googleapis.com")
		return Response.json({
			access_token: secret,
			token_type: "Bearer",
			expires_in: 3600,
		});
	const page = decodeURIComponent(u.pathname.split("/")[4] ?? "");
	if (r.method === "GET")
		return Response.json({
			siteUrl: page,
			permissionLevel: "siteRestrictedUser",
		});
	if (
		r.headers.get("authorization") !== `Bearer ${secret}` ||
		!r.url.endsWith("/searchAnalytics/query")
	)
		throw Error();
	const body = (await r.json()) as {
		dimensions: string[];
		scope: string;
		startDate: string;
		startRow: number;
		rowLimit: number;
	};
	requests.push(body);
	const dim = body.dimensions[0];
	const ai = body.scope === "generativeAi";
	const bounds = page === property;
	const responseAggregationType =
		bounds || dim === "page" ? "byPage" : "byProperty";
	const answer = (rows?: unknown[]) =>
		Response.json({ responseAggregationType, rows });
	if (interrupt) await interrupt();
	if (problem === "quota")
		return Response.json(
			{ error: { errors: [{ reason: "quotaExceeded" }] } },
			{ status: 403, headers: { "retry-after": "1100" } },
		);
	if (problem === "denied")
		return Response.json({ error: secret }, { status: 403 });
	if (problem === "down" && dim === "page") throw Error(secret);
	if (problem === "scope")
		return Response.json({ responseAggregationType: "byProperty", rows: [] });
	if (dim === "query" && problem === "compare") {
		const prev = body.startDate !== day;
		return answer(
			[term, "second book", "sample book", prev ? "old term" : "new term"].map(
				(label, i) => {
					const clicks = (prev ? [4, 7, 1, 7] : [9, 2, 2, 6])[i] ?? 0;
					const impressions = i === 2 ? 65 : 120;
					return {
						keys: [label],
						impressions,
						clicks,
						ctr: clicks / impressions,
						position: 4,
					};
				},
			),
		);
	}
	if (dim === "query")
		return answer(
			[term, secret, "email@example.test", "credit card", "123456789"].map(
				(label) => ({ keys: [label], ...metric }),
			),
		);
	if (ai && problem === "position")
		return answer([{ keys: [body.startDate], ...metric }]);
	if (dim === "page" && problem === "collision")
		return answer(
			["http", "https"].map((scheme) => ({
				keys: [`${scheme}://one.test/docs/x`],
				...metric,
			})),
		);
	if (dim === "page" && problem === "full")
		return answer(
			Array.from({ length: body.rowLimit }, (_, i) => ({
				keys: [`https://one.test/docs/p-${i + body.startRow}`],
				...metric,
			})),
		);
	if (problem === "metadata")
		return Response.json({
			responseAggregationType,
			metadata: { first_incomplete_date: body.startDate },
		});
	if (ai && problem === "ai")
		return dim === "date"
			? answer([{ keys: [body.startDate], clicks: 1, impressions: 4 }])
			: answer([
					{
						keys: ["https://one.test/docs/x"],
						impressions: 2,
						clicks: 1,
						ctr: 0.5,
					},
				]);
	if (ai || skip) return answer();
	if (dim === "date") return answer([{ keys: [body.startDate], ...metric }]);
	if (body.startRow > 0) {
		if (problem === "partial")
			return Response.json({ responseAggregationType, rows: [{ keys: [] }] });
		return answer();
	}
	const rows =
		problem === "prefix" || problem === "host"
			? ["/"]
			: more || problem === "partial"
				? Array.from({ length: body.rowLimit }, (_, i) => `/docs/page-${i}`)
				: [
						"/docs/hi",
						`/docs/secret?token=${secret}`,
						"/docs/users/42",
						"/docs/private/one",
					];
	const host = bounds ? "https://www.one.test" : "https://two.test";
	return answer(
		rows.map((path) => ({
			keys: [
				problem === "host"
					? "https://else.test/docs/x"
					: problem === "prefix"
						? "https://two.test/other/"
						: host + path,
			],
			...metric,
			ctr: 0.25,
			clicks: 1,
		})),
	);
};
const now = () => clock;
const ctx = () => ({
	pool: scratch().pool,
	send,
	box: createSecretBox(boxKey),
	now,
});
const call = (
	id: string,
	method = "GET",
	part = "/sync",
	data?: unknown,
	auth = owner,
) =>
	requestFromPeer(app, "127.0.0.1", `/v1/sites/${id}/search-console${part}`, {
		method,
		headers: { "content-type": "application/json", ...auth },
		...(data ? { body: JSON.stringify(data) } : {}),
	});
const status = async (id = a) =>
	(await call(id)).json() as Promise<{
		next_day: string | null;
		revision: string | null;
		state: string;
		connection_id: string | null;
		retry_at: string;
		failure: string | null;
		last_success: string | null;
		retained: string[];
		data_through: string | null;
	}>;
const day = "2026-10-28",
	range = { from: day, to: day };
const queue = async (from = day, to = day, id = a) =>
	call(id, "POST", "/backfill", {
		from,
		to,
		revision: id === a ? rev : other,
		confirm: true,
	});
const run = async () =>
	(await import("./search-console/worker.js")).tick(ctx());
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	const keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool);
	const make = (
		slug: string,
		hostnames: string[],
		mode: "privacy" | "extended",
	) =>
		sites.create({
			name: slug,
			slug,
			hostnames,
			timeZone: "Pacific/Auckland",
			baseCurrency: "USD",
			settings: { analytics_mode: mode, excluded_paths: ["/docs/private/*"] },
		});
	a = (await make("first", first.hosts, "privacy")).id;
	b = (await make("second", ["two.test"], "extended")).id;
	owner = (await ownerSession(owners)).headers;
	read = (await testKey(keys, { siteId: a, scopes: ["read", "manage"] }))
		.headers;
	app = createApp(
		testOptions({
			now,
			owners,
			keys,
			sites,
			logger,
			encryptionKey: boxKey,
			dashboardOrigin: "http://127.0.0.1:9",
			searchConsole: { pool, send },
		}),
	);
});
beforeEach(async () => {
	problem = "";
	more = false;
	skip = false;
	interrupt = undefined;
	requests.length = 0;
	clock = new Date(baseline);
	const { pool } = scratch();
	await pool.query("delete from search_console_connections");
	if ((await pool.query("select to_regclass('search_runs') as r")).rows[0].r)
		await pool.query("truncate search_runs,search_days");
	await sites.update(a, {
		settings: { search_console: { property, coverage: "domain_and_children" } },
	});
	await sites.update(b, {
		settings: { search_console: { property: prefix, coverage: "url_prefix" } },
	});
	const auth = async (id: string, selection: typeof first) => {
		const res = await call(id, "PUT", "", {
			...selection,
			credential: account,
		});
		expect(res.status).toBe(200);
		return ((await res.json()) as { revision: string }).revision;
	};
	rev = await auth(a, first);
	other = await auth(b, {
		property: prefix,
		hosts: ["two.test"],
		revision: null,
	});
});
it("previews only finalized PT dates inside the exact boundary, preserving gaps and measured zeros (#446)", async () => {
	const data = { from: "2026-05-17", to: "2026-05-19", revision: rev };
	const res = await call(a, "POST", "/preview", data);
	expect(res.status).toBe(200);
	const result = (await res.json()) as Record<string, unknown>;
	expect(result.today).toBe("2026-11-01");
	expect(result.overall).toEqual(["2026-05-17"]);
	expect(result.generativeAi).toEqual([]);
	expect(result.ai_available_from).toBe("2026-05-18");
	expect(requests.map((r) => r.startDate)).toEqual([
		"2026-05-17",
		"2026-05-18",
	]);
	for (const body of requests) {
		expect(body).toMatchObject({
			type: "web",
			dataState: "final",
			aggregationType: "auto",
		});
		expect(JSON.stringify(body)).toContain(
			"^https?://(one[.]test|www[.]one[.]test)/",
		);
	}
	expect((await queue("2026-11-01", "2026-11-01")).status).toBe(409);
	expect((await queue("2024-01-01", "2026-10-31")).status).toBe(409);
	expect(
		(
			await call(
				a,
				"POST",
				"/backfill",
				{ ...range, revision: rev, confirm: true },
				read,
			)
		).status,
	).toBe(403);
	expect((await call(a, "GET", "/sync", undefined, read)).status).toBe(200);
	expect((await call(b, "GET", "/sync", undefined, read)).status).toBe(404);
});
it("queues once, resumes and atomically replaces smaller page sets without publishing partial days (#446)", async () => {
	expect((await queue(day, "2026-10-29")).status).toBe(200);
	more = true;
	await run();
	const before = await status();
	expect(before.next_day).toBe("2026-10-29");
	expect(before.last_success).toBeNull();
	expect(requests.some((r) => Number(r.startRow) > 0)).toBe(true);
	expect((await queue(day, "2026-10-29")).status).toBe(200);
	await run();
	expect((await status()).state).toBe("done");
	const rows = async () =>
		(
			await scratch().pool.query(
				"select * from search_days where site_id=$1 and day=$2 order by scope",
				[a, day],
			)
		).rows;
	const stored = await rows();
	expect(stored.length).toBe(2);
	expect(stored[1]).toMatchObject({
		coverage: "reported",
		aggregation: "byPage",
		total: metric,
		property,
	});
	expect(stored[1].pages.length).toBeGreaterThan(1);
	expect(stored[0]).toMatchObject({
		scope: "generativeAi",
		coverage: "unreported",
		total: null,
	});
	expect(requests.every((x) => !!x.dimensionFilterGroups)).toBe(true);
	more = false;
	problem = "partial";
	await queue();
	await run();
	expect((await status()).state).toBe("failed");
	expect(await rows()).toEqual(stored);
	problem = "";
	await queue();
	await run();
	const final = await rows();
	expect(final[1].pages).toHaveLength(1);
	expect(final[1].pages[0]).toMatchObject({
		path: "/docs/hi",
		host: "www.one.test",
	});
	expect(final[1].redacted).toBe(3);
	expect(JSON.stringify(await rows()).includes(secret)).toBe(false);
});
it("refuses terms except explicit owner Extended, sensitive strings and provider scope errors (#446)", async () => {
	const data = { ...range, revision: other, confirm: true };
	expect((await call(b, "POST", "/terms", data, read)).status).toBe(403);
	expect(
		(await call(a, "POST", "/terms", { ...data, revision: rev })).status,
	).toBe(403);
	expect(requests).toHaveLength(0);
	const res = await call(b, "POST", "/terms", data);
	expect(res.status).toBe(200);
	const response = (await res.json()) as {
		terms: { term: string }[];
		withheld: string;
	};
	expect(response.terms.map((r: { term: string }) => r.term)).toEqual([term]);
	expect(response.withheld).toBe("unknown");
	expect(res.headers.get("cache-control")).toContain("no-store");
	problem = "prefix";
	await queue(day, day, b);
	await run();
	expect((await status(b)).failure).toBe("mismatch");
	const db = await dumpDatabase(scratch());
	for (const needle of [secret, term, "/other/"])
		expect((db + JSON.stringify(lines)).includes(needle)).toBe(false);
});
it("persists quota delays, stops on lost permissions and blocks stale work after disconnect (#446)", async () => {
	expect((await queue()).status).toBe(200);
	problem = "quota";
	await run();
	const observed = await status();
	expect(observed.failure).toBe("quota");
	expect(
		Date.parse(observed.retry_at) - clock.getTime(),
	).toBeGreaterThanOrEqual(1100000);
	const count = requests.length;
	await queue();
	await run();
	expect(requests.length).toBe(count);
	clock = new Date(clock.getTime() + 1200000);
	problem = "denied";
	await run();
	expect((await status()).failure).toBe("denied");
	problem = "";
	expect((await queue()).status).toBe(409);
	expect((await call(a, "POST", "", { ...first, revision: rev })).status).toBe(
		200,
	);
	await queue();
	interrupt = async () => {
		interrupt = undefined;
		await call(a, "DELETE", "", { ...first, revision: rev });
	};
	await run();
	expect((await status()).connection_id).toBeNull();
	expect(
		(await scratch().pool.query("select * from search_days")).rows,
	).toHaveLength(0);
});
it("does not commit foreign results and deletes only one connection (#446)", async () => {
	expect((await queue()).status).toBe(200);
	for (const reason of ["host", "scope"]) {
		problem = reason;
		await run();
		expect((await status()).failure).toBe("mismatch");
		await queue();
	}
	problem = "";
	await run();
	await queue(day, day, b);
	await run();
	const id = (await status()).connection_id;
	expect(
		(await call(b, "DELETE", "/sync", { connection_id: id, confirm: true }))
			.status,
	).toBe(409);
	expect(
		(await call(a, "DELETE", "/sync", { connection_id: id, confirm: true }))
			.status,
	).toBe(200);
	expect(
		(await scratch().pool.query("select distinct site_id from search_days"))
			.rows,
	).toEqual([{ site_id: b }]);
});
it("runs a bounded daily schedule and treats a withheld day differently from unavailable AI (#446)", async () => {
	await sites.update(a, {
		settings: {
			search_console: {
				property,
				coverage: "domain_and_children",
				schedule: "daily",
				refresh_days: 2,
			},
		},
	});
	await run();
	expect((await status()).next_day).toBe("2026-10-31");
	skip = true;
	await run();
	await run();
	const healthy = await status();
	expect(healthy.state).toBe("done");
	expect(healthy.data_through).toBe("2026-10-30");
	const { loadSearchDays } = await import("./search-console/sync.js");
	const rows = (
		await loadSearchDays(scratch().pool, a, "2026-10-30", "2026-10-31")
	).days;
	expect(
		rows.find((r) => r.day === "2026-10-31" && r.scope === "overall")?.coverage,
	).toBe("unreported");
	await sites.update(a, { settings: { excluded_paths: ["/docs/*"] } });
	expect(
		(
			await loadSearchDays(scratch().pool, a, "2026-10-30", "2026-10-31")
		).days.flatMap((d) => d.pages),
	).toEqual([]);
	await sites.update(a, { settings: { excluded_paths: ["/docs/private/*"] } });
	const id = healthy.connection_id;
	await call(a, "DELETE", "/sync", { connection_id: id, confirm: true });
	clock = new Date(clock.getTime() + 86400000);
	await run();
	expect((await status()).state).toBe("paused");
	skip = false;
	await queue("2026-05-17", "2026-05-17");
	await run();
	expect(
		(
			await loadSearchDays(scratch().pool, a, "2026-05-17", "2026-05-17")
		).days.find((r) => r.scope === "generativeAi")?.coverage,
	).toBe("unavailable");
});
it("never joins a reconnected site's retained data and removes the old connection alone (#446)", async () => {
	await queue();
	await run();
	const id = (await status()).connection_id;
	expect(
		(await call(a, "DELETE", "", { ...first, revision: rev })).status,
	).toBe(200);
	expect((await status()).retained).toEqual([id]);
	const answer = await call(a, "PUT", "", { ...first, credential: account });
	rev = ((await answer.json()) as { revision: string }).revision;
	const { loadSearchDays } = await import("./search-console/sync.js");
	expect((await loadSearchDays(scratch().pool, a, day, day)).days).toHaveLength(
		0,
	);
	await queue();
	await run();
	expect(
		(await call(a, "DELETE", "/sync", { connection_id: id, confirm: true }))
			.status,
	).toBe(200);
	expect((await loadSearchDays(scratch().pool, a, day, day)).days).toHaveLength(
		2,
	);
});
it("rejects AI position, marks local caps and quarantines protocol collisions (#446)", async () => {
	problem = "position";
	await queue();
	await run();
	expect((await status()).failure).toBe("malformed");
	problem = "collision";
	await queue();
	await run();
	const { loadSearchDays } = await import("./search-console/sync.js");
	const rows = async () =>
		(await loadSearchDays(scratch().pool, a, day, day)).days;
	const overall = (await rows()).find((r) => r.scope === "overall");
	expect(overall?.pages).toHaveLength(0);
	expect(overall?.redacted).toBe(2);
	problem = "full";
	await queue();
	await run();
	const full = (await rows()).find((r) => r.scope === "overall");
	expect(full?.capped).toBe(true);
	expect(full?.pages).toHaveLength(500);
});
it("measures physical growth for two sites with two scopes and 30 days (#446)", async () => {
	const { pool } = scratch();
	const size = async () =>
		Number(
			(
				await pool.query(
					"select pg_total_relation_size('search_days') as bytes",
				)
			).rows[0].bytes,
		);
	const before = await size();
	await queue();
	await run();
	await queue(day, day, b);
	await run();
	await pool.query(
		`update search_days d set coverage='reported',total=jsonb_build_object('clicks',50,'impressions',250,'ctr',0.2,'position',case when d.scope='overall' then 4 else null end),pages=(select jsonb_agg(jsonb_build_object('host',case when d.site_id=$1 then 'one.test' else 'two.test' end,'path','/docs/item-'||num,'clicks',num,'impressions',2*num,'ctr',0.5,'position',case when d.scope='overall' then num else null end)) from generate_series(1,100) num)`,
		[a],
	);
	await pool.query(
		`insert into search_days select d.site_id,d.connection_id,d.property,d.source,d.search_type,d.day-num,d.scope,d.aggregation,d.coverage,d.fetched_at,d.total,d.pages,d.redacted,d.capped from search_days d cross join generate_series(1,29) num`,
	);
	const growth = (await size()) - before;
	const count = Number(
		(
			await pool.query(
				"select sum(jsonb_array_length(pages)) as n from search_days",
			)
		).rows[0].n,
	);
	expect(count).toBe(12000);
	expect(growth).toBeGreaterThan(0);
	console.info(
		"bounded PG19 sample, page labels and relation growth bytes",
		count,
		growth,
	);
});
it("compares operator-only overall terms by exact label without inferring sales (#447)", async () => {
	problem = "compare";
	const data = { ...range, revision: other, confirm: true, compare: true };
	expect((await call(b, "POST", "/terms", data, read)).status).toBe(403);
	expect(
		(await call(a, "POST", "/terms", { ...data, revision: rev })).status,
	).toBe(403);
	expect(requests).toHaveLength(0);
	const res = await call(b, "POST", "/terms", data);
	expect(res.status).toBe(200);
	expect(
		requests.map((r) => [r.startDate, r.endDate, r.dimensions, r.scope]),
	).toEqual([
		[day, day, ["query"], "overall"],
		["2026-10-27", "2026-10-27", ["query"], "overall"],
	]);
	const body = await res.json();
	expect(body).toMatchObject({
		previous: {
			from: "2026-10-27",
			to: "2026-10-27",
			terms: [
				{ term, clicks: 4 },
				{ term: "second book", clicks: 7 },
				{ term: "sample book", clicks: 1 },
				{ term: "old term", clicks: 7 },
			],
		},
		comparisons: [
			{ term, click_change: 5, trend: "rising" },
			{ term: "second book", click_change: -5, trend: "falling" },
			{ term: "sample book", click_change: null, trend: "low_volume" },
			{ term: "new term", click_change: null, trend: "unknown" },
			{ term: "old term", click_change: null, trend: "unknown" },
		],
	});
	expect(JSON.stringify(body)).not.toMatch(
		/revenue|conversions|landings|sessions|page|visitor/,
	);
	expect(
		((await dumpDatabase(scratch())) + JSON.stringify(lines)).includes(term),
	).toBe(false);
});
it("keeps overlapping comparisons unavailable after a partial refresh even after an unrelated success (#446)", async () => {
	const { loadSearchDays } = await import("./search-console/sync.js");
	const rows = () => loadSearchDays(scratch().pool, a, day, "2026-10-29");
	await queue(day, "2026-10-29");
	await run();
	await run();
	expect((await rows()).days).toHaveLength(4);
	await queue(day, "2026-10-29");
	await run();
	await expect(rows()).rejects.toThrow("Search Console unavailable");
	problem = "partial";
	await run();
	await expect(rows()).rejects.toThrow("Search Console unavailable");
	problem = "";
	await queue("2026-10-30", "2026-10-30");
	await run();
	await expect(rows()).rejects.toThrow("Search Console unavailable");
	await queue(day, "2026-10-29");
	await run();
	await run();
	expect((await rows()).days).toHaveLength(4);
});
it("stops an automatic refresh when a site switches back to manual (#446)", async () => {
	await sites.update(a, {
		settings: {
			search_console: {
				property,
				coverage: "domain_and_children",
				schedule: "daily",
				refresh_days: 2,
			},
		},
	});
	await run();
	const before = requests.length;
	await sites.update(a, {
		settings: {
			search_console: {
				property,
				coverage: "domain_and_children",
				schedule: "manual",
			},
		},
	});
	await run();
	expect(requests.length).toBe(before);
});
it("binds a claim against removal while waiting and respects a stored quota before preview (#446)", async () => {
	await queue();
	const id = (await status()).connection_id;
	interrupt = async () => {
		interrupt = undefined;
		await call(a, "DELETE", "/sync", { connection_id: id, confirm: true });
	};
	await run();
	expect((await status()).state).toBe("paused");
	expect(
		(await scratch().pool.query("select * from search_days")).rows,
	).toHaveLength(0);
	problem = "quota";
	await queue();
	await run();
	const n = requests.length;
	expect(
		(await call(a, "POST", "/preview", { ...range, revision: rev })).status,
	).toBe(409);
	expect(requests.length).toBe(n);
});
it("records independent AI metrics without position, absent numbers and metadata failures (#446)", async () => {
	problem = "ai";
	await queue();
	await run();
	const { loadSearchDays } = await import("./search-console/sync.js");
	const ai = (await loadSearchDays(scratch().pool, a, day, day)).days.find(
		(d) => d.scope === "generativeAi",
	);
	expect(ai?.total).toEqual({
		clicks: 1,
		impressions: 4,
		ctr: null,
		position: null,
	});
	expect(ai?.pages[0]).toMatchObject({ ctr: 0.5, position: null });
	problem = "metadata";
	await queue();
	await run();
	expect((await status()).failure).toBe("malformed");
});
it("refuses an older claim when the grant rotates during a fetch and never publishes another site (#446)", async () => {
	await queue();
	const serial = (await status()).connection_id;
	interrupt = async () => {
		interrupt = undefined;
		const result = await call(a, "PUT", "", {
			...first,
			revision: rev,
			credential: {
				...account,
				client_email: `replacement-${account.client_email}`,
			},
		});
		rev = ((await result.json()) as { revision: string }).revision;
	};
	await run();
	expect((await status()).connection_id).toBe(serial);
	expect((await status()).state).toBe("blocked");
	expect(
		(await scratch().pool.query("select * from search_days")).rows,
	).toHaveLength(0);
});
it("checks an active grant and site edits before advancing pages and a claim retries only after expiry (#446)", async () => {
	more = true;
	await queue();
	const size = () => requests.length;
	interrupt = async () => {
		interrupt = undefined;
		await sites.update(a, {
			settings: { excluded_paths: ["/docs/private/*", "/docs/hi"] },
		});
	};
	await run();
	expect(size()).toBe(1);
	await run();
	expect(size()).toBe(1);
	clock = new Date(clock.getTime() + 91000);
	await run();
	expect((await status()).state).toBe("done");
	await sites.update(a, { settings: { excluded_paths: ["/docs/private/*"] } });
});
it("backs off again on repeated quota and never runs immediate retry loops (#446)", async () => {
	problem = "quota";
	await queue();
	await run();
	clock = new Date(clock.getTime() + 1200000);
	await run();
	const next = await status();
	expect(Date.parse(next.retry_at) - clock.getTime()).toBeGreaterThanOrEqual(
		86400000,
	);
	clock = new Date(clock.getTime() + 86500000);
	await run();
	expect((await status()).state).toBe("failed");
	const size = requests.length;
	clock = new Date(clock.getTime() + 86500000);
	await run();
	expect(requests.length).toBe(size);
});
it("finds healthy queued sites behind eight conflicting Domain grants (#446)", async () => {
	const make = (slug: string, hostname: string, property?: string) =>
		sites.create({
			name: slug,
			slug,
			hostnames: [hostname],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: property
				? {
						search_console: {
							property,
							coverage: "domain_and_children",
							schedule: "daily",
						},
					}
				: {},
		});
	for (let i = 0; i < 8; i++) {
		const root = `blocked${i}.test`;
		const property = `sc-domain:${root}`;
		const site = await make(`blocked${i}`, root, property);
		const answer = await call(site.id, "PUT", "", {
			property,
			hosts: [root],
			revision: null,
			credential: account,
		});
		expect(answer.status).toBe(200);
		await make(`child${i}`, `other.${root}`);
	}
	await queue();
	await run();
	expect((await status()).state).toBe("done");
	expect(requests.length).toBe(3);
});
it("does not keep importing with a revoked grant observed before the next day (#446)", async () => {
	await queue(day, "2026-10-29");
	await run();
	const size = requests.length;
	await scratch().pool.query(
		"update search_console_connections set state='denied' where site_id=$1",
		[a],
	);
	await run();
	expect(requests.length).toBe(size);
	expect((await status()).state).toBe("blocked");
});
