import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { run } from "./run.js";
import { type FakeApi, startFakeApi } from "./testing/fake-api.js";
import { siteFixture } from "./testing/fixtures.js";
import { plausibleRoutes } from "./testing/plausible.js";
import { fakeApiKey } from "./testing/secrets.js";
import {
	frozen,
	independentSlices,
	nativeEvidence,
	weekOptions,
	weekQuery,
} from "./testing/verification.js";

const site = siteFixture();
const key = fakeApiKey(),
	secret = randomUUID(),
	id = randomUUID();
let api: FakeApi, provider: FakeApi, plan: string, manifestHash: string;
let slices: ReturnType<typeof independentSlices>,
	native: ReturnType<typeof nativeEvidence>,
	condition: string;
let selection: string[], parallel: string[];
async function call(verb: string, args: string[], human = false) {
	const out: string[] = [],
		err: string[] = [];
	const code = await run(
		["migrate", "plausible", verb, ...args, ...(human ? [] : ["--json"])],
		{
			env: {
				METRICS_URL: api.url,
				METRICS_API_KEY: key,
				PLAUSIBLE_API_KEY: secret,
			},
			out: (t) => out.push(t),
			err: (t) => err.push(t),
		},
	);
	const text = [...out, ...err].join("\n");
	for (const marker of [
		secret,
		key,
		"/a",
		"sensitive",
		"checkout",
		"sample",
		"private",
	])
		expect(text.includes(marker)).toBe(false);
	return {
		code,
		text,
		data: human || !out.length ? null : JSON.parse(out.join("")),
	};
}
beforeEach(async () => {
	condition = "";
	slices = independentSlices();
	native = nativeEvidence(site.id);
	provider = await startFakeApi({
		...plausibleRoutes,
		"POST /api/v2/query": (r) => {
			const result = weekQuery(r);
			const { query } = result.body;
			if (condition === "disconnect")
				return { status: 503, body: { error: "private" } };
			if (
				condition === "unsupported" &&
				query.dimensions.includes("visit:device")
			)
				return { status: 422 };
			if (
				condition === "sparse" &&
				query.dimensions.includes("visit:country")
			) {
				result.body.results = [];
				result.body.meta.total_rows = 0;
			}
			if (condition === "zero" && query.dimensions.includes("event:props:url"))
				result.body.results = [
					{
						dimensions: [frozen, "/a", "https://shop.test/checkout"],
						metrics: [0, 0],
					},
				];
			if (condition === "skip" && query.dimensions.join("") === "time:day") {
				result.body.results.pop();
				result.body.meta.total_rows = 6;
			}
			return result;
		},
	});
	function receipt() {
		return {
			id,
			site_id: site.id,
			active_id: null,
			state: "ready",
			generation: "3".repeat(64),
			manifest_hash: manifestHash,
			target: site.slug,
			source: "shop.test",
			zone: site.time_zone,
			api: "v2",
			from: frozen,
			to: frozen,
			cutoff: "2026-10-11",
			plan,
			stored: 12,
			expected: 12,
			matches: true,
		};
	}
	api = await startFakeApi({
		"GET /v1/sites/{id}": { status: 200, body: site },
		"POST /v1/sites/{id}/history": (r) => {
			manifestHash = createHash("sha256").update(r.body).digest("hex");
			return { status: 200, body: { id } };
		},
		"POST /v1/sites/{id}/history/{import_id}/chunks": {
			status: 200,
			body: { outcome: "duplicate" },
		},
		"GET /v1/sites/{id}/history/{import_id}": () => ({
			status: 200,
			body: receipt(),
		}),
		"GET /v1/sites/{id}/history/{import_id}/verify": () => ({
			status: 200,
			body: {
				status: receipt(),
				mapping_valid: condition !== "mapping",
				slices,
			},
		}),
		"POST /v1/sites/{id}/query/totals": () => ({
			status: 200,
			body: native.totals,
		}),
		"POST /v1/sites/{id}/query/timeseries": () => ({
			status: 200,
			body: native.timeseries,
		}),
		"POST /v1/sites/{id}/query/breakdown": () => ({
			status: 200,
			body: native.breakdown,
		}),
	});
	const source = [
		"--base",
		provider.url,
		"--site",
		"shop.test",
		"--target",
		"shop",
		"--from",
		frozen,
		"--to",
		frozen,
		"--time-zone",
		site.time_zone,
		"--cutoff",
		"2026-10-11",
		"--imports",
		"exclude",
	];
	plan = (await call("plan", source)).data.fingerprint;
	const review = [...source, "--target-id", site.id, "--plan", plan];
	await call("apply", [...review, "--confirm"]);
	selection = [...review, "--import-id", id];
	parallel = weekOptions(provider.url, site.id);
	api.requests.length = 0;
});
afterEach(async () => {
	await Promise.all([provider.close(), api.close()]);
});
it("compares all observed tuples without writing or printing labels", async () => {
	const result = await call("verify", selection);
	expect(result.code).toBe(0);
	expect(result.data).toMatchObject({
		ready: true,
		scope: "site",
		reports: {
			page: { status: "match" },
			page_destination: { status: "match" },
		},
	});
	expect((await call("verify", selection, true)).text).toContain("match");
	expect(api.requests.every((r) => r.method === "GET")).toBe(true);
});
it("accepts explicit zero events and clickers as measured counts", async () => {
	condition = "zero";
	const source = selection.slice(0, selection.indexOf("--target-id"));
	plan = (await call("plan", source)).data.fingerprint;
	const reviewed = [...source, "--target-id", site.id, "--plan", plan];
	expect((await call("apply", [...reviewed, "--confirm"])).code).toBe(0);
	const out = slices.find((r) => r.report === "page_destination");
	if (!out) throw Error();
	out.digest = createHash("sha256")
		.update(
			JSON.stringify([
				[["/a", "shop.test/checkout"], 0, null, null, 0, null, null],
			]),
		)
		.digest("hex");
	expect((await call("verify", [...reviewed, "--import-id", id])).code).toBe(0);
});
it.each([
	"duplicate",
	"missing",
	"extra",
	"changed",
	"disconnect",
	"unsupported",
	"sparse",
	"mapping",
])("stops exact checks on %s", async (problem) => {
	condition = problem;
	const page = slices.find((x) => x.report === "page");
	if (!page) throw Error();
	if (problem === "duplicate") slices.push(page);
	if (problem === "missing") slices = slices.filter((r) => r !== page);
	if (problem === "extra") slices.push({ ...page, day: "2026-10-11" });
	if (problem === "changed") page.digest = "0".repeat(64);
	const result = await call("verify", selection);
	expect(result.code).toBe(1);
	expect(result.data?.ready).toBe(false);
	expect(result.data?.action).toBeTruthy();
	if (problem === "disconnect")
		expect(result.data.reason).toBe("source_unavailable");
	if (problem === "unsupported")
		expect(result.data.reports.device.status).toBe("unsupported");
	if (problem === "sparse") {
		expect(result.data.reports.country.status).toBe("empty");
		expect(result.data.reports.page.status).toBe("unchecked");
	}
});
it("compares both collectors over a closed week with explicit native-only people queries", async () => {
	const result = await call("compare", parallel);
	expect(result.code).toBe(0);
	expect(result.data).toMatchObject({
		ready: true,
		scope: "parallel",
		reports: {
			visitors: { status: "match", baseline: 7, native: 7 },
			pageviews: { status: "match" },
			sources: { status: "match" },
		},
	});
	expect(
		api.requests
			.filter((r) => r.method === "POST")
			.map((r) => JSON.parse(r.body)),
	).toEqual(
		Array(3).fill(
			expect.objectContaining({
				history: "native",
				filters: [{ dimension: "kind", operator: "eq", value: "person" }],
			}),
		),
	);
});
it.each([
	"visitors",
	"pageviews",
	"sources",
	"daily",
	"inconsistent",
	"shifted start",
	"shifted end",
	"never",
	"unclosed",
	"tie",
	"skip",
	"zone",
	"disconnect",
	"history",
])("does not pass the comparison on %s", async (problem) => {
	condition = problem;
	if (problem === "shifted start")
		native.totals.range.from = "2026-10-04T00:00:00.000Z";
	if (problem === "shifted end")
		native.breakdown.range.to = "2026-10-11T00:00:00.000Z";
	if (problem === "never") native.timeseries.freshness.state = "never";
	if (problem === "unclosed")
		native.totals.freshness.as_of = "2026-10-10T21:59:59.999Z";
	if (problem === "visitors") native.totals.metrics.visitors = 9;
	if (problem === "pageviews") {
		native.totals.metrics.pageviews++;
		const point = native.timeseries.points[0];
		if (point) point.metrics.pageviews++;
	}
	if (problem === "sources")
		native.breakdown.rows = [{ value: "private", metrics: { visitors: 7 } }];
	if (problem === "tie") {
		native.breakdown.rows = Array.from({ length: 6 }, (_, i) => ({
			value: `s${i}`,
			metrics: { visitors: 1 },
		}));
	}
	if (problem === "inconsistent") {
		for (const point of native.timeseries.points) point.metrics.visitors = 1;
		native.totals.metrics.visitors = 8;
		parallel[parallel.indexOf("--visitors-tolerance") + 1] = "1";
		parallel[parallel.indexOf("--source-share-bps") + 1] = "1250";
	}
	if (problem === "daily") native.timeseries.points.pop();
	if (problem === "zone") native.totals.range.time_zone = "UTC";
	if (problem === "history")
		Object.assign(native.totals, {
			history: { ...native.totals.history, mode: "combined" },
		});
	const result = await call("compare", parallel);
	expect(result.code).toBe(1);
	expect(result.data.ready).toBe(false);
	if (problem === "tie") expect(result.data.reason).toBe("native_unavailable");
	if (["visitors", "pageviews", "sources"].includes(problem))
		expect(result.data.reports[problem].status).toBe("different");
});
it("accepts an owner-defined bound exactly and refuses a late or incomplete decision before any read", async () => {
	native.totals.metrics.visitors = 8;
	const flags = [...parallel];
	flags[flags.indexOf("--visitors-tolerance") + 1] = "1";
	flags[flags.indexOf("--source-share-bps") + 1] = "1250";
	expect((await call("compare", flags)).code).toBe(0);
	flags[flags.indexOf("--source-share-bps") + 1] = "1249";
	expect((await call("compare", flags)).data.reason).toBe("outside_tolerance");
	flags[flags.indexOf("--decided-on") + 1] = frozen;
	api.requests.length = provider.requests.length = 0;
	expect((await call("compare", flags)).code).toBe(2);
	expect((await call("compare", parallel.slice(0, -2))).code).toBe(2);
	expect(api.requests.length + provider.requests.length).toBe(0);
});
