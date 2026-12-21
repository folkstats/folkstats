import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { localMapping } from "./plausible/mapping.js";
import { run } from "./run.js";
import {
	type FakeApi,
	type Recorded,
	startFakeApi,
} from "./testing/fake-api.js";
import { siteFixture } from "./testing/fixtures.js";
import { plausibleRoutes, stats } from "./testing/plausible.js";
import { fakeApiKey } from "./testing/secrets.js";

const key = randomUUID(),
	manage = fakeApiKey(),
	id = randomUUID(),
	old = randomUUID();
const target = siteFixture();
const source = "shop.test",
	from = "2026-10-10",
	to = "2026-10-11",
	cutoff = "2026-10-12";
const base = "/v1/sites/{id}/history",
	item = `${base}/{import_id}`;
const selection = ["--target-id", target.id, "--import-id", id];
let metrics: FakeApi,
	provider: FakeApi,
	revision: string,
	flags: string[],
	dataChanged: boolean,
	planned: string;
let state: string, refuse: boolean, stored: Map<string, string>;
let wrongTarget: boolean,
	wrongZone: boolean,
	wrongId: boolean,
	archived: boolean;

function query(r: Recorded) {
	const ret = stats(r);
	const q = ret.body.query;
	if (!ret.body.meta.total_rows) throw Error("expected bounded query");
	const names = q.dimensions.join(",");
	if (names === "time:day,event:page") {
		const count = dataChanged ? 499 : 501;
		ret.body.meta.total_rows = count;
		ret.body.results = Array.from(
			{ length: Math.min(count - q.pagination.offset, 100) },
			(_, i) => ({
				dimensions: [
					from,
					`/private-${String(i + q.pagination.offset).padStart(3, "0")}`,
				],
				metrics: [1, 2, 3],
			}),
		);
	}
	if (names.includes("event:props:url")) {
		ret.body.results = [
			{
				dimensions: [
					from,
					"/page",
					privateDirectory
						? "https://dest.test/reset/42?private-parameter#hidden"
						: "https://dest.test/path?private-parameter#hidden",
				],
				metrics: [8, 4],
			},
		];
	}
	if (names === "time:day,visit:country") {
		ret.body.meta.total_rows = 0;
		ret.body.results = [];
	}
	return ret;
}
async function command(
	verb: string,
	args: readonly string[],
	options: {
		human?: boolean;
		mapping?: string;
		interrupt?: "before" | "after";
		noProvider?: boolean;
	} = {},
) {
	const out: string[] = [],
		err: string[] = [];
	let n = 0;
	const code = await run(
		[
			"migrate",
			"plausible",
			verb,
			...args,
			...(options.human ? [] : ["--json"]),
		],
		{
			input: async () => options.mapping ?? "",
			env: {
				METRICS_URL: metrics.url,
				METRICS_API_KEY: manage,
				...(options.noProvider ? {} : { PLAUSIBLE_API_KEY: key }),
			},
			out: (x) => out.push(x),
			err: (x) => err.push(x),
			fetch: async (r) => {
				const url = new URL(r.url);
				if (url.origin !== provider.url && url.origin !== metrics.url)
					throw Error("unexpected origin");
				if (
					url.pathname.endsWith("/chunks") &&
					++n === 4 &&
					options.interrupt
				) {
					if (options.interrupt === "after") await fetch(r);
					throw Error("private-disconnect");
				}
				return fetch(r);
			},
		},
	);
	const printed = out.concat(err).join("\n");
	for (const v of [
		manage,
		key,
		"private-",
		"dest.test",
		"/page",
		source,
		"Signup",
		"Trial",
	])
		expect(printed.includes(v)).toBe(false);
	return {
		code,
		printed,
		data: !options.human && out.length ? JSON.parse(out.join("")) : null,
	};
}
const writes = () => metrics.requests.filter((r) => r.method !== "GET");
const staging = () => [
	...flags,
	"--target-id",
	target.id,
	"--plan",
	planned,
	"--confirm",
];
const activate = () => [...staging(), "--import-id", revision];
let privateDirectory = false;
let manifestHash: string;
let changes: Record<string, unknown>;
const status = (which: string) => ({
	id: which,
	site_id: target.id,
	target: target.slug,
	source,
	zone: target.time_zone,
	from,
	to,
	cutoff,
	api: "v2",
	plan: which === old ? "a".repeat(64) : planned,
	state: which === old ? "inactive" : state,
	active_id: state === "active" ? revision : old,
	generation: which === old ? "3".repeat(64) : "2".repeat(64),
	expected: which === old ? 8 : dataChanged ? 511 : 513,
	stored: which === old ? 8 : dataChanged ? 511 : 513,
	matches: true,
	extra: "private-sentinel",
	manifest_hash: manifestHash,
	...changes,
});
beforeEach(async () => {
	changes = {};
	manifestHash = "e".repeat(64);
	dataChanged = false;
	refuse = false;
	wrongTarget = false;
	wrongZone = false;
	wrongId = false;
	archived = false;
	revision = id;
	stored = new Map();
	state = "ready";
	provider = await startFakeApi({
		...plausibleRoutes,
		"POST /api/v2/query": query,
		"GET /api/v1/sites/goals": {
			status: 200,
			body: {
				goals: ["Outbound Link: Click", "Signup", "Trial"].map(
					(display_name) => ({ display_name }),
				),
				meta: { before: null, after: null, limit: 100 },
			},
		},
	});
	flags = [
		"--base",
		provider.url,
		"--site",
		source,
		"--target",
		target.slug,
		"--from",
		from,
		"--to",
		to,
		"--time-zone",
		target.time_zone,
		"--cutoff",
		cutoff,
		"--imports",
		"exclude",
		"--goal",
		"Signup",
		"--goal",
		"Trial",
	];
	metrics = await startFakeApi({
		"GET /v1/sites/{id}": () => ({
			status: 200,
			body: {
				...target,
				id: wrongId ? old : target.id,
				slug: wrongTarget ? "other" : target.slug,
				time_zone: wrongZone ? "UTC" : target.time_zone,
				archived_at: archived ? from : null,
			},
		}),
		[`POST ${base}`]: (r) => {
			manifestHash = createHash("sha256").update(r.body).digest("hex");
			return refuse
				? {
						status: 403,
						body: {
							error: {
								code: "forbidden",
								message: "private-detail",
								request_id: "private-detail",
							},
						},
					}
				: { status: 200, body: { id: revision } };
		},
		[`GET ${base}`]: () => ({ status: 200, body: status(revision) }),
		[`GET ${item}`]: (r) => ({
			status: 200,
			body: status(r.path.endsWith(old) ? old : revision),
		}),
		[`POST ${item}/chunks`]: (r) => {
			const b = JSON.parse(r.body),
				k = JSON.stringify([b.day, b.report, b.index]);
			const prior = stored.get(k);
			if (prior && prior !== r.body) return { status: 409 };
			stored.set(k, r.body);
			return { status: 200, body: { outcome: prior ? "duplicate" : "stored" } };
		},
		[`POST ${item}/activate`]: () => ({ status: 200, body: { id: revision } }),
		[`POST ${item}/rollback`]: (r) => ({
			status: 200,
			body: { id: JSON.parse(r.body).target },
		}),
		[`DELETE ${item}`]: () => ({ status: 200, body: { id: revision } }),
	});
	planned = (await command("plan", flags)).data.fingerprint;
	provider.requests.length = 0;
});
afterEach(async () => {
	await Promise.all([provider.close(), metrics.close()]);
	for (const r of metrics.requests) {
		expect(r.path.startsWith(`/v1/sites/${target.id}`)).toBe(true);
		expect(r.headers.authorization === `Bearer ${manage}`).toBe(true);
		for (const value of [
			key,
			provider.url,
			"?private-parameter",
			"#hidden",
			"https://dest.test",
		])
			expect(JSON.stringify(r).includes(value)).toBe(false);
	}
	for (const r of provider.requests) {
		expect(r.headers.authorization === `Bearer ${key}`).toBe(true);
		expect(JSON.stringify(r).includes(manage)).toBe(false);
		expect(
			r.method === "GET" || (r.method === "POST" && r.path === "/api/v2/query"),
		).toBe(true);
	}
});
it("stages complete bounded chunks with canonical digests and keeps missing days unknown", async () => {
	const result = await command("apply", staging());
	expect(result.code).toBe(0);
	expect(result.data.id).toBe(id);
	const [manifest, ...chunks] = writes().map((r) => JSON.parse(r.body));
	expect(manifest).toMatchObject({
		plan: planned,
		source,
		target: target.slug,
		zone: target.time_zone,
		api: "v2",
		from,
		to,
		cutoff,
	});
	expect(Object.keys(manifest)).toEqual([
		"source",
		"api",
		"zone",
		"from",
		"to",
		"cutoff",
		"plan",
		"slices",
		"target",
	]);
	expect(Object.keys(manifest.slices[0])).toEqual([
		"report",
		"day",
		"coverage",
		"rows",
		"imports",
		"digests",
	]);
	expect(manifest.slices).toHaveLength(25);
	expect(manifest.slices).toContainEqual({
		report: "page",
		day: to,
		coverage: "missing",
		imports: "unknown",
		rows: 0,
		digests: [],
	});
	expect(manifest.slices).toContainEqual({
		report: "country",
		day: from,
		coverage: "missing",
		imports: "unknown",
		rows: 0,
		digests: [],
	});
	expect(
		chunks.filter((c) => c.report === "page").map((c) => c.rows.length),
	).toEqual([500, 1]);
	expect(chunks.find((c) => c.report === "total")).toMatchObject({
		day: null,
		rows: [{ labels: [], visitors: 3, visits: 3, pageviews: 3 }],
	});
	expect(chunks.find((c) => c.report === "goal").rows).toEqual(
		["Signup", "Trial"].map((goal) => ({
			labels: [goal],
			visitors: 3,
			events: 3,
		})),
	);
	expect(chunks.find((c) => c.report === "page_destination").rows).toEqual([
		{ labels: ["/page", "dest.test/path"], visitors: 4, events: 8 },
	]);
	for (const c of chunks) {
		const s = manifest.slices.find(
			(x: typeof c) => x.day === c.day && x.report === c.report,
		);
		expect(s.digests[c.index]).toBe(
			createHash("sha256").update(JSON.stringify(c.rows)).digest("hex"),
		);
		expect(s.coverage).toBe("complete");
		expect(s.imports).toBe("excluded");
		for (const row of c.rows)
			expect(Object.keys(row)).toEqual(
				"events" in row
					? ["labels", "visitors", "events"]
					: ["labels", "visitors", "visits", "pageviews"],
			);
	}
	expect(writes().some((r) => r.path.endsWith("/activate"))).toBe(false);
});
it.each(["before", "after"] as const)(
	"replays identical batches after losing a response %s commit",
	async (interrupt) => {
		const failed = await command("apply", staging(), { interrupt });
		expect(failed.code).toBe(3);
		expect(failed.printed).toContain(id);
		expect(stored.size).toBe(interrupt === "before" ? 3 : 4);
		const resumed = await command("apply", staging());
		expect(resumed.code).toBe(0);
		expect(resumed.data.duplicates).toBe(interrupt === "before" ? 3 : 4);
		expect(stored.size).toBe(13);
		expect(writes().some((r) => r.path.endsWith("/activate"))).toBe(false);
	},
);
it("requires confirmation and valid identifiers before reading either service", async () => {
	for (const [verb, args] of [
		["apply", staging().slice(0, -1)],
		["activate", activate().filter((x) => x !== "--confirm")],
		["apply", staging().map((x) => (x === planned ? "bad" : x))],
		["apply", staging().map((x) => (x === target.id ? "bad" : x))],
		["status", selection.slice(0, 2)],
		["rollback", selection],
		["rollback", [...selection, "--native", "--restore", old]],
	] as const)
		expect((await command(verb, args)).code).toBe(2);
	expect(provider.requests.length + metrics.requests.length).toBe(0);
});
it.each([
	"wrong slug",
	"wrong zone",
	"wrong id",
	"archive",
	"denied",
	"mapping",
])("refuses a %s before upload", async (mode) => {
	wrongTarget = mode === "wrong slug";
	wrongZone = mode === "wrong zone";
	wrongId = mode === "wrong id";
	archived = mode === "archive";
	refuse = mode === "denied";
	const args = staging().map((x) =>
		mode === "mapping" && x === "Signup" ? "Other" : x,
	);
	const result = await command("apply", args);
	expect(result.code).toBe(1);
	expect(writes()).toHaveLength(refuse ? 1 : 0);
});
it("refuses a changed source, then stages a fresh replacement without vanished rows", async () => {
	dataChanged = true;
	for (const [verb, args] of [
		["apply", staging()],
		["activate", activate()],
	] as const)
		expect((await command(verb, args)).code).toBe(1);
	expect(writes()).toHaveLength(0);
	planned = (await command("plan", flags)).data.fingerprint;
	revision = randomUUID();
	expect((await command("apply", staging())).code).toBe(0);
	expect(
		writes()
			.map((r) => JSON.parse(r.body))
			.filter((b) => b.report === "page")
			.map((b) => b.rows.length),
	).toEqual([499]);
});
it("activates only a verified ready import with confirmation", async () => {
	expect((await command("apply", staging())).code).toBe(0);
	metrics.requests.length = 0;
	for (const bad of ["staging", "stale", "inactive"]) {
		state = bad;
		expect((await command("activate", activate())).code).toBe(1);
	}
	expect(writes()).toHaveLength(0);
	state = "ready";
	expect((await command("activate", activate())).code).toBe(0);
	expect(writes().map((r) => JSON.parse(r.body))).toEqual([
		{
			target: target.slug,
			plan: planned,
			manifest_hash: manifestHash,
			confirm: true,
		},
	]);
});
it("shows status without provider access and withholds labels", async () => {
	expect(
		(await command("status", selection, { noProvider: true })).data,
	).toMatchObject({
		id,
		active_id: old,
		expected: 513,
		stored: 513,
		state: "ready",
		cutoff,
	});
	expect(
		(await command("status", selection, { human: true, noProvider: true }))
			.printed,
	).toContain(id);
	expect(provider.requests).toHaveLength(0);
});
it.each(["rollback", "remove"])(
	"previews %s impact before the separate confirmed action",
	async (verb) => {
		state = verb === "rollback" ? "active" : "inactive";
		const args =
			verb === "rollback" ? [...selection, "--restore", old] : selection;
		const result = await command(verb, args, { noProvider: true });
		expect(result.code).toBe(0);
		expect(result.data).toMatchObject({
			id,
			confirmed: false,
			action: verb,
			stored: 513,
		});
		expect(writes()).toHaveLength(0);
		expect(result.data.preview).toMatch(/^[a-f0-9]{64}$/);
		expect((await command(verb, [...args, "--confirm"])).code).toBe(2);
		state = verb === "rollback" ? "active" : "staging";
		const stale = verb === "rollback" ? [...selection, "--native"] : args;
		expect(
			(
				await command(verb, [
					...stale,
					"--preview",
					result.data.preview,
					"--confirm",
				])
			).code,
		).toBe(1);
		state = verb === "rollback" ? "active" : "inactive";
		expect(writes()).toHaveLength(0);
		expect(
			(
				await command(
					verb,
					[...args, "--preview", result.data.preview, "--confirm"],
					{ noProvider: true },
				)
			).code,
		).toBe(0);
		expect(writes().map((r) => JSON.parse(r.body))).toEqual([
			{
				confirm: true,
				generation: "2".repeat(64),
				...(verb === "rollback" ? { target: old } : {}),
			},
		]);
		expect(provider.requests).toHaveLength(0);
	},
);
it("keeps the active revision until confirmed rollback to native", async () => {
	state = "active";
	const { data } = await command("rollback", [...selection, "--native"]);
	expect(
		(
			await command("remove", [
				...selection,
				"--preview",
				data.preview,
				"--confirm",
			])
		).code,
	).toBe(1);
	expect(writes()).toHaveLength(0);
	expect(
		(
			await command(
				"rollback",
				[...selection, "--native", "--preview", data.preview, "--confirm"],
				{
					human: true,
				},
			)
		).code,
	).toBe(0);
	expect(JSON.parse(writes()[0]?.body ?? "{}")).toEqual({
		target: null,
		generation: "2".repeat(64),
		confirm: true,
	});
});

it("refuses a Folkstats origin as a provider before sending either credential", async () => {
	const result = await command(
		"apply",
		staging().map((x) => (x === provider.url ? metrics.url : x)),
	);
	expect(result.code).toBe(2);
	expect(result.printed).toContain("separate Plausible and Folkstats origins");
	expect(provider.requests.length + metrics.requests.length).toBe(0);
});
it("refuses a provider with no usable rows", async () => {
	await provider.close();
	provider = await startFakeApi({
		...plausibleRoutes,
		"POST /api/v2/query": { status: 404 },
		"GET /api/v1/stats/timeseries": { status: 200, body: { results: [] } },
	});
	flags[1] = provider.url;
	planned = (await command("plan", flags)).data.fingerprint;
	expect((await command("apply", staging())).code).toBe(1);
	expect(writes()).toHaveLength(0);
});
it("rejects a ready revision with a different plan, site, dates, source or progress", async () => {
	expect((await command("apply", staging())).code).toBe(0);
	metrics.requests.length = 0;
	for (const patch of [
		{ site_id: old },
		{ plan: "f".repeat(64) },
		{ cutoff: to },
		{ from: to },
		{ to: from },
		{ zone: "UTC" },
		{ matches: false },
		{ source: "other.test" },
		{ target: "other" },
		{ stored: 5 },
		{ expected: 514 },
		{ api: "v1" },
	]) {
		changes = patch;
		expect((await command("activate", activate())).code).toBe(1);
	}
	expect(writes()).toHaveLength(0);
});
it("binds a removal preview to the observed generation even when the import still looks ready", async () => {
	const preview = (await command("remove", selection)).data.preview;
	changes = { generation: "4".repeat(64) };
	expect(
		(await command("remove", [...selection, "--preview", preview, "--confirm"]))
			.code,
	).toBe(1);
	expect(writes()).toHaveLength(0);
});
it("refuses a substituted manifest with identical counts and the approved plan", async () => {
	expect((await command("apply", staging())).code).toBe(0);
	metrics.requests.length = 0;
	changes = { manifest_hash: "0".repeat(64) };
	expect((await command("activate", activate())).code).toBe(1);
	expect(writes()).toHaveLength(0);
});
it("rejects repeated origins, ids and unknown options before either service", async () => {
	for (const [verb, args] of [
		["apply", [...staging(), "--base", provider.url]],
		["activate", [...activate(), "--target-id", target.id]],
		["status", [...selection, "--import-id", old]],
		["remove", [...selection, "--private-argument"]],
	] as const)
		expect((await command(verb, args)).code).toBe(2);
	expect(provider.requests.length + metrics.requests.length).toBe(0);
});
it.each(["inactive", "stale"])(
	"recovers an %s import id before sending any more batches",
	async (current) => {
		state = current;
		const result = await command("apply", staging());
		expect(result.code).toBe(1);
		expect(result.data).toMatchObject({ status: "check_import", id });
		expect(writes()).toHaveLength(1);
	},
);
it("marks mixed goal days missing and reports the omission before staging", async () => {
	flags.push("--goal", "Absent");
	const plan = await command("plan", flags);
	planned = plan.data.fingerprint;
	expect(plan.data.mixed_goal_days).toBe(1);
	changes = { stored: 511, expected: 511 };
	const result = await command("apply", staging());
	expect(result.code).toBe(0);
	expect(result.data.mixed_goal_days).toBe(1);
	const [manifest, ...chunks] = writes().map((r) => JSON.parse(r.body));
	expect(manifest.slices).toContainEqual({
		report: "goal",
		day: from,
		coverage: "missing",
		rows: 0,
		imports: "unknown",
		digests: [],
	});
	expect(chunks.some((c) => c.report === "goal")).toBe(false);
});

it("recovers a lost begin id by exact plan after the source has changed", async () => {
	dataChanged = true;
	const args = ["--target-id", target.id, "--plan", planned];
	const result = await command("status", args, { noProvider: true });
	expect(result.code).toBe(0);
	expect(result.data.id).toBe(revision);
	expect(metrics.requests[0]?.query.get("plan")).toBe(planned);
	expect(
		(await command("status", [...selection, "--plan", planned])).code,
	).toBe(2);
	expect(
		(
			await command(
				"status",
				args.map((x) => (x === planned ? "bad" : x)),
			)
		).code,
	).toBe(2);
	expect(metrics.requests).toHaveLength(1);
	changes = { plan: "0".repeat(64) };
	expect((await command("status", args)).code).toBe(1);
	expect(provider.requests).toHaveLength(0);
	expect(writes()).toHaveLength(0);
});

it("rejects a malformed preview generation before exposing an action", async () => {
	changes = { generation: "2:513" };
	expect((await command("remove", selection)).code).toBe(1);
	expect(writes()).toHaveLength(0);
});

// Resource owners and the unredacted destination belong only to local input.
const claim = {
	owner: "owner-private-synthetic",
	page_id: "p_01",
	path: "/page",
	state: "direct",
	from,
	until: to,
	links: [
		{
			link_id: "l_01",
			destination: "https://dest.test/path?secret-synthetic#hidden",
			state: "live",
			from,
			until: to,
		},
	],
};
const mapping = (pages: unknown[], overrides: object = {}) =>
	JSON.stringify({
		version: 1,
		source,
		site_id: target.id,
		target: target.slug,
		zone: target.time_zone,
		pages,
		...overrides,
	});
const mapped = (pages: unknown[], overrides: object = {}) =>
	command("plan", [...flags, "--mapping"], {
		mapping: mapping(pages, overrides),
	});

it("binds a local owner map to plan and upload without exposing private claims or multiplying aliases", async () => {
	const pages = [
		claim,
		{ ...claim, path: "/private-000" },
		{ ...claim, path: "/private-001" },
		{
			...claim,
			path: "/private-002",
			owner: "owner-private-two",
			page_id: "p_02",
		},
		{
			...claim,
			from: to,
			until: cutoff,
			owner: "owner-private-two",
			page_id: "p_02",
		},
	];
	const preview = await mapped(pages);
	expect(preview.code).toBe(0);
	expect(preview.printed).not.toContain("p_01");
	expect(preview.printed).not.toContain("secret-synthetic");
	expect(preview.data.mapping).toMatchObject({
		pages: { mapped: 4 },
		links: { mapped: 1 },
	});
	expect(preview.data.fingerprint).not.toBe(planned);
	planned = preview.data.fingerprint;
	const args = [...staging(), "--mapping"];
	const changed = pages.map((p) => ({ ...p, owner: "owner-private-changed" }));
	expect(
		(await command("apply", args, { mapping: mapping(changed) })).code,
	).not.toBe(0);
	expect(
		(
			await command("apply", args, {
				mapping: mapping(pages, { site_id: old }),
			})
		).code,
	).not.toBe(0);
	expect(writes()).toHaveLength(0);
	expect((await command("apply", args, { mapping: mapping(pages) })).code).toBe(
		0,
	);
	const parts = writes()
		.filter((r) => r.path.endsWith("/chunks"))
		.map((r) => JSON.parse(r.body));
	const rows = parts.flatMap((c) => c.rows).filter((row) => row.page_id);
	expect(rows).toHaveLength(4);
	expect(rows.filter((r) => r.page_id === "p_02")).toHaveLength(1);
	expect(rows.find((r) => r.link_id)).toMatchObject({
		page_id: "p_01",
		link_id: "l_01",
		events: 8,
		labels: ["/page", "dest.test/path"],
	});
	expect(
		(
			await command("activate", [...activate(), "--mapping"], {
				mapping: mapping(pages),
			})
		).code,
	).toBe(0);
	for (const text of [
		JSON.stringify(metrics.requests),
		JSON.stringify(provider.requests),
		preview.printed,
	])
		for (const secret of ["owner-private", "secret-synthetic", "hidden"])
			expect(text).not.toContain(secret);
	expect(JSON.stringify(provider.requests)).not.toContain("l_01");
});

it("quarantines overlaps, renames with split ownership, redirects, absent dates, reused IDs and unknown paths", async () => {
	const next = { ...claim, page_id: "p_02", owner: "owner-private-two" };
	for (const [pages, reason] of [
		[[claim, next], "ambiguous"],
		[
			[
				{ ...claim, until: `${from}T12:00:00` },
				{ ...next, from: `${from}T12:00:00` },
			],
			"ambiguous",
		],
		[[{ ...claim, from: `${from}T12:00:00` }], "partial_day"],
		[[{ ...claim, from: undefined }], "missing_dates"],
		[[{ ...claim, state: "redirect" }], "redirect"],
		[
			[
				claim,
				{
					...claim,
					path: "/else",
					owner: "owner-private-two",
					from: to,
					until: cutoff,
				},
			],
			"owner_conflict",
		],
		[[{ ...claim, from: to, until: cutoff }], "outside_interval"],
		[[{ ...claim, path: "/different" }], "unknown_path"],
	] as const) {
		const result = await mapped([...pages]);
		expect(result.code, reason).toBe(0);
		expect(result.data.mapping.pages[reason] ?? 0, reason).toBeGreaterThan(0);
		expect(result.data.mapping.pages.mapped).toBe(0);
		expect(result.data.mapping.links.mapped).toBe(0);
	}
});

it("never guesses between shared, changed or deleted links or a destination on another resource", async () => {
	const old = claim.links[0];
	if (!old) throw new Error("Missing link fixture.");
	for (const [links, reason] of [
		[
			[
				old,
				{
					...old,
					link_id: "l_02",
					destination: "https://dest.test/path?different",
				},
			],
			"ambiguous",
		],
		[[{ ...old, state: "deleted" }], "deleted"],
		[[{ ...old, state: "redirect" }], "redirect"],
		[[{ ...old, until: undefined }], "missing_dates"],
		[[{ ...old, destination: "https://dest.test/new" }], "unknown_destination"],
		[[{ ...old, from: to, until: cutoff }], "outside_interval"],
		[[old, { ...old, destination: "https://dest.test/new" }], "ambiguous"],
		[[{ ...old, from: `${from}T00:01:00` }], "partial_day"],
	] as const) {
		const pages = [
			{ ...claim, links },
			{ ...claim, page_id: "p_02", path: "/other", owner: "owner-private-two" },
		];
		const result = await mapped(pages);
		expect(result.code, reason).toBe(0);
		expect(result.data.mapping.links[reason], reason).toBe(1);
		expect(result.data.mapping.links.mapped).toBe(0);
		planned = result.data.fingerprint;
		stored.clear();
		expect(
			(
				await command("apply", [...staging(), "--mapping"], {
					mapping: mapping(pages),
				})
			).code,
		).toBe(0);
		const p = [...stored.values()]
			.map((v) => JSON.parse(v))
			.find((c) => c.report === "page_destination");
		expect(p.rows).toHaveLength(1);
		expect(p.rows[0].page_id).toBe("p_01");
		expect(p.rows[0].link_id).toBeUndefined();
	}
});

it("rejects malformed, oversize or wrong-site maps before provider reads and prints fixed help", async () => {
	for (const bad of [
		"owner-private-synthetic",
		" ".repeat(2097153),
		mapping([claim], { source: "different.test" }),
		mapping([claim], { target: "wrong" }),
		mapping([claim], { zone: "UTC" }),
		mapping([{ ...claim, page_id: "user_42" }]),
		mapping([{ ...claim, path: "/users/1" }]),
		mapping([{ ...claim, from: "2026-02-31" }]),
		mapping([{ ...claim, until: from }]),
		mapping([{ ...claim, unknown: 1 }]),
		mapping([{ ...claim, owner: "" }]),
		mapping([
			{
				...claim,
				links: [
					{ ...claim.links[0], destination: "https://x:y@dest.test/path" },
				],
			},
		]),
	]) {
		const result = await command("plan", [...flags, "--mapping"], {
			mapping: bad,
		});
		expect(result.code).toBe(2);
		expect(result.printed).toContain("mapping");
	}
	expect(provider.requests).toHaveLength(0);
	expect(metrics.requests).toHaveLength(0);
});

it("quarantines contradictory buttons across simultaneous aliases of one resource", async () => {
	const other = {
		...claim,
		path: "/private-000",
		links: [{ ...claim.links[0], link_id: "l_02" }],
	};
	const result = await mapped([claim, other]);
	expect(result.code).toBe(0);
	expect(result.data.mapping.links).toMatchObject({ mapped: 0, ambiguous: 1 });
});
it("refuses duplicate mapping fields including escaped names rather than choosing an owner", async () => {
	const ambiguous = mapping([claim]).replace(
		'"owner":',
		'"owne\\u0072":"owner-private-two","owner":',
	);
	const result = await command("plan", [...flags, "--mapping"], {
		mapping: ambiguous,
	});
	expect(result.code).toBe(2);
	expect(result.printed).not.toContain("owner-private");
	expect(provider.requests).toHaveLength(0);
});

it("stops a valid plan for a different destination UUID before contacting either service", async () => {
	const text = mapping([claim], { site_id: old });
	planned = (await command("plan", [...flags, "--mapping"], { mapping: text }))
		.data.fingerprint;
	provider.requests.length = 0;
	const refused = await command("apply", [...staging(), "--mapping"], {
		mapping: text,
	});
	expect(refused.code).toBe(2);
	expect(provider.requests).toHaveLength(0);
	expect(metrics.requests).toHaveLength(0);
});

it("stops a mapped import on a provider destination with a private directory", async () => {
	privateDirectory = true;
	try {
		const result = await mapped([claim]);
		expect(result.code).toBe(1);
		expect(result.data).toMatchObject({ status: "unsafe", fingerprint: null });
		expect(result.printed).not.toContain("/reset/");
		expect(writes()).toHaveLength(0);
	} finally {
		privateDirectory = false;
	}
});

it("rejects malformed button paths before URL normalization can join them", async () => {
	for (const bad of [
		"pa\nth",
		"path ",
		"path\t",
		"skip/../path",
		"./path",
		"skip/%2e%2e/path",
		"skip\\..\\path",
	]) {
		const result = await mapped([
			{
				...claim,
				links: [{ ...claim.links[0], destination: `https://dest.test/${bad}` }],
			},
		]);
		expect.soft(result.code).toBe(2);
	}
	expect(provider.requests).toHaveLength(0);
});

it("checks decoded public codes against the provider credential", () => {
	const marker = `p_Z${randomUUID().slice(0, 6)}`;
	const raw = mapping([{ ...claim, page_id: marker }]).replace(
		marker,
		marker.replace("p", "\\u0070"),
	);
	expect(raw.includes(marker)).toBe(false);
	let refused = false;
	try {
		localMapping(
			raw,
			{
				site: source,
				target: target.slug,
				zone: target.time_zone,
				key: marker,
			},
			target.id,
		);
	} catch (e) {
		refused = e instanceof Error && !e.message.includes(marker);
	}
	expect(refused).toBe(true);
});
