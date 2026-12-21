import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "./run.js";
import {
	type FakeApi,
	type Routes,
	silentServer,
	startFakeApi,
} from "./testing/fake-api.js";
import { plausibleRoutes, stats } from "./testing/plausible.js";

const key = randomUUID();
const v2 = "POST /api/v2/query";
const site = "GET /api/v1/sites/shop.test";
const catalogue = "GET /api/v1/sites/goals";
const args = ["migrate", "plausible", "inspect"];
const windowArgs = ["--from", "2026-10-01", "--to", "2026-10-31"];
let metrics: FakeApi;
let provider: FakeApi;
beforeEach(async () => {
	metrics = await startFakeApi({});
	provider = await startFakeApi(plausibleRoutes);
});
afterEach(async () => {
	await Promise.all([provider.close(), metrics.close()]);
	expect(metrics.requests.length).toBe(0);
});
async function fake(change: Routes) {
	await provider.close();
	provider = await startFakeApi({ ...plausibleRoutes, ...change });
}
async function inspect(
	extra: string[] = [],
	json = true,
	secret: string = key,
	base = provider.url,
) {
	const out: string[] = [],
		err: string[] = [];
	const code = await run(
		[
			...args,
			"--site",
			"shop.test",
			"--base",
			base,
			...extra,
			...(json ? ["--json"] : []),
		],
		{
			env: {
				PLAUSIBLE_API_KEY: secret,
				METRICS_URL: metrics.url,
				METRICS_API_KEY: randomUUID(),
			},
			out: (s) => out.push(s),
			err: (s) => err.push(s),
			timeoutMs: 500,
			fetch: async (request) => {
				if (new URL(request.url).hostname !== "127.0.0.1")
					throw new Error("Non-loopback test request");
				return fetch(request);
			},
		},
	);
	const printed = [...out, ...err].join("\n");
	expect(printed.includes(key) || printed.includes("sensitive-")).toBe(false);
	return {
		code,
		printed,
		data: json && out.length ? JSON.parse(out.join("")) : null,
	};
}
it("reads only the selected site with v2 and probes the exact joint reports", async () => {
	const { code, data } = await inspect([...windowArgs, "--goal", "Signup"]);
	expect(code).toBe(0);
	expect(data).toMatchObject({
		site: "shop.test",
		api: "v2",
		time_zone: "Europe/Oslo",
		zone_source: "provider",
		earliest: "2021-08-03",
		sampling: "unknown",
		reports: {
			day: { status: "readable", imports: "included" },
			outbound: { status: "readable", configured: true },
			goal_1: { configured: true, status: "readable" },
		},
	});
	const requests = provider.requests;
	expect(requests[0]?.path).toBe("/api/v2/query");
	expect(
		requests.every(
			(r) =>
				r.headers.authorization === `Bearer ${key}` &&
				!r.body.includes(key) &&
				!r.path.includes(key),
		),
	).toBe(true);
	expect(
		requests.every((r) =>
			[v2, site, catalogue].includes(`${r.method} ${r.path}`),
		),
	).toBe(true);
	expect(
		requests.find((r) => r.path.endsWith("/goals"))?.query.get("site_id"),
	).toBe("shop.test");
	const queries = requests
		.filter((r) => r.method === "POST")
		.map((r) => JSON.parse(r.body));
	expect(queries.map((q) => q.dimensions.join(",")).sort()).toEqual(
		[
			"time:day",
			"time:day",
			"time:day",
			"time:day,event:page",
			"time:day,visit:source",
			"time:day,visit:country",
			"time:day,visit:device",
			"time:day,visit:utm_campaign",
			"time:day,visit:country,event:page",
			"time:day,event:goal",
			"time:day,event:page,event:props:url",
		].sort(),
	);
	for (const q of queries) {
		expect(q).toMatchObject({
			site_id: "shop.test",
			include: { imports: true },
			pagination: { limit: 1, offset: 0 },
		});
		if (q.date_range !== "all")
			expect(q.date_range).toEqual(["2026-10-01", "2026-10-31"]);
	}
	expect(queries.find((q) => q.date_range === "all").order_by).toEqual([
		["time:day", "asc"],
	]);
	expect(
		queries.find((q) => q.dimensions.includes("event:props:url")),
	).toMatchObject({
		metrics: ["events"],
		filters: [["is", "event:goal", ["Outbound Link: Click"]]],
	});
	expect(queries.some((q) => q.filters?.[0]?.[2]?.[0] === "Signup")).toBe(true);
	const text = await inspect([], false);
	expect(text.printed).toContain("Europe/Oslo");
	expect(text.printed).toContain("2021-08-03");
	expect(text.printed).toContain("outbound");
});
it("distinguishes unsupported combinations, import limits, missing goals and configured but empty goals", async () => {
	await fake({
		[v2]: (r) => {
			const q = JSON.parse(r.body);
			if (
				q.dimensions.includes("visit:country") &&
				q.dimensions.includes("event:page")
			)
				return { status: 400, body: { error: "sensitive-unsupported" } };
			const reply = stats(r);
			if (q.filters || q.date_range === "all")
				return { status: 200, body: { query: q, results: [], meta: {} } };
			return {
				status: 200,
				body: {
					...reply.body,
					meta: {
						imports_included: false,
						imports_warning: "sensitive-message",
						warnings: [{ code: "sensitive-code" }],
					},
				},
			};
		},
	});
	const { data } = await inspect(["--goal", "Signup", "--goal", "Unknown"]);
	expect(data).toMatchObject({
		earliest: null,
		reports: {
			day: { status: "readable", imports: "excluded", warning: true },
			country: { status: "readable" },
			country_page: { status: "unsupported" },
			goal_1: { configured: true, status: "empty" },
			goal_2: { configured: false, status: "missing" },
		},
	});
});
it("never guesses a goal is absent from an incomplete list or a site timezone from local time", async () => {
	await fake({
		[site]: { status: 404 },
		[catalogue]: {
			status: 200,
			body: { goals: [], meta: { after: "sensitive-next", before: null } },
		},
	});
	expect((await inspect(["--goal", "Signup"])).data).toMatchObject({
		time_zone: null,
		reports: { goal_1: { configured: null } },
	});
	expect((await inspect(["--time-zone", "Europe/Paris"])).data).toMatchObject({
		time_zone: "Europe/Paris",
		zone_source: "operator",
	});
});
it.each([
	[401, "denied"],
	[403, "denied"],
	[429, "throttled"],
	[500, "unobservable"],
	[400, "unsupported"],
] as const)(
	"stops on %i and prints no response text",
	async (status, state) => {
		await fake({ [v2]: { status, body: { error: `sensitive-error${key}` } } });
		const { data, code } = await inspect();
		expect(code).toBe(1);
		expect(data).toMatchObject({ api: null, status: state });
		expect(provider.requests.length).toBe(1);
		expect((await inspect([], false)).printed).toContain(state);
	},
);
it("cannot forward credentials on a redirect", async () => {
	await fake({
		[v2]: {
			status: 307,
			headers: { location: `${metrics.url}/sensitive-redirect` },
		},
	});
	expect((await inspect()).data.status).toBe("redirect");
	expect(provider.requests.length).toBe(1);
});
it("uses the documented native daily v1 fallback only on a missing v2 route", async () => {
	await fake({ [v2]: { status: 404 } });
	const { data } = await inspect(windowArgs);
	expect(data).toMatchObject({
		api: "v1",
		earliest: null,
		reports: {
			day: { status: "readable", imports: "excluded" },
			page: { status: "unobservable" },
		},
	});
	expect(Object.fromEntries(provider.requests[1]?.query ?? [])).toEqual({
		site_id: "shop.test",
		period: "custom",
		date: "2026-10-01,2026-10-31",
		interval: "day",
		metrics: "visitors,visits,pageviews",
		with_imported: "false",
	});
	expect(provider.requests.filter((r) => r.method === "POST").length).toBe(1);
});
it("rejects malformed and mismatched answers, without version guessing", async () => {
	for (const answer of [
		{ raw: "sensitive-text" },
		{ body: { results: [] } },

		{ body: { query: { site_id: "wrong.test" }, results: [], meta: {} } },
	]) {
		await fake({ [v2]: { status: 200, ...answer } });
		expect((await inspect()).data.status).toBe("unobservable");
		expect(provider.requests.length).toBe(1);
	}
});
it("stops further reads on throttling even after a successful probe", async () => {
	await fake({ [site]: { status: 429 } });
	expect((await inspect()).data.status).toBe("throttled");
	expect(provider.requests.at(-1)?.path).toBe("/api/v1/sites/shop.test");
});
it("bounds a stalled request", async () => {
	const silent = await silentServer();
	try {
		expect((await inspect([], true, key, silent.url)).data.status).toBe(
			"unobservable",
		);
	} finally {
		await silent.close();
	}
});
it("requires explicit safe inputs and environment access before sending anything", async () => {
	for (const extra of [
		["--api-key", key],
		["--from", "2026-10-01"],
		["--from", "2026-02-29", "--to", "2026-10-01"],
		["--time-zone", "nonsense"],
		["--site", "../goals"],
		["--goal", "x\n"],
		["--goal", key],
		["--base", provider.url],
		["--site", "other.test"],
		[`--${key}`],
		Array.from({ length: 6 }, (_, i) => ["--goal", String(i)]).flat(),
		["--from", "2025-01-01", "--to", "2026-01-03"],
	]) {
		expect((await inspect(extra)).code).toBe(2);
	}
	for (const base of [
		"http://example.test",
		"https://user@127.0.0.1",
		"https://127.0.0.1?x=y",
		`${provider.url}/api/../v1`,
	]) {
		expect((await inspect([], true, key, base)).code).toBe(2);
	}
	expect((await inspect([], true, "")).code).toBe(2);
	expect(provider.requests.length).toBe(0);
});

it("withholds capability on oversized or invalid rows and verifies the returned site", async () => {
	for (const change of [
		{ padding: "x".repeat(300000) },
		{ results: [{ dimensions: ["2025-10-10"], metrics: [1, 2, 3] }] },
		{ results: [{ dimensions: ["2026-10-10"], metrics: [-1, 2, 3] }] },
		{ results: [{ dimensions: ["2026-10-10"], metrics: [1] }] },
	]) {
		await fake({
			[v2]: (r) => ({ status: 200, body: { ...stats(r).body, ...change } }),
		});
		expect((await inspect(windowArgs)).data.status).toBe("unobservable");
		expect(provider.requests.length).toBe(1);
	}
	await fake({
		[site]: {
			status: 200,
			body: { domain: "sensitive-other", timezone: "Europe/Paris" },
		},
	});
	expect((await inspect()).data.status).toBe("unobservable");
	expect(provider.requests.length).toBe(2);
});

it("does not mistake an ignored filter or sort order for coverage", async () => {
	await fake({
		[v2]: (r) => {
			const response = stats(r);
			const query = response.body.query;
			if (query.order_by[0][0] === "time:day")
				query.order_by = [["visitors", "desc"]];
			if (query.filters) query.filters = [];
			return response;
		},
	});
	expect((await inspect(["--goal", "Signup"])).data).toMatchObject({
		earliest: null,
		reports: {
			history: { status: "unobservable" },
			goal_1: { status: "unobservable" },
		},
	});
});

it("accepts empty v2 daily results and does not invent activity on zero v1 rows", async () => {
	await fake({
		[v2]: (r) => ({ status: 200, body: { ...stats(r).body, results: [] } }),
	});
	expect((await inspect()).data).toMatchObject({
		api: "v2",
		status: "empty",
		earliest: null,
	});
	await fake({
		[v2]: { status: 405 },
		"GET /api/v1/stats/timeseries": {
			status: 200,
			body: {
				results: [{ date: "2026-10-10", visitors: 0, visits: 0, pageviews: 0 }],
			},
		},
	});
	expect((await inspect()).data).toMatchObject({ api: "v1", status: "empty" });
});

it("explains external reads and requires both source arguments", async () => {
	for (const flags of [
		[],
		["--site", "shop.test"],
		["--base", provider.url],
		["--help"],
	]) {
		let printed = "";
		const code = await run([...args, ...flags], {
			env: { PLAUSIBLE_API_KEY: key },
			out: (value) => {
				printed += value;
			},
			err: () => {},
		});
		if (flags.includes("--help")) {
			expect(code).toBe(0);
			expect(printed).toContain("PLAUSIBLE_API_KEY");
			expect(printed).not.toContain("Makes no request");
		} else expect(code).toBe(2);
	}
	expect(provider.requests.length).toBe(0);
});

it.each([
	{ date_range: ["2026-10-02T00:00:00+02:00", "2026-10-31T23:59:59+01:00"] },
	{ date_range: ["2026-10-01T10:00:00+02:00", "2026-10-31T23:59:59+01:00"] },
	{ date_range: ["2026-10-01T00:00:00+02:00", "2026-10-30T23:59:59+01:00"] },
	{ filters: [["is", "visit:country", ["FR"]]] },
	{ pagination: { limit: 1, offset: 50 } },
])(
	"rejects a narrowed or shifted echo even with no rows %j",
	async (change) => {
		await fake({
			[v2]: (r) => ({
				status: 200,
				body: {
					query: { ...stats(r).body.query, ...change },
					results: [],
					meta: {},
				},
			}),
		});
		expect((await inspect(windowArgs)).data.status).toBe("unobservable");
	},
);
