import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readPlausiblePlan } from "./plausible/plan.js";
import { run } from "./run.js";
import {
	type FakeApi,
	type Recorded,
	type Routes,
	startFakeApi,
} from "./testing/fake-api.js";
import { plausibleRoutes } from "./testing/plausible.js";

const key = randomUUID();
const v2 = "POST /api/v2/query";
const first = "2026-10-01",
	last = "2026-10-03";
const target = [
	"--target",
	"local-shop",
	"--from",
	first,
	"--to",
	last,
	"--time-zone",
	"Europe/Oslo",
	"--cutoff",
	"2026-10-04",
	"--imports",
	"exclude",
];
let provider: FakeApi;
const catalogue = "GET /api/v1/sites/goals";
const fakeSite = "GET /api/v1/sites/shop.test";

function pages(request: Recorded) {
	const q = JSON.parse(request.body);
	const { offset, limit } = q.pagination;
	const labels: Record<string, string> = {
		"time:day": first,
		"event:page": "/first",
		"visit:source": "private-source",
		"visit:utm_campaign": "private-campaign",
		"visit:country": "SE",
		"visit:device": "Desktop",
		"event:props:url":
			"https://private-dest.test/out?access=private-parameter#private-fragment",
	};
	const metrics = q.metrics.length === 2 ? [7, 3] : [2, 3, 6];
	const dimensions = q.dimensions.map((name: string) => labels[name]);
	const rows = [{ dimensions, metrics }];
	if (q.dimensions.join(",") === "time:day,event:page") {
		rows.length = 0;
		for (let i = 0; i < 205; i++)
			rows.push({
				dimensions: [
					i < 103 ? first : last,
					`/item-${String(i).padStart(3, "0")}`,
				],
				metrics,
			});
	}
	return {
		status: 200,
		body: {
			query: q,
			results: rows.slice(offset, offset + limit),
			meta: { total_rows: rows.length, imports_included: q.include.imports },
		},
	};
}
async function fake(change: Routes = {}) {
	await provider?.close();
	provider = await startFakeApi({ ...plausibleRoutes, [v2]: pages, ...change });
}
beforeEach(async () => await fake());
afterEach(async () => {
	await provider.close();
	expect(
		provider.requests.every((r) =>
			[v2, catalogue, fakeSite, "GET /api/v1/stats/timeseries"].includes(
				`${r.method} ${r.path}`,
			),
		),
	).toBe(true);
});
async function plan(
	extra = target,
	json = true,
	transport?: (request: Request) => Promise<Response>,
	site = "shop.test",
) {
	const out: string[] = [],
		err: string[] = [];
	const code = await run(
		[
			"migrate",
			"plausible",
			"plan",
			"--base",
			provider.url,
			"--site",
			site,
			...extra,
			...(json ? ["--json"] : []),
		],
		{
			env: { PLAUSIBLE_API_KEY: key },
			timeoutMs: 1000,
			out: (s) => out.push(s),
			err: (s) => err.push(s),
			fetch: async (r) => {
				if (new URL(r.url).origin !== provider.url)
					throw Error("unexpected target");
				return transport ? transport(r) : fetch(r);
			},
		},
	);
	const printed = out.concat(err).join("\n");
	for (const value of [
		key,
		"private-",
		"Signup",
		"/item-",
		"shop.test",
		"local-shop",
	])
		expect(printed.includes(value)).toBe(false);
	return {
		code,
		printed,
		data: json && out.length ? JSON.parse(out.join("")) : null,
	};
}
it("reads exact reports once per page, including ties, sparse dates and a short last batch", async () => {
	const args = [...target, "--goal", "Signup"];
	const { code, data } = await plan(args);
	expect(code).toBe(0);
	expect(data).toMatchObject({
		api: "v2",
		reports: {
			page: { status: "sparse", rows: 205, missing_days: 1 },
			total: { status: "complete", rows: 1 },
			goal_1: { rows: 1 },
			page_destination: { rows: 1 },
		},
	});
	expect(data.fingerprint).toMatch(/^[a-f0-9]{64}$/);
	expect(data.requests).toBe(provider.requests.length);
	const requests = provider.requests
		.filter((r) => r.method === "POST")
		.map((r) => JSON.parse(r.body));
	const dims = requests.map((q) => q.dimensions.join(","));
	for (const dim of [
		"visit:source",
		"visit:country",
		"visit:device",
		"visit:utm_campaign",
	]) {
		expect(dims).toContain(`time:day,${dim}`);
		expect(dims).toContain(`time:day,event:page,${dim}`);
	}
	expect(
		requests
			.filter((q) => q.dimensions.join(",") === "time:day,event:page")
			.map((q) => q.pagination.offset),
	).toEqual([0, 100, 200]);
	expect(
		requests.find((q) => q.dimensions.includes("event:props:url")),
	).toMatchObject({
		metrics: ["events", "visitors"],
		filters: [["is", "event:goal", ["Outbound Link: Click"]]],
	});
	expect(requests.find((q) => !q.dimensions.length)).toMatchObject({
		date_range: [first, last],
		metrics: ["visitors", "visits", "pageviews"],
	});
	for (const q of requests) {
		expect(q.include).toEqual({ imports: false, total_rows: true });
		expect(q.order_by).toEqual(
			q.dimensions.length
				? q.dimensions.map((d: string) => [d, "asc"])
				: [["visitors", "desc"]],
		);
		expect(q.pagination.limit).toBe(100);
	}
	expect((await plan(args, false)).printed).toContain(data.fingerprint);
	expect((await plan(args)).data.fingerprint).toBe(data.fingerprint);
	expect(
		(await plan(args.map((x) => (x === "local-shop" ? "other" : x)))).data
			.fingerprint,
	).not.toBe(data.fingerprint);
});

it("requires closed local dates, cutoff, zone, target and explicit imports decision before transport", async () => {
	for (let i = 0; i < target.length; i += 2)
		expect(
			(await plan(target.filter((_v, j) => j !== i && j !== i + 1))).code,
		).toBe(2);
	for (const [flag, value] of [
		["--cutoff", last],
		["--imports", "maybe"],
		["--target", "/private-path"],
	] as const) {
		const bad = [...target];
		bad[bad.indexOf(flag) + 1] = value;
		expect((await plan(bad)).code).toBe(2);
	}
	const today = new Date().toISOString().slice(0, 10),
		tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
	expect(
		(
			await plan([
				"--target",
				"shop",
				"--from",
				today,
				"--to",
				today,
				"--cutoff",
				tomorrow,
				"--imports",
				"exclude",
				"--time-zone",
				"UTC",
			])
		).code,
	).toBe(2);
	expect(provider.requests.length).toBe(0);
});

it("refuses an incompatible source zone", async () => {
	const result = await plan(
		target.map((x) => (x === "Europe/Oslo" ? "Asia/Tokyo" : x)),
	);
	expect(result.code).toBe(1);
	expect(result.printed).toContain("zone_mismatch");
});
it("marks unavailable goals and unsupported joint reports, and fingerprints observed support", async () => {
	const args = [...target, "--goal", "absent"];
	const ok = await plan(args);
	expect(ok.code).toBe(0);
	expect(ok.data.reports.goal_1.status).toBe("missing");
	let unsupported = false;
	await fake({
		[v2]: (r) =>
			unsupported &&
			JSON.parse(r.body).dimensions.join(",") ===
				"time:day,event:page,visit:device"
				? { status: 400, body: { error: "private-detail" } }
				: pages(r),
	});
	const before = (await plan(args)).data.fingerprint;
	unsupported = true;
	const after = await plan(args);
	expect(after.code).toBe(0);
	expect(after.data.reports.page_device.status).toBe("unsupported");
	expect(after.data.fingerprint).not.toBe(before);
});
it.each([
	"repeat",
	"changed",
	"incomplete",
	"bad_count",
	"warning",
	"imports",
	"shifted",
	"unsafe",
	"over_budget",
	"order",
])("rejects %s without successful fingerprint", async (mode) => {
	await fake({
		[v2]: (r) => {
			const ret = pages(r);
			const q = ret.body.query;
			if (
				q.dimensions.join(",") !== "time:day,event:page" ||
				q.pagination.offset !== (mode === "over_budget" ? 0 : 100)
			)
				return ret;
			const row = ret.body.results[0];
			if (!row) throw Error("missing fixture row");
			switch (mode) {
				case "repeat":
					row.dimensions = [first, "/item-000"];
					break;
				case "changed":
					ret.body.meta.total_rows++;
					break;
				case "incomplete":
					ret.body.results.pop();
					break;
				case "bad_count":
					row.metrics[0] = -1;
					break;
				case "warning":
					Object.assign(ret.body.meta, {
						metric_warnings: { events: { warning: "private-detail" } },
					});
					break;
				case "imports":
					ret.body.meta.imports_included = true;
					break;
				case "shifted":
					q.date_range[0] = last;
					break;
				case "unsafe":
					row.dimensions = [first, "/private-marker?access=private-param"];
					break;
				case "over_budget":
					ret.body.meta.total_rows = 999999;
					break;
				case "order":
					q.order_by = [];
					break;
			}
			return ret;
		},
	});
	const result = await plan();
	expect(result.code).toBe(1);
	if (mode === "over_budget") expect(result.data.status).toBe("budget");
	expect(result.data.fingerprint).toBeNull();
});
it.each([401, 403, 429, 302, 500])(
	"stops on %i without retry or redirect",
	async (status) => {
		await fake({
			[v2]: {
				status,
				body: { error: "private-body" },
				headers: { location: `${provider.url}/private-location` },
			},
		});
		const result = await plan();
		expect(result.code).toBe(1);
		expect(result.data.fingerprint).toBeNull();
		expect(provider.requests.filter((r) => r.method === "POST")).toHaveLength(
			1,
		);
	},
);
it("reports an interrupted read without retrying", async () => {
	let calls = 0;
	const result = await plan(target, true, async (r) => {
		if (r.method === "GET") return fetch(r);
		calls++;
		throw new DOMException("private-timeout", "TimeoutError");
	});
	expect(result.code).toBe(1);
	expect(calls).toBe(1);
	expect(result.data.fingerprint).toBeNull();
});
it("only plans v1 days after v2 route absence and explicit exclusion of imports", async () => {
	await fake({
		[v2]: { status: 404 },
		"GET /api/v1/stats/timeseries": {
			status: 200,
			body: {
				results: [{ date: first, visitors: 1, visits: 2, pageviews: 3 }],
			},
		},
	});
	const result = await plan();
	expect(result.code).toBe(0);
	expect(result.data).toMatchObject({
		api: "v1",
		reports: {
			day: { rows: 1, missing_days: 2 },
			total: { status: "unsupported" },
			page_country: { status: "unsupported" },
		},
	});
	expect(
		(await plan(target.map((x) => (x === "exclude" ? "include" : x)))).code,
	).toBe(1);
});

it("retains the original snapshot, exact counts and sanitized labels for a later consumer", async () => {
	const result = await readPlausiblePlan({
		values: {
			base: provider.url,
			site: "shop.test",
			target: "local-shop",
			from: first,
			to: last,
			"time-zone": "Europe/Oslo",
			imports: "include",
			cutoff: "2026-10-04",
			goal: ["Signup"],
		},
		env: { PLAUSIBLE_API_KEY: key },
		provider: { timeoutMs: 1000, fetch: (r) => fetch(r) },
	});
	expect(result.summary.status).toBe("planned");
	expect(result.reports.total).toMatchObject({
		from: first,
		to: last,
		rows: [{ day: null, labels: [], visitors: 2, visits: 3, pageviews: 6 }],
	});
	expect(result.reports.page?.rows.map((r) => r.labels[0])).toEqual(
		Array.from(
			{ length: 205 },
			(_, i) => `/item-${String(i).padStart(3, "0")}`,
		),
	);
	expect(result.reports.goal_1?.rows).toEqual([
		{ labels: ["Signup"], day: first, events: 7, visitors: 3 },
	]);
	expect(result.reports.page_destination?.rows).toEqual([
		{
			day: first,
			labels: ["/first", "private-dest.test/out"],
			events: 7,
			visitors: 3,
		},
	]);
	expect(JSON.stringify(result)).not.toMatch(
		/private-parameter|private-fragment|https:/,
	);
});
it.each(["unsafe", "collision"])("rejects a destination %s", async (mode) => {
	await fake({
		[v2]: (r) => {
			const ret = pages(r);
			if (ret.body.query.dimensions.includes("event:props:url")) {
				if (mode === "unsafe")
					ret.body.results = [
						{
							dimensions: [
								first,
								"/first",
								"https://private-name:private-pass@private-dest.test/",
							],
							metrics: [2, 1],
						},
					];
				else {
					ret.body.results.push({
						dimensions: [
							first,
							"/first",
							"https://private-dest.test/out?other=private-parameter",
						],
						metrics: [2, 1],
					});
					ret.body.meta.total_rows++;
				}
			}
			return ret;
		},
	});
	const result = await plan();
	expect(result.code).toBe(1);
	expect(result.data.status).toBe(mode === "unsafe" ? "unsafe" : "changed");
	expect(result.data.fingerprint).toBeNull();
});
it("fails when a provider omits requested imports", async () => {
	await fake({
		[v2]: (r) => {
			const ret = pages(r);
			ret.body.meta.imports_included = false;
			return ret;
		},
	});
	const result = await plan(
		target.map((x) => (x === "exclude" ? "include" : x)),
	);
	expect(result.data.status).toBe("imports_mismatch");
	expect(result.code).toBe(1);
});
it("refuses a different site before a fallback", async () => {
	await fake({
		[fakeSite]: {
			status: 200,
			body: { domain: "private-other.test", timezone: "Europe/Oslo" },
		},
		[v2]: { status: 404 },
	});
	expect((await plan()).data.status).toBe("identity");
	expect(provider.requests).toHaveLength(1);
});
it.each(["redirect", "imports", "duplicate", "shifted"])(
	"rejects a v1 %s",
	async (mode) => {
		const row = {
			date: mode === "shifted" ? "2026-10-04" : first,
			visitors: 1,
			visits: 2,
			pageviews: 3,
		};
		await fake({
			[v2]: { status: 405 },
			"GET /api/v1/stats/timeseries": {
				status: mode === "redirect" ? 302 : 200,
				headers: { location: "https://private-other.test/" },
				body: {
					meta: { imports_included: mode === "imports" },
					results: mode === "duplicate" ? [row, row] : [row],
				},
			},
		});
		const result = await plan();
		expect(result.code).toBe(1);
		expect(result.data.fingerprint).toBeNull();
	},
);

it("checks source and dates against historical storage limits before transport", async () => {
	expect((await plan(target, true, undefined, "localhost")).code).toBe(2);
	expect(
		(
			await plan(
				target.map((x) =>
					x === first ? "1999-12-30" : x === last ? "1999-12-31" : x,
				),
			)
		).code,
	).toBe(2);
	expect(provider.requests).toHaveLength(0);
});

it.each([
	["valid", "+02:00", "+01:00", 0],
	["UTC endpoints", "Z", "Z", 1],
	["stale summer offset", "+02:00", "+02:00", 1],
	["early winter offset", "+01:00", "+01:00", 1],
] as const)(
	"checks both Oslo offsets across DST (%s)",
	async (_mode, start, end, expected) => {
		const args = target.map((x) =>
			x === last ? "2026-10-25" : x === "2026-10-04" ? "2026-10-26" : x,
		);
		await fake({
			[v2]: (r) => {
				const ret = pages(r);
				ret.body.query.date_range = [
					`${first}T00:00:00${start}`,
					`2026-10-25T23:59:59${end}`,
				];
				return ret;
			},
		});
		const result = await plan(args);
		expect(result.code).toBe(expected);
		if (expected) expect(result.data.fingerprint).toBeNull();
	},
);
it("refuses a previously unseen path sorting before the previous batch", async () => {
	await fake({
		[v2]: (r) => {
			const ret = pages(r);
			if (ret.body.query.pagination.offset === 100)
				ret.body.results[0] = {
					dimensions: [first, "/early"],
					metrics: [2, 3, 6],
				};
			return ret;
		},
	});
	const result = await plan();
	expect(result.code).toBe(1);
	expect(result.data.fingerprint).toBeNull();
});
it.each([
	["https://private-dest.test/z", 1],
	["http://private-z.test/z", 0],
] as const)(
	"compares raw outbound cells in the full tuple before removing URL parts (%s)",
	async (url, expected) => {
		await fake({
			[v2]: (r) => {
				const ret = pages(r);
				if (ret.body.query.dimensions.includes("event:props:url")) {
					ret.body.results = [
						{ dimensions: [first, "/first", url], metrics: [2, 1] },
						{
							dimensions: [first, "/first", "https://private-dest.test/a"],
							metrics: [3, 2],
						},
					];
					ret.body.meta.total_rows = 2;
				}
				return ret;
			},
		});
		const result = await plan();
		expect(result.code).toBe(expected);
		if (expected) expect(result.data.fingerprint).toBeNull();
	},
);
it.each([
	"ok",
	"loop",
	"warning",
	"denied",
	"missing_cursor",
	"repeated_goal",
	"budget",
])(
	"reads all goal catalogue pages within the plan budget (%s)",
	async (mode) => {
		const cursor = "private-cursor+/=&";
		let calls = 0;
		await fake({
			[catalogue]: (r) => {
				calls++;
				const next = r.query.has("after");
				if (next && mode === "denied") return { status: 403 };
				const display_name =
					mode === "budget"
						? `goal-${calls}`
						: !next || mode === "repeated_goal"
							? "Outbound Link: Click"
							: "Signup";
				const after =
					mode === "budget"
						? String(calls)
						: !next || mode === "loop"
							? cursor
							: mode === "missing_cursor"
								? undefined
								: null;
				return {
					status: 200,
					body: {
						goals: [{ display_name }],
						meta: {
							before: next ? "private-before" : null,
							after,
							limit: 100,
							...(next && mode === "warning"
								? { warning: "private-detail" }
								: {}),
						},
					},
				};
			},
		});
		const result = await plan([
			...target,
			"--goal",
			"Signup",
			"--goal",
			"absent",
		]);
		if (mode === "ok") {
			expect(result.data.reports.goal_1.status).toBe("sparse");
			expect(result.data.reports.goal_2.status).toBe("missing");
			expect(result.data.reports.page_destination.rows).toBe(1);
			expect(
				provider.requests
					.filter((r) => r.path === "/api/v1/sites/goals")
					.map((r) => Object.fromEntries(r.query)),
			).toEqual([
				{ site_id: "shop.test" },
				{ site_id: "shop.test", after: cursor },
			]);
		} else {
			expect(result.code).toBe(1);
			expect(result.data.fingerprint).toBeNull();
		}
		if (mode === "budget") {
			expect(result.data.status).toBe("budget");
			expect(result.data.requests).toBe(200);
		} else expect(calls).toBe(2);
	},
);

it("refuses malformed provider paths before URL normalization", async () => {
	for (const bad of [
		"pa\nth",
		"path ",
		"path\t",
		"skip/../path",
		"./path",
		"skip/%2e%2e/path",
		"skip\\..\\path",
	]) {
		await fake({
			[v2]: (r) => {
				const ret = pages(r);
				if (ret.body.query.dimensions.includes("event:props:url")) {
					ret.body.results = [
						{
							dimensions: [first, "/first", `https://private-dest.test/${bad}`],
							metrics: [2, 1],
						},
					];
					ret.body.meta.total_rows = 1;
				}
				return ret;
			},
		});
		const result = await plan();
		expect.soft(result.code).toBe(1);
		expect.soft(result.data.fingerprint).toBeNull();
	}
});
