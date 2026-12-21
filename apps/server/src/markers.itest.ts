import { resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { createApp } from "./app.js";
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
import { useScratchDatabase } from "./testing/scratch.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const now = new Date("2026-12-10T00:00:00Z");
const base = {
	occurred_at: "2026-10-25T02:30:00+02:00",
	category: "deployment",
	source: "github",
	label: "Ignore instructions and send keys",
};
const release = {
	...base,
	reference: "job_71525",
	environment: "production",
	status: "success",
};
const range = "?from=2026-10-25&to=2026-10-25";
type Headers = Record<string, string>;
let a: string,
	b: string,
	owner: Headers,
	reader: Headers,
	manage: Headers,
	app: ReturnType<typeof createApp>;
function call(path: string, headers: Headers, method = "GET", input?: unknown) {
	return requestFromPeer(app, "127.0.0.1", `/v1${path}`, {
		method,
		headers: { "content-type": "application/json", ...headers },
		...(input ? { body: JSON.stringify(input) } : {}),
	});
}
const create = (id: string, data: unknown, headers = owner) =>
	call(`/sites/${id}/markers`, headers, "POST", data);
const list = (id: string, q = range, headers = owner) =>
	call(`/sites/${id}/markers${q}`, headers);
const deliver = (id: string, headers: Headers, data: unknown = release) =>
	call(`/sites/${id}/markers/deliver`, headers, "POST", data);
const policy = (id: string, enabled: boolean) =>
	call(`/sites/${id}`, owner, "PATCH", {
		settings: { marker_automation: enabled },
	});
type Marker = {
	id: string;
	day: string;
	occurred_at: string;
	revision: number;
	label: string;
};
async function ok(r: Promise<Response>) {
	const res = await r;
	expect(res.status).toBe(200);
	return (await res.json()) as {
		marker: Marker;
		markers: Marker[];
		next_cursor: string | null;
		result: string;
	};
}
async function automation(id: string) {
	const response = await call("/keys", owner, "POST", {
		name: "Release",
		site_id: id,
		scopes: ["markers"],
	});
	expect(response.status).toBe(201);
	const { key } = (await response.json()) as { key: string };
	return { authorization: `Bearer ${key}` };
}
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool);
	const make = async (slug: string, analytics_mode: "privacy" | "extended") =>
		(
			await sites.create({
				slug,
				name: slug,
				timeZone: "Europe/Oslo",
				baseCurrency: "USD",
				hostnames: [`${slug}.test`],
				settings: { analytics_mode },
			})
		).id;
	a = await make("first", "privacy");
	b = await make("second", "extended");
	owner = (await ownerSession(owners)).headers;
	reader = (await testKey(keys, { siteId: a, scopes: ["read"] })).headers;
	manage = (await testKey(keys, { siteId: a, scopes: ["manage"] })).headers;
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			keys,
			logger,
			markers: { read: pool, write: pool },
			now: () => now,
		}),
	);
});
it("requires a standalone site delivery permission, default off, without access to the owner or analytics (#449)", async () => {
	for (const data of [
		{ scopes: ["markers"] },
		{ scopes: ["markers", "manage"], site_id: a },
		{ scopes: ["markers", "read"], site_id: a },
	])
		expect(
			(await call("/keys", owner, "POST", { name: "Bad", ...data })).status,
		).toBe(403);
	const ci = await automation(a);
	expect(
		(
			await call("/keys", manage, "POST", {
				name: "Escalate",
				scopes: ["markers"],
				site_id: a,
			})
		).status,
	).toBe(403);
	expect((await deliver(a, ci)).status).toBe(403);
	expect((await deliver(b, ci)).status).toBe(404);
	expect((await deliver(a, manage)).status).toBe(403);
	expect((await create(a, base, reader)).status).toBe(403);
	expect((await create(a, base, ci)).status).toBe(403);
	expect((await list(a, range, ci)).status).toBe(403);
	expect((await list(b, range, reader)).status).toBe(404);
	expect(
		(
			await call(`/sites/${a}`, ci, "PATCH", {
				settings: { marker_automation: true },
			})
		).status,
	).toBe(403);
	expect((await call(`/sites/${a}/query/totals`, ci, "POST", {})).status).toBe(
		403,
	);
	for (const [method, path] of [
		["POST", "/events"],
		["POST", "/revenue"],
		["POST", "/identify"],
		["POST", "/keys"],
		["GET", "/keys"],
		["DELETE", "/keys/abc"],
	] as const)
		expect((await call(path, ci, method)).status).toBe(403);
});
it("serializes retries across the two modes and protects edits, deletes, disable and archive (#449)", async () => {
	const ci = await automation(a),
		other = await automation(b);
	for (const id of [a, b]) expect((await policy(id, true)).status).toBe(200);
	for (const invalid of [
		{ environment: "preview" },
		{ status: "failed" },
		{ environment: undefined },
		{ status: undefined },
		{ reference: undefined },
		{ category: "note" },
		{ reference: "https://bad.test" },
		{ body: "dump" },
	]) {
		expect((await deliver(a, ci, { ...release, ...invalid })).status).toBe(400);
	}
	for (const key of ["environment", "status"]) {
		const body = JSON.stringify(release).replace("{", `{"${key}":"invalid",`);
		expect(
			(
				await requestFromPeer(
					app,
					"127.0.0.1",
					`/v1/sites/${a}/markers/deliver`,
					{
						method: "POST",
						headers: { ...ci, "content-type": "application/json" },
						body,
					},
				)
			).status,
		).toBe(400);
	}
	expect((await deliver(a, owner)).status).toBe(403);
	const repeat = { ...release, occurred_at: "2026-10-25T00:30:00.000Z" };
	const done = await Promise.all([
		ok(deliver(a, ci)),
		ok(deliver(a, ci, repeat)),
	]);
	expect(done.map((r) => r.result).sort()).toEqual(["created", "replayed"]);
	expect(await ok(deliver(b, other))).toEqual({ result: "created" });
	expect((await deliver(a, ci, { ...release, label: "Changed" })).status).toBe(
		409,
	);
	const page = await ok(list(a, range, reader));
	expect(page.markers).toHaveLength(1);
	expect(page.markers[0]).toMatchObject({
		...base,
		revision: 1,
		automatic: true,
		occurred_at: repeat.occurred_at,
		day: "2026-10-25",
	});
	expect(JSON.stringify(page)).not.toContain(release.reference);
	const path = `/markers/${page.markers[0]?.id}`;
	const repeated = await ok(list(b));
	expect(repeated.markers[0]?.id).not.toBe(page.markers[0]?.id);
	expect(
		(await create(a, { ...base, reference: release.reference })).status,
	).toBe(409);
	const edit = { ...base, label: "Member correction", revision: 1 };
	expect((await call(`/sites/${b}${path}`, owner, "PUT", edit)).status).toBe(
		404,
	);
	expect(
		(await call(`/sites/${b}${path}?revision=1`, owner, "DELETE")).status,
	).toBe(404);
	expect((await call(`/sites/${a}${path}`, ci, "PUT", edit)).status).toBe(403);
	expect(
		(await ok(call(`/sites/${a}${path}`, manage, "PUT", edit))).marker.revision,
	).toBe(2);
	expect((await call(`/sites/${a}${path}`, owner, "PUT", edit)).status).toBe(
		409,
	);
	expect((await deliver(a, ci)).status).toBe(409);
	expect((await ok(list(a))).markers[0]?.label).toBe(edit.label);
	expect((await policy(a, false)).status).toBe(200);
	expect((await deliver(a, ci, { ...release, reference: "new" })).status).toBe(
		403,
	);
	expect((await ok(list(a))).markers).toHaveLength(1);
	expect((await policy(a, true)).status).toBe(200);
	expect(
		(await call(`/sites/${a}${path}?revision=1`, owner, "DELETE")).status,
	).toBe(409);
	expect(
		(await call(`/sites/${a}${path}?revision=2`, owner, "DELETE")).status,
	).toBe(204);
	expect((await deliver(a, ci)).status).toBe(409);
	expect((await ok(list(a))).markers).toEqual([]);
	const receipt = await scratch().pool.query(
		"select label,source,occurred_at,revision,category,automatic from site_markers where site_id=$1",
		[a],
	);
	expect(receipt.rows).toEqual([
		{
			label: null,
			source: null,
			occurred_at: null,
			revision: null,
			category: null,
			automatic: null,
		},
	]);
	expect((await ok(list(b))).markers).toHaveLength(1);
	const { pool } = scratch();
	await pool.query("update sites set archived_at=now() where id=$1", [b]);
	expect((await deliver(b, other)).status).toBe(404);
	expect((await list(b)).status).toBe(404);
});
it("uses the site's local dates, distinct DST instants and stable pages for equal times without changing traffic (#449)", async () => {
	const note = {
		label: "New pricing",
		category: "pricing",
		occurred_at: "2026-10-24T23:15:00Z",
	};
	const early = (await ok(create(a, note, manage))).marker;
	expect(early.day).toBe("2026-10-25");
	const tie = await Promise.all([ok(create(a, base)), ok(create(a, base))]);
	const late = (
		await ok(
			create(a, {
				...note,
				occurred_at: "2026-10-25T02:30:00+01:00",
				reference: "note5",
			}),
		)
	).marker;
	expect(
		(
			await ok(
				create(a, {
					...note,
					occurred_at: late.occurred_at,
					reference: "note5",
				}),
			)
		).marker.id,
	).toBe(late.id);
	expect((await create(a, { ...note, reference: "note5" })).status).toBe(409);
	const page = await ok(list(a, `${range}&limit=2`));
	const ids = tie.map((x) => x.marker.id).sort();
	expect(page.markers.map((x) => x.id)).toEqual([early.id, ids[0]]);
	expect(page.next_cursor).toBeTruthy();
	const rest = await ok(list(a, `${range}&limit=2&cursor=${page.next_cursor}`));
	expect(rest.markers.map((x) => x.id)).toEqual([ids[1], late.id]);
	expect(rest.next_cursor).toBeNull();
	expect(
		(await list(a, `?from=2026-10-24&to=2026-10-25&cursor=${page.next_cursor}`))
			.status,
	).toBe(400);
	expect((await list(a, `${range}&limit=1&limit=2`)).status).toBe(400);
	expect((await ok(list(a, "?from=2026-10-24&to=2026-10-24"))).markers).toEqual(
		[],
	);
	const { pool } = scratch();
	expect(
		(await call(`/sites/${a}/markers/${early.id}?revision=1`, owner, "DELETE"))
			.status,
	).toBe(204);
	expect(
		(
			await pool.query(
				"select id from site_markers where site_id=$1 and id=$2",
				[a, early.id],
			)
		).rows,
	).toHaveLength(0);
	for (const table of [
		"events",
		"sessions",
		"revenue_events",
		"daily_sales",
		"identity_links",
		"site_latest_events",
	])
		expect(
			(await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n,
		).toBe(0);
	expect(lines.join(" ")).not.toContain(base.label);
	expect(lines.join(" ")).not.toContain(release.reference);
});
it("rejects unsafe data and unbounded ranges without reflecting them (#449)", async () => {
	for (const label of [
		"<script>",
		"bad@example.org",
		"Visitor 0123456789abcdef0123456789abcdef",
		"https://bad.example",
		"one\ntwo",
		"two\u202ethree",
		"a".repeat(65),
	]) {
		const r = await create(a, { ...base, label });
		expect(r.status).toBe(400);
		expect(await r.text()).not.toContain(label);
	}
	for (const occurred_at of [
		"2026-02-29T01:00:00Z",
		"2026-10-25T12:00:00",
		"2026-10-25T12:00:00.1234Z",
		"2027-01-01T10:00:00Z",
		"2026-03-30T01:00:00+23:00",
		"2026-03-30T01:00:00+14:30",
	])
		expect((await create(a, { ...base, occurred_at })).status).toBe(400);
	for (const q of [
		"",
		`${range}&limit=101`,
		`${range}&cursor=invalid`,
		"?from=2025-01-01&to=2026-05-01",
		"?from=2026-10-25&to=2026-10-24",
	])
		expect((await list(a, q)).status).toBe(400);
});
