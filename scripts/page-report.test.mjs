import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { startApp } from "../examples/page-report/app.mjs";
import { createReports, profiles } from "../examples/page-report/report.mjs";
import {
	placements,
	profiles as tracked,
} from "../packages/web/example/app/(resources)/profiles.ts";
import { fixture, hostile } from "./page-report-fixture.mjs";

it("matches the page and placement ids in the outbound tracking example across a rename", () => {
	const pages = profiles();
	expect(tracked.get("fern")).toBe(tracked.get("fern-renamed"));
	for (const [id, page] of pages) {
		expect(tracked.get(page.path.split("/").at(-1))).toBe(id);
		expect([...page.links.keys()]).toEqual(Object.values(placements.get(id)));
	}
});

const params = (query = "") => new URLSearchParams(query);
const fern = (read, query) => read("fern", "p_01", params(query));
it("explains the people filter and the site-wide opening source to each customer", async () => {
	const { options } = fixture();
	const app = await startApp(options);
	try {
		const auth = Buffer.from(`fern:${options.passwords.get("fern")}`).toString(
			"base64",
		);
		const res = await fetch(`${app.origin}/reports/p_01`, {
			headers: { authorization: `Basic ${auth}` },
		});
		const html = await res.text();
		expect(html.includes("People only")).toBe(true);
		expect(html.includes("where the session began on this site")).toBe(true);
		expect(html.includes("another page")).toBe(true);
	} finally {
		await app.close();
	}
});
it("requires a real owner for every direct request and exposes no proxy", async () => {
	const { calls, options } = fixture();
	const app = await startApp(options);
	try {
		const get = (path, user = "fern", password = options.passwords.get(user)) =>
			fetch(app.origin + path, {
				headers: {
					authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
					accept: "application/json",
				},
			});
		expect((await fetch(`${app.origin}/reports/p_01`)).status).toBe(401);
		expect((await get("/reports/p_01", "fern", randomUUID())).status).toBe(401);
		expect((await get("/reports/p_01", "moss")).status).toBe(404);
		expect((await get("/reports/nope")).status).toBe(404);
		expect((await get("/v1/sites")).status).toBe(404);
		for (const suffix of [
			"?owner=fern",
			"?page_id=p_02",
			"?range=7d&range=30d",
			"?range=90d",
			"?from=2025-02-29&to=2025-03-01",
			"?to=2025-10-10",
			"?from=2024-01-01&to=2025-01-01",
			"?from=2026-01-01&to=2025-01-01",
			"?sources=201",
			"?filters=source",
			"?revenue=true",
		])
			expect((await get(`/reports/p_01${suffix}`)).status, suffix).toBe(400);
		expect(calls).toHaveLength(0);
		const response = await get("/reports/p_01");
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		const text = await response.text();
		expect(
			text.includes(options.key) ||
				text.includes(options.siteId) ||
				text.includes("private-"),
		).toBe(false);
		expect(JSON.parse(text)).toMatchObject({
			status: "ok",
			views: 93,
			visitors: 68,
			clicks: { clicks: 25, clickers: 12 },
		});
	} finally {
		await app.close();
	}
});
it("restricts every question before ranking, uses a fixed link allowlist and retrieves no individual activity", async () => {
	const { options, calls } = fixture();
	const read = createReports(options);
	const report = await fern(read);
	expect(report.status).toBe("ok");
	expect(report.daily.length).toBe(7);
	expect(report.sources.rows[2].label).toBe(hostile);
	expect(report.links.rows).toEqual([
		{ label: "Main profile", clicks: 17, clickers: 10 },
		{ label: "Booking", clicks: 8, clickers: 6 },
	]);
	expect(calls.length).toBe(7);
	for (const call of calls) {
		expect(call.authenticated).toBe(true);
		expect(call.redirect).toBe("error");
		expect(call.method).toBe("POST");
		expect(
			["totals", "timeseries", "breakdown"].map(
				(path) => `/v1/sites/${options.siteId}/query/${path}`,
			),
		).toContain(call.path);
		expect(call.body.filters[0]).toEqual({
			dimension: "event_property",
			property_key: "page_id",
			operator: "eq",
			value: "p_01",
		});
		expect(
			call.body.metrics.every((metric) =>
				["pageviews", "events", "visitors"].includes(metric),
			),
		).toBe(true);
		expect(call.body.conversions).toBeUndefined();
		if (call.body.metrics.includes("events")) {
			expect(call.body.filters.slice(1)).toEqual([
				{ dimension: "event_name", operator: "eq", value: "outbound_click" },
				{
					dimension: "event_property",
					property_key: "link_id",
					operator: "in",
					values: ["l_01", "l_02"],
				},
			]);
		}
	}
	expect(report.sources.more).toBe(true);
	expect((await fern(read, "sources=2")).sources.rows[0].label).toBe("Reader");
	expect(calls.find((c) => c.body.offset === 5).body).toMatchObject({
		dimension: "source",
		limit: 5,
		sort_by: "visitors",
		direction: "desc",
	});
});
it("checks ownership before hits, invalidates a transfer even mid-flight and bounds freshness", async () => {
	const { options, calls } = fixture();
	let clock = 0;
	const read = createReports({ ...options, cacheMs: 15000, now: () => clock });
	const page = options.pages.get("p_01");
	await fern(read);
	await fern(read);
	expect(calls.length).toBe(7);
	expect((await fern(read, "range=30d")).daily).toHaveLength(30);
	await fern(read, "sources=2");
	expect(calls.length).toBe(21);
	clock += 15000;
	await fern(read);
	expect(calls.length).toBe(28);
	page.owner = "moss";
	expect((await fern(read)).status).toBe("missing");
	expect(calls.length).toBe(28);
	expect((await read("moss", "p_01", params())).status).toBe("ok");
	expect(calls.length).toBe(35);
	page.links.set("l_01", "New label");
	expect((await read("moss", "p_01", params())).links.rows[0].label).toBe(
		"New label",
	);
	page.owner = "fern";
	const pending = fern(read, "range=30d");
	page.owner = "moss";
	expect((await pending).status).toBe("missing");
});
it("keeps the query bound across concurrent owners, including a 366-day report", async () => {
	const { options } = fixture();
	let peak = 0,
		active = 0;
	const read = createReports({
		...options,
		parallel: 2,
		send: async (...args) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setImmediate(resolve));
			active--;
			return options.send(...args);
		},
	});
	const [a, b] = await Promise.all([
		fern(read, "from=2024-01-01&to=2024-12-31"),
		read("moss", "p_02", params()),
	]);
	expect(peak).toBe(2);
	expect(a.daily).toHaveLength(366);
	expect(a.sources.rows[0].label).toBe("Search");
	expect(b.sources.rows[0].label).toBe("Moss private");
});
it.each([
	[400, "unsupported"],
	[503, "busy"],
	[504, "timeout"],
	[500, "unavailable"],
])(
	"shows a dimension refusal or failure (%i) apart from a valid zero and never caches it",
	async (code, status) => {
		const { options, calls } = fixture();
		let broken = true;
		const read = createReports({
			...options,
			cacheMs: 1000,
			send: async (url, init) => {
				const body = JSON.parse(init.body);
				if (broken && body.dimension === "device")
					return Response.json(
						{
							error: {
								code: "validation_failed",
								fields: ["dimension"],
								message: options.key,
							},
						},
						{ status: code },
					);
				if (url.endsWith("totals") && body.metrics.includes("events")) {
					const data = await (await options.send(url, init)).json();
					return Response.json({
						...data,
						metrics: { events: 0, visitors: 0 },
					});
				}
				return options.send(url, init);
			},
		});
		const report = await fern(read);
		expect(report).toMatchObject({
			status: "partial",
			devices: { status },
			clicks: { status: "ok", clicks: 0, clickers: 0 },
		});
		expect(JSON.stringify(report).includes(options.key)).toBe(false);
		broken = false;
		expect((await fern(read)).status).toBe("ok");
		expect(calls.length).toBeGreaterThan(7);
	},
);
it("drops malformed or unexpected answers without leaking raw upstream rows", async () => {
	for (const bad of [
		{ rows: [{ value: "l_03", metrics: { events: 1, visitors: 1 } }] },
		{ site_id: "wrong" },
		{ rows: [{ value: "l_01", metrics: { events: -1 } }] },
		{ has_more: true },
	]) {
		const { options } = fixture();
		const read = createReports({
			...options,
			send: async (url, init) => {
				const normal = await options.send(url, init);
				return JSON.parse(init.body).property_key === "link_id"
					? Response.json({ ...(await normal.json()), ...bad })
					: normal;
			},
		});
		expect((await fern(read)).links).toEqual({ status: "unavailable" });
	}
});

it("does not reuse a preset after local midnight or evict the owner check under cache pressure", async () => {
	const { options, calls } = fixture();
	let clock = Date.parse("2026-10-25T22:59:59Z");
	const read = createReports({ ...options, cacheMs: 15000, now: () => clock });
	await fern(read);
	clock += 1500;
	await fern(read);
	expect(calls).toHaveLength(14);
	for (let i = 2; i <= 129; i++) await fern(read, `sources=${i}`);
	await fern(read);
	expect(calls.length).toBe(131 * 7);
});
it("refuses shared passwords, unsafe origins and unbounded cache or concurrency", async () => {
	const { options } = fixture();
	const shared = randomUUID();
	await expect(
		startApp({
			...options,
			passwords: new Map([
				["fern", shared],
				["moss", shared],
			]),
		}).then(async (app) => await app.close()),
	).rejects.toThrow();
	for (const change of [
		{ origin: "http://unknown.example" },
		{ origin: "https://user@metrics.test" },
		{ cacheMs: 15001 },
		{ parallel: 0 },
		{ parallel: 33 },
	]) {
		expect(() => createReports({ ...options, ...change })).toThrow();
	}
});
it("a malformed daily series or reflected credential never turns into browser data", async () => {
	const { options } = fixture();
	const read = createReports({
		...options,
		send: async (url, init) => {
			const response = await options.send(url, init);
			const data = await response.json();
			if (data.points) data.points.pop();
			if (data.dimension === "source") data.rows[0].value = options.key;
			return Response.json(data);
		},
	});
	const report = await fern(read);
	expect(report.daily).toBeNull();
	expect(report.status).toBe("partial");
	expect(JSON.stringify(report).includes(options.key)).toBe(false);
});
it("bounds the queue and reports saturation without waiting for any slot", async () => {
	const { options } = fixture();
	const gate = Promise.withResolvers();
	const read = createReports({
		...options,
		parallel: 1,
		send: async () => {
			await gate.promise;
			return new Response(null, { status: 504 });
		},
	});
	const tasks = Array.from({ length: 66 }, () => fern(read));
	const last = await Promise.race([
		tasks.at(-1),
		new Promise((resolve) => setImmediate(() => resolve(null))),
	]);
	gate.resolve();
	await Promise.all(tasks);
	expect(last).toEqual({ status: "busy" });
});
