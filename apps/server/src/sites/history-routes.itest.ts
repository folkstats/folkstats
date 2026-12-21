import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { run } from "@folkstats/cli";
import { normalizeTrackingPlan } from "@folkstats/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startFakeApi } from "../../../../packages/cli/src/testing/fake-api.js";
import { plausibleRoutes } from "../../../../packages/cli/src/testing/plausible.js";
import {
	week,
	weekOptions,
	weekQuery,
} from "../../../../packages/cli/src/testing/verification.js";
import { createApp, MAX_V1_BODY_BYTES } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgHistoryStore } from "../store/pg-history-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import {
	captureLogger,
	fakeKeyStore,
	get,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { dumpDatabase } from "../testing/dump-database.js";
import { eventsOf, SESSIONS } from "../testing/query-fixture.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const keys = fakeKeyStore();
const logs = captureLogger();
const day = "2026-03-29";
const key = { report: "page", day };
const row = (page: string) => ({
	labels: [page],
	visitors: 1,
	visits: 2,
	pageviews: 3,
});
const chunk = (rows = [row("/old")], index = 0) => ({ ...key, index, rows });
const digest = (rows: unknown) =>
	createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const plan = () => randomBytes(32).toString("hex");
let history: PgHistoryStore;
let server: Awaited<ReturnType<typeof serveApp>>;
let sites: PgSiteStore;

beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	history = new PgHistoryStore(pool);
	const app = createApp(
		testOptions({
			keys,
			sites,
			history,
			store: new PgEventStore(pool),
			logger: logs.logger,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	server = await serveApp(app);
});
afterAll(async () => {
	await server?.close();
});

async function fixture(mode?: "privacy" | "extended") {
	const target = `import-${randomUUID().slice(0, 8)}`;
	const site = await sites.create({
		name: target,
		slug: target,
		hostnames: [`${target}.test`],
		timeZone: "Europe/Oslo",
		baseCurrency: "USD",
		settings: mode ? { analytics_mode: mode } : {},
	});
	const auth = await testKey(keys, { scopes: ["manage"], siteId: site.id });
	async function request(
		method: string,
		path: string,
		body?: unknown,
		headers = auth.headers,
	) {
		const text = body === undefined ? "" : JSON.stringify(body);
		const res = await get(server.port, `/v1/sites/${site.id}/history${path}`, {
			method,
			headers: {
				...headers,
				"content-length": String(Buffer.byteLength(text)),
				...(text ? { "content-type": "application/json" } : {}),
			},
			body: text,
		});
		return { status: res.status, body: JSON.parse(res.body.toString()) };
	}
	function manifest(rows = [row("/old")]) {
		const digests = [];
		for (let i = 0; i < rows.length; i += 500)
			digests.push(digest(rows.slice(i, i + 500)));
		return {
			source: "source.test",
			api: "v2",
			zone: site.timeZone,
			from: day,
			to: day,
			cutoff: "2026-03-30",
			plan: plan(),
			slices: [
				{
					...key,
					coverage: rows.length ? "complete" : "empty",
					rows: rows.length,
					imports: "excluded",
					digests,
				},
			],
			target,
		};
	}
	const post = (path: string, body: unknown) => request("POST", path, body);
	const status = async (id: string) => (await request("GET", `/${id}`)).body;
	const approvals = new Map<string, string>();
	const begin = async (input: unknown) => {
		const result = await post("", input);
		expect(result.status).toBe(200);
		expect(result.body.id).toBeTypeOf("string");
		approvals.set(result.body.id, digest(input));
		return result.body.id as string;
	};
	const stage = (id: string, data = chunk()) => post(`/${id}/chunks`, data);
	const activate = (id: string, fingerprint: string) =>
		post(`/${id}/activate`, {
			target,
			plan: fingerprint,
			manifest_hash: approvals.get(id),
			confirm: true,
		});
	const rollback = (id: string, restore: string | null, generation: string) =>
		post(`/${id}/rollback`, { target: restore, generation, confirm: true });
	const remove = (id: string, generation: string) =>
		request("DELETE", `/${id}`, { generation, confirm: true });
	return {
		site,
		target,
		auth,
		request,
		post,
		manifest,
		begin,
		status,
		stage,
		activate,
		rollback,
		remove,
	};
}

it("resumes a lost begin, interrupted chunks and lost commits without duplicate rows", async () => {
	const x = await fixture();
	const rows = Array.from({ length: 501 }, (_, i) => row(`/r${i}`));
	const manifest = x.manifest(rows);
	const ids = await Promise.all([x.begin(manifest), x.begin(manifest)]);
	const id = ids[0] as string;
	expect(ids[1]).toBe(id);
	const first = chunk(rows.slice(0, 500));
	expect(await x.stage(id, first)).toEqual({
		status: 200,
		body: { outcome: "stored" },
	});
	const preview = await x.status(id);
	expect(preview).toMatchObject({
		site_id: x.site.id,
		id,
		target: x.target,
		matches: true,
		expected: 501,
		stored: 500,
		state: "staging",
		active_id: null,
		plan: manifest.plan,
	});
	expect((await x.activate(id, manifest.plan)).status).toBe(409);
	expect(await history.active(x.site.id)).toBeNull();
	expect(await x.begin(manifest)).toBe(id);
	expect(await x.stage(id, first)).toEqual({
		status: 200,
		body: { outcome: "duplicate" },
	});
	expect((await x.stage(id, chunk([row("/different")], 1))).status).toBe(409);
	expect((await x.stage(id, chunk(rows.slice(500), 1))).status).toBe(200);
	expect((await x.remove(id, preview.generation)).status).toBe(409);
	expect(await x.status(id)).toMatchObject({
		state: "ready",
		expected: 501,
		stored: 501,
	});
	expect((await x.activate(id, plan())).status).toBe(409);
	expect((await x.activate(id, manifest.plan)).status).toBe(200);
	const published = await x.status(id);
	expect(published).toMatchObject({ state: "active", active_id: id });
	expect(await x.begin(manifest)).toBe(id);
	expect((await x.stage(id, first)).body.outcome).toBe("duplicate");
	expect((await x.activate(id, manifest.plan)).status).toBe(200);
	expect(await x.status(id)).toEqual(published);
	expect((await history.read(x.site.id, id, key, 1)).rows).toEqual(
		rows.slice(500),
	);
});

it("atomically replaces a closed day, restores it, and removes only one inactive import", async () => {
	const x = await fixture(),
		other = await fixture();
	const old = x.manifest();
	const id = await x.begin(old),
		otherId = await other.begin({ ...old, target: other.target });
	await x.stage(id);
	await other.stage(otherId);
	await x.activate(id, old.plan);
	await other.activate(otherId, old.plan);
	const seen = await x.status(id);
	const next = x.manifest([row("/new")]);
	expect((await x.post("", { ...next, plan: old.plan })).status).toBe(409);
	const replacement = await x.begin(next);
	expect((await x.stage(replacement)).status).toBe(409);
	expect((await history.active(x.site.id))?.id).toBe(id);
	expect((await x.stage(replacement, chunk([row("/new")]))).status).toBe(200);
	expect((await x.activate(replacement, next.plan)).status).toBe(200);
	expect((await history.read(x.site.id, replacement, key)).rows).toEqual([
		row("/new"),
	]);
	const current = await x.status(replacement);
	expect((await x.remove(replacement, current.generation)).status).toBe(409);
	expect(
		(await x.rollback(replacement, otherId, current.generation)).status,
	).toBe(404);
	expect(
		(
			await x.post(`/${replacement}/rollback`, {
				target: id,
				generation: current.generation,
			})
		).status,
	).toBe(400);
	expect((await x.rollback(replacement, id, current.generation)).status).toBe(
		200,
	);
	expect((await x.rollback(id, null, seen.generation)).status).toBe(409);
	expect((await history.read(x.site.id, id, key)).rows).toEqual(chunk().rows);
	const inactive = await x.status(replacement);
	expect(inactive.state).toBe("inactive");
	expect(
		(
			await x.request("DELETE", `/${replacement}`, {
				generation: inactive.generation,
			})
		).status,
	).toBe(400);
	expect((await x.remove(replacement, inactive.generation)).status).toBe(200);
	expect((await x.request("GET", `/${replacement}`)).status).toBe(404);
	expect(
		(await x.rollback(id, null, (await x.status(id)).generation)).status,
	).toBe(200);
	expect(await history.active(x.site.id)).toBeNull();
	expect((await history.active(other.site.id))?.id).toBe(otherId);
	expect((await history.read(other.site.id, otherId, key)).rows).toEqual(
		chunk().rows,
	);
});

it("rejects a substitute upload that copied the approval fingerprint and total count", async () => {
	const x = await fixture();
	const approved = x.manifest();
	const other = { ...x.manifest([row("/different")]), plan: approved.plan };
	const id = await x.begin(other);
	expect((await x.stage(id, chunk([row("/different")]))).status).toBe(200);
	expect((await x.status(id)).manifest_hash).toBe(digest(other));
	const attempt = await x.post(`/${id}/activate`, {
		plan: approved.plan,
		target: x.target,
		manifest_hash: digest(approved),
		confirm: true,
	});
	expect(attempt.status).toBe(409);
	expect(await history.active(x.site.id)).toBeNull();
});

it("recovers a stale import by plan without the original content or response id", async () => {
	const x = await fixture(),
		other = await fixture();
	const original = x.manifest();
	const lost = await x.begin(original);
	const changed = x.manifest([]);
	const id = await x.begin(changed);
	expect((await x.activate(id, changed.plan)).status).toBe(200);
	const lookup = `?plan=${original.plan}`;
	const found = await x.request("GET", lookup);
	expect(found.status).toBe(200);
	expect(found.body).toMatchObject({
		site_id: x.site.id,
		id: lost,
		state: "stale",
		active_id: id,
	});
	expect((await other.request("GET", lookup)).status).toBe(404);
	expect((await x.request("GET", "?plan=short")).status).toBe(400);
	expect((await x.request("GET", "")).status).toBe(400);
	expect((await x.remove(found.body.id, found.body.generation)).status).toBe(
		200,
	);
	expect((await x.request("GET", lookup)).status).toBe(404);
	expect((await history.active(x.site.id))?.id).toBe(id);
});

it("allows only one generation winner and rejects changed mappings, manifests and targets", async () => {
	const x = await fixture();
	const inputs = [x.manifest(), x.manifest()];
	const staged = await Promise.all(
		inputs.map(async (input) => {
			const id = await x.begin(input);
			await x.stage(id);
			return { id, input };
		}),
	);
	const outcomes = await Promise.all(
		staged.map(({ id, input }) => x.activate(id, input.plan)),
	);
	expect(outcomes.map((o) => o.status).sort()).toEqual([200, 409]);
	const stale = staged.find((_, i) => outcomes[i]?.status === 409);
	if (!stale) throw new Error("Missing losing revision");
	expect((await x.status(stale.id)).state).toBe("stale");
	expect(await x.begin(stale.input)).toBe(stale.id);
	expect((await x.activate(stale.id, stale.input.plan)).status).toBe(409);
	const m = x.manifest([]);
	const id = await x.begin(m);
	expect((await x.post("", { ...m, cutoff: "2026-03-31" })).status).toBe(409);
	expect(
		(
			await x.post(`/${id}/activate`, {
				plan: m.plan,
				target: m.target,
				manifest_hash: digest(m),
			})
		).status,
	).toBe(400);
	expect(
		(
			await x.post(`/${id}/activate`, {
				plan: m.plan,
				target: "another",
				manifest_hash: digest(m),
				confirm: true,
			})
		).status,
	).toBe(409);
	await scratch().pool.query("update sites set slug=$2 where id=$1", [
		x.site.id,
		`changed-${x.target}`,
	]);
	expect((await x.activate(id, m.plan)).status).toBe(409);
	expect((await x.status(id)).matches).toBe(false);
});

it("keeps every operation site scoped, manage only, and unavailable after archive", async () => {
	const x = await fixture(),
		other = await fixture();
	const read = await testKey(keys, { scopes: ["read"], siteId: x.site.id });
	const m = x.manifest(),
		id = await x.begin(m);
	const operations = [
		["POST", "", m],
		["GET", `?plan=${m.plan}`, undefined],
		["GET", `/${id}`, undefined],
		["GET", `/${id}/verify`, undefined],
		["POST", `/${id}/chunks`, chunk()],
		[
			"POST",
			`/${id}/activate`,
			{
				target: x.target,
				plan: m.plan,
				manifest_hash: digest(m),
				confirm: true,
			},
		],
		[
			"POST",
			`/${id}/rollback`,
			{ target: null, generation: plan(), confirm: true },
		],
		["DELETE", `/${id}`, { generation: plan(), confirm: true }],
	] as const;
	for (const [method, path, data] of operations) {
		expect((await x.request(method, path, data, read.headers)).status).toBe(
			403,
		);
		expect(
			(await x.request(method, path, data, other.auth.headers)).status,
		).toBe(404);
	}
	await scratch().pool.query("update sites set archived_at=now() where id=$1", [
		x.site.id,
	]);
	for (const [method, path, data] of operations)
		expect((await x.request(method, path, data)).status).toBe(404);
});

it("validates the manifest and strict bounds and never stores or logs private input", async () => {
	const x = await fixture(),
		m = x.manifest();
	const marker = randomBytes(15).toString("hex");
	const slice = m.slices[0];
	for (const invalid of [
		{ plan: "bad" },
		{ cutoff: day },
		{ from: "2026-02-31" },
		{ [marker]: marker },
		{ slices: [{ ...slice, coverage: "missing", rows: 0, digests: [] }] },
		{ slices: [{ ...slice, coverage: "partial" }] },
		{ slices: [{ ...slice, rows: 100001 }] },
		{ slices: [{ ...slice, digests: [] }] },
		{ slices: [{ ...slice, digests: [marker] }] },
		{ slices: [slice, slice] },
	]) {
		const res = await x.post("", { ...m, ...invalid });
		expect(res.status).toBe(400);
		expect(JSON.stringify(res.body).includes(marker)).toBe(false);
	}
	expect((await x.post("", { ...m, target: "wrong-target" })).status).toBe(409);
	expect((await x.post("", { ...m, zone: "UTC" })).status).toBe(409);
	// The cap answers on Content-Length alone before the caller sends
	// a large payload. Finishing the upload can race a socket close (#170).
	const refused = await get(server.port, `/v1/sites/${x.site.id}/history`, {
		method: "POST",
		headers: {
			...x.auth.headers,
			"content-type": "application/json",
			"content-length": String(MAX_V1_BODY_BYTES + 1),
		},
	});
	expect(refused.status).toBe(400);
	expect(JSON.parse(refused.body.toString())).toMatchObject({
		error: { code: "bad_request" },
	});
	const id = await x.begin(m);
	expect(
		(await x.stage(id, chunk([row(`/private?token=${marker}`)]))).status,
	).toBe(400);
	expect((await x.stage(id, chunk(Array(501).fill(row("/old"))))).status).toBe(
		400,
	);
	expect((await dumpDatabase(scratch())).includes(marker)).toBe(false);
	expect(logs.lines.join("").includes(marker)).toBe(false);
});

it("binds a removal preview to the import and current destination settings", async () => {
	const x = await fixture();
	const first = await x.begin(x.manifest([]));
	const second = await x.begin(x.manifest([]));
	const old = await x.status(first);
	expect((await x.remove(second, old.generation)).status).toBe(409);
	await scratch().pool.query("update sites set time_zone='UTC' where id=$1", [
		x.site.id,
	]);
	expect((await x.remove(first, old.generation)).status).toBe(409);
	expect(
		(await x.remove(first, (await x.status(first)).generation)).status,
	).toBe(200);
});

it("keeps management recovery possible after a reporting zone change", async () => {
	const x = await fixture(),
		m = x.manifest();
	const id = await x.begin(m);
	await x.stage(id);
	await x.activate(id, m.plan);
	await scratch().pool.query("update sites set time_zone='UTC' where id=$1", [
		x.site.id,
	]);
	const status = await x.status(id);
	expect(status).toMatchObject({ state: "active", matches: false });
	expect(await history.active(x.site.id)).toBeNull();
	expect((await x.rollback(id, null, status.generation)).status).toBe(200);
	expect((await x.remove(id, (await x.status(id)).generation)).status).toBe(
		200,
	);
});

it("reads actual frozen values in one managed snapshot and never exposes labels", async () => {
	const x = await fixture(),
		other = await fixture();
	const sample = [
		{ ...row("/tiny"), visitors: 1, pageviews: 2 },
		{ ...row("/large"), visitors: 7, pageviews: 15 },
	];
	const id = await x.begin(x.manifest(sample));
	const url = `/${id}/verify`;
	const read = await testKey(keys, { scopes: ["read"], siteId: x.site.id });
	expect((await x.request("GET", url, undefined, read.headers)).status).toBe(
		403,
	);
	expect(
		(await x.request("GET", url, undefined, other.auth.headers)).status,
	).toBe(404);
	expect((await other.request("GET", url)).status).toBe(404);
	expect((await x.request("GET", url)).body.status.state).toBe("staging");
	await x.stage(id, chunk(sample));
	const evidence = (await x.request("GET", url)).body;
	expect(JSON.stringify(evidence).includes("/tiny")).toBe(false);
	expect(evidence.slices).toEqual([
		{
			report: "page",
			day,
			coverage: "complete",
			imports: "excluded",
			expected: 2,
			rows: 2,
			digest: digest([
				[["/large"], 7, 2, 15, null, null, null],
				[["/tiny"], 1, 2, 2, null, null, null],
			]),
		},
	]);
	// Offset the one-page error in a second row without touching the receipts.
	await scratch().pool.query(
		"update history_values set pageviews=case labels[1] when '/tiny' then 3 else 14 end where dataset_id=$1",
		[id],
	);
	expect((await x.request("GET", url)).body.slices[0].digest).not.toBe(
		evidence.slices[0].digest,
	);
	expect((await x.status(id)).state).toBe("ready");
});
// Real CLI, generated client, server and Postgres. Only the provider is fake.
// Disconnect after the third batch has committed. The repeated command has
// no in-memory state, so it must resume from the durable receipt.
it("recovers a CLI upload after a lost response and keeps each credential on its own origin", async () => {
	const x = await fixture("extended");
	const access = await testKey(keys, {
		scopes: ["read", "manage"],
		siteId: x.site.id,
	});
	const metrics = `http://127.0.0.1:${server.port}`;
	const secret = randomUUID();
	const privateMarker = randomUUID();
	const field = { type: "string", description: "Public code" } as const;
	await new PgTrackingPlanStore(scratch().pool).replace(
		x.site.id,
		normalizeTrackingPlan({
			page_properties: { page_id: field },
			events: {
				outbound_click: {
					description: "Clicked",
					properties: { page_id: field, link_id: field },
				},
			},
		}),
	);
	const window = { from: "2026-10-10", until: "2026-10-11" };
	const mapping = JSON.stringify({
		version: 1,
		source: "shop.test",
		target: x.target,
		site_id: x.site.id,
		zone: x.site.timeZone,
		pages: [
			{
				owner: privateMarker,
				...window,
				page_id: "p_01",
				path: "/a",
				state: "direct",
				links: [
					{
						link_id: "l_02",
						state: "live",
						...window,
						destination: `https://shop.test/checkout?ref=${privateMarker}#${privateMarker}`,
					},
				],
			},
		],
	});
	const provider = await startFakeApi({
		...plausibleRoutes,
		"POST /api/v2/query": weekQuery,
	});
	const options = [
		"--mapping",
		"--site",
		"shop.test",
		"--base",
		provider.url,
		"--target",
		x.target,
		"--time-zone",
		x.site.timeZone,
		"--from",
		"2026-10-10",
		"--to",
		"2026-10-10",
		"--cutoff",
		"2026-10-11",
		"--goal",
		"Signup",
		"--imports",
		"exclude",
	];
	const target = ["--target-id", x.site.id];
	let lost = false,
		leaked = false,
		committed = "";
	async function command(
		verb: string,
		args: string[],
		interrupt: false | "lost" | "stale" = false,
	) {
		const out: string[] = [],
			err: string[] = [];
		let sent = 0;
		const code = await run(["migrate", "plausible", verb, ...args, "--json"], {
			input: async () => mapping,
			env: {
				METRICS_URL: metrics,
				METRICS_API_KEY: access.key,
				PLAUSIBLE_API_KEY: secret,
			},
			out: (t) => out.push(t),
			err: (t) => err.push(t),
			fetch: async (r) => {
				const { origin, pathname } = new URL(r.url);
				if (origin !== metrics && origin !== provider.url)
					throw new Error("Unexpected origin");
				const text = JSON.stringify([
					r.url,
					Array.from(r.headers),
					await r.clone().text(),
				]);
				if (
					text.includes(privateMarker) ||
					text.includes(origin === metrics ? secret : access.key)
				)
					leaked = true;
				const response = await fetch(r);
				if (
					origin === metrics &&
					pathname.endsWith("/history") &&
					response.ok
				) {
					const result = (await response.clone().json()) as { id: string };
					committed = result.id;
				}
				if (
					interrupt === "lost" &&
					pathname.endsWith("/chunks") &&
					response.ok &&
					++sent === 3
				) {
					await response.arrayBuffer();
					lost = true;
					throw new Error("Lost response");
				}
				return response;
			},
		});
		const printed = [...out, ...err].join("\n");
		expect(
			leaked ||
				printed.includes(secret) ||
				printed.includes(access.key) ||
				printed.includes(privateMarker) ||
				printed.includes("p_01") ||
				printed.includes("l_02"),
		).toBe(false);
		expect(code, verb).toBe(
			interrupt === "lost" ? 3 : interrupt === "stale" ? 1 : 0,
		);
		return out.length ? JSON.parse(out.join("")) : null;
	}
	try {
		const fingerprint = (await command("plan", options)).fingerprint;
		const write = [...options, ...target, "--plan", fingerprint, "--confirm"];
		await command("apply", write, "lost");
		expect(lost).toBe(true);
		expect((await x.status(committed)).state).toBe("staging");
		const verifyArgs = [
			...options,
			...target,
			"--plan",
			fingerprint,
			"--import-id",
			committed,
		];
		expect(await command("verify", verifyArgs, "stale")).toMatchObject({
			ready: false,
			reason: "interrupted",
		});
		const reads = provider.requests.length;
		expect(
			await command("status", [...target, "--plan", fingerprint]),
		).toMatchObject({ state: "staging", id: committed, stored: 3 });
		expect(provider.requests).toHaveLength(reads);
		expect(await history.active(x.site.id)).toBeNull();
		const interrupted = committed;
		const { id, duplicates } = await command("apply", write);
		expect(duplicates).toBe(3);
		expect(id).toBe(interrupted);
		const select = ["--import-id", id];
		const item = [...target, ...select];
		const status = await command("status", item);
		expect(status.state).toBe("ready");
		expect(status.stored).toBe(status.expected);
		expect(await command("verify", verifyArgs)).toMatchObject({
			ready: true,
			scope: "mapped",
			state: "ready",
		});
		await command("activate", [...write, ...select]);
		// Both collectors have rows on the last pre-cutoff day. A combined
		// query would produce a different source breakdown and unique count.
		const native = new PgEventStore(scratch().pool);
		await native.ensurePartitions(
			new Date("2026-10-01"),
			new Date("2026-11-01"),
		);
		const sample = SESSIONS[0]?.source;
		if (!sample) throw new Error("Missing session fixture");
		await native.insertBatch(
			week.flatMap((date, i) =>
				eventsOf(x.site, {
					n: i + 1,
					site: "A",
					visitor: i + 1,
					source: { ...sample, source: "sample" },
					events: [1, 2, 3].map((n) => ({
						type: "pageview" as const,
						path: "/only-native",
						at: `${date}T12:0${n}:00Z`,
					})),
				}),
			),
		);
		const weekArgs = weekOptions(provider.url, x.site.id);
		weekArgs[weekArgs.indexOf("--target") + 1] = x.target;
		expect(await command("compare", weekArgs)).toMatchObject({
			ready: true,
			scope: "parallel",
			reports: {
				pageviews: { baseline: 21, native: 21 },
				visitors: { baseline: 7, native: 7 },
			},
		});
		expect(await command("verify", verifyArgs)).toMatchObject({
			ready: true,
			state: "active",
		});
		await scratch().pool.query(
			"update history_values set visitors=2 where dataset_id=$1 and report='page_destination'",
			[id],
		);
		const changed = await command("verify", verifyArgs, "stale");
		expect(changed).toMatchObject({ ready: false, reason: "different" });
		expect(changed.reports.page_destination).toMatchObject({
			status: "different",
		});
		await scratch().pool.query(
			"update history_values set visitors=3 where dataset_id=$1 and report='page_destination'",
			[id],
		);
		expect((await history.active(x.site.id))?.id).toBe(id);
		expect(
			(
				await history.read(x.site.id, id, {
					report: "page_destination",
					day: "2026-10-10",
				})
			).rows,
		).toEqual([
			{
				labels: ["/a", "shop.test/checkout"],
				events: 3,
				visitors: 3,
				page_id: "p_01",
				link_id: "l_02",
			},
		]);
		expect((await dumpDatabase(scratch())).includes(privateMarker)).toBe(false);
		expect(logs.lines.join("").includes(privateMarker)).toBe(false);
		for (const verb of ["rollback", "remove"]) {
			if (verb === "remove") {
				expect(await command("verify", verifyArgs, "stale")).toMatchObject({
					ready: false,
					reason: "inactive",
				});
				// A retry after rollback must recover the id without reactivating.
				expect(await command("apply", write, "stale")).toMatchObject({
					status: "check_import",
					id,
				});
				expect(await history.active(x.site.id)).toBeNull();
			}
			const args = verb === "rollback" ? [...item, "--native"] : item;
			const { preview } = await command(verb, args);
			await command(verb, [...args, "--confirm", "--preview", preview]);
		}
		expect(await history.active(x.site.id)).toBeNull();
		expect((await x.request("GET", `/${id}`)).status).toBe(404);
		expect(provider.requests.length).toBeGreaterThan(0);
		for (const req of provider.requests) {
			expect(req.headers.authorization === `Bearer ${secret}`).toBe(true);
			expect(
				req.method === "GET" ||
					(req.method === "POST" && req.path === "/api/v2/query"),
			).toBe(true);
		}
	} finally {
		await provider.close();
	}
}, 20000);

it("refuses private source, destination and page labels before staging any part of a Privacy batch", async () => {
	for (const mode of ["privacy", "extended"] as const) {
		const x = await fixture(mode);
		for (const [report, labels] of [
			["page", ["/users/42"]],
			["page_source", ["/accounts/42", "Direct / None"]],
			["source", ["shop.test/customers/42"]],
			["page_destination", ["/shop", "shop.test/reset/42"]],
		] as const) {
			const action = report === "page_destination";
			const rows = action
				? [{ labels, visitors: 1, events: 2 }]
				: [{ labels, visitors: 1, visits: 2, pageviews: 3 }];
			const original = x.manifest();
			const manifest = {
				...original,
				slices: original.slices.map((s) => ({
					...s,
					report,
					digests: [digest(rows)],
				})),
			};
			const id = await x.begin(manifest);
			const result = await x.post(`/${id}/chunks`, {
				report,
				day,
				index: 0,
				rows,
			});
			expect.soft(result.status, report).toBe(mode === "privacy" ? 400 : 200);
			expect
				.soft((await x.status(id)).stored, report)
				.toBe(mode === "privacy" ? 0 : 1);
			if (mode === "privacy") {
				expect.soft((await x.activate(id, manifest.plan)).status).toBe(409);
				for (const label of labels) {
					expect(JSON.stringify(result.body)).not.toContain(label);
					expect(logs.lines.join("")).not.toContain(label);
				}
			}
		}
	}
});

it("binds codes to their declared context, digest and one consistent allocation per path and day", async () => {
	const x = await fixture();
	const record = { ...row("/fern"), page_id: "p_01" };
	const manifest = x.manifest([record]);
	const id = await x.begin(manifest);
	expect.soft((await x.stage(id, chunk([record]))).status).toBe(400);
	const prop = { type: "string", description: "Public code" } as const;
	await new PgTrackingPlanStore(scratch().pool).replace(
		x.site.id,
		normalizeTrackingPlan({ page_properties: { page_id: prop } }),
	);
	expect((await x.stage(id, chunk([record]))).status).toBe(200);
	const changed = { ...record, page_id: "p_02" };
	expect((await x.stage(id, chunk([changed]))).status).toBe(409);
	const report = "page_source";
	const rows = [
		{ ...row("/fern"), labels: ["/fern", "Alpha"], page_id: "p_02" },
	];
	const mixed = await x.begin({
		...x.manifest([record]),
		slices: [
			...manifest.slices,
			{ ...manifest.slices[0], report, digests: [digest(rows)] },
		],
	});
	expect((await x.stage(mixed, chunk([record]))).status).toBe(200);
	expect(
		(await x.post(`/${mixed}/chunks`, { report, day, index: 0, rows })).status,
	).toBe(200);
	const receipt = await x.status(mixed);
	expect((await x.activate(mixed, receipt.plan)).status).toBe(409);
	expect(await history.active(x.site.id)).toBeNull();
	for (const bad of [
		{ ...record, link_id: "l_02" },
		{ ...record, page_id: "visitor:42" },
		{ ...record, owner: "local" },
	])
		expect((await x.stage(id, chunk([bad]))).status).toBe(400);
});

it("refuses sensitive mapped destination paths on direct Extended uploads too", async () => {
	const x = await fixture("extended");
	const field = { type: "string", description: "Public code" } as const;
	await new PgTrackingPlanStore(scratch().pool).replace(
		x.site.id,
		normalizeTrackingPlan({
			events: {
				outbound_click: {
					description: "Clicked",
					properties: { page_id: field, link_id: field },
				},
			},
		}),
	);
	const rows = [
		{
			labels: ["/fern", "shop.test/reset/42"],
			visitors: 1,
			events: 2,
			page_id: "p_01",
			link_id: "l_02",
		},
	];
	const report = "page_destination";
	const m = x.manifest();
	const id = await x.begin({
		...m,
		slices: m.slices.map((s) => ({ ...s, report, digests: [digest(rows)] })),
	});
	const reply = await x.post(`/${id}/chunks`, { report, day, index: 0, rows });
	expect(reply.status).toBe(400);
	expect(JSON.stringify(reply.body)).not.toContain("/reset/");
	expect((await x.status(id)).stored).toBe(0);
});
