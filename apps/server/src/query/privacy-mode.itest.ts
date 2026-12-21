import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import {
	captureLogger,
	ownerSession,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
const logs = captureLogger();
const range = { from: "2026-03-01", to: "2026-03-01" };
const now = () => new Date("2026-03-01T10:01:00Z");
const at = "2026-03-01T10:00:00Z";
const visitor = randomBytes(16),
	session = randomUUID(),
	account = `private-account-${randomUUID()}`;
const privateLabel = "planted@example.test";
const never = [visitor.toString("hex"), session, account, privateLabel];
let site: string, control: string;
let server: Awaited<ReturnType<typeof serveApp>>;
let owner: Awaited<ReturnType<typeof ownerSession>>,
	key: Record<string, string>;

async function ask(
	route: string,
	body?: unknown,
	auth: Record<string, string> = owner.headers,
	siteId = site,
	method = body ? "POST" : "GET",
) {
	const url = route.startsWith("/") ? route : `/v1/sites/${siteId}/${route}`;
	const res = await fetch(`http://127.0.0.1:${server.port}${url}`, {
		method,
		headers: { ...auth, "content-type": "application/json" },
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) };
}

beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const store = new PgEventStore(pool);
	await store.ensurePartitions(new Date(at), new Date(at));
	const sites = new PgSiteStore(pool);
	const create = async (slug: string, extended: boolean) =>
		(
			await sites.create({
				name: slug,
				slug,
				hostnames: [`${slug}.test`],
				timeZone: "UTC",
				baseCurrency: "USD",
				settings: extended ? { analytics_mode: "extended" } : {},
			})
		).id;
	site = await create("studio", false);
	control = await create("legacy", true);
	const planStore = new PgTrackingPlanStore(pool);
	const text = { type: "string" as const, description: "Public code." };
	await planStore.replace(site, {
		page_properties: { page_id: text },
		events: {
			outbound_click: {
				description: "Clicked",
				conversion: true,
				properties: { page_id: text, link_id: text },
			},
		},
	});
	const owners = new PgOwnerStore(pool),
		keys = new PgKeyStore(pool);
	owner = await ownerSession(owners);
	key = (await testKey(keys, { scopes: ["read", "manage"], siteId: site }))
		.headers;
	// Plant rows directly so read checks must protect a Privacy site even
	// when the writer never saw the data (e.g. a bad backup restore).
	for (const id of [site, control]) {
		const sid = id === site ? session : randomUUID();
		await pool.query(
			`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,pageviews,events,duration_seconds,bounce,channel,landing_page,rules_version,kind)
values($1,$2,$3,$4,$4,'/','/',1,1,0,true,'direct','/',1,'bot')`,
			[sid, id, visitor, at],
		);
		await pool.query(
			`insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,$5,'backend')`,
			[sid, id, visitor, account, at],
		);
		await pool.query(
			`insert into events(received_at,site_id,type,origin,visitor_id,session_id,hostname,path,kind)
values($1,$2,'pageview','browser',$3,$4,'studio.test','/','bot')`,
			[at, id, visitor, sid],
		);
		await pool.query(
			`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id)
values($1,'manual',$2,'payment',$3,$3,12345,'USD',true,$4)`,
			[id, randomUUID(), at, account],
		);
	}
	const sid = randomUUID();
	await pool.query(
		`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,entry_page,exit_page,pageviews,events,duration_seconds,bounce,channel,landing_page,rules_version,source)
values($1,$2,$3,$4,$4,'/','/',1,2,0,false,'direct','/',1,$5)`,
		[sid, site, visitor, at, privateLabel],
	);
	await pool.query(
		`insert into events(received_at,site_id,type,name,origin,visitor_id,session_id,hostname,path,properties)
select $1,$2,'event','outbound_click','browser',$3,$4,'studio.test','/pricing',$5::jsonb from generate_series(1,2)`,
		[
			at,
			site,
			visitor,
			sid,
			JSON.stringify({ page_id: "p_01", link_id: "l_01", email: privateLabel }),
		],
	);
	server = await serveApp(
		createApp(
			testOptions({
				store,
				sites,
				planStore,
				owners,
				keys,
				logger: logs.logger,
				dashboardOrigin: "http://127.0.0.1:9",
				now,
			}),
		),
	);
});
afterAll(async () => {
	await server?.close();
});

for (const who of ["owner", "key"]) {
	const auth = () => (who === "owner" ? owner.headers : key);
	const actor = { type: "user", actor: account };
	it.each([
		["POST", "query/actors", { range }],
		["POST", "query/journey", actor],
		["POST", "query/buyer-paths", { range }],
		["POST", "query/purchase-time", { range }],
		["POST", "query/revenue/totals", { range }],
		["POST", "query/revenue/timeseries", { range }],
		["POST", "query/revenue/breakdown", { range, dimension: "channel" }],
		["POST", "query/revenue/rows", { range }],
		["POST", "traffic-override", actor],
		["PUT", "traffic-override", { ...actor, kind: "bot" }],
		["DELETE", "traffic-override", actor],
	] as const)(
		`refuses ${who} %s %s without echoing the actor`,
		async (method, path, body) => {
			const result = await ask(path, body, auth(), site, method);
			expect(result.status).toBe(403);
			expect(result.body.error.message).toContain("Privacy mode");
			for (const value of never) expect(result.text).not.toContain(value);
		},
	);
	it(`refuses ${who} reconciliation`, async () => {
		expect(
			(
				await ask(
					"query/revenue/reconcile",
					{
						site_id: site,
						mode: "live",
						source: "statement",
						since: at,
						until: now().toISOString(),
						complete: true,
						movements: [],
					},
					auth(),
				)
			).status,
		).toBe(403);
	});
	it(`refuses ${who} reading a planted source label`, async () => {
		const source = await ask(
			"query/breakdown",
			{ range, dimension: "source", metrics: ["visitors"] },
			auth(),
		);
		expect(source.status).toBe(403);
		expect(source.text).not.toContain(privateLabel);
	});
	it(`keeps ${who} traffic, live, summary and marked conversions aggregate`, async () => {
		const traffic = await ask(
			"query/traffic",
			{ range, kinds: ["bot"] },
			auth(),
		);
		const live = await ask("query/live", undefined, auth());
		const summary = await ask("/v1/sites/summary", undefined, auth());
		const clicks = await ask(
			"query/breakdown",
			{
				range,
				dimension: "channel",
				metrics: ["visitors", "events"],
				conversions: true,
			},
			auth(),
		);
		expect.soft(traffic.body).toMatchObject({
			days: [{ kind: "bot", events: 1 }],
			sessions: [],
			sessions_available: false,
		});
		expect(live.body.visitors).toBe(1);
		expect
			.soft(summary.body.sites.find((row: { id: string }) => row.id === site))
			.toMatchObject({ revenue: null, analytics_mode: "privacy" });
		expect(clicks.body.rows).toEqual([
			{
				value: "direct",
				metrics: { visitors: 1, events: 2 },
				conversions: { visitors: 1, rate: 1, revenue: null },
			},
		]);
		for (const value of never)
			for (const res of [traffic, live, summary, clicks])
				expect(res.text).not.toContain(value);
	});
}
it("rejects undeclared, identifying or partial matches across aggregate reads", async () => {
	const filters = [
		{ dimension: "event_name", operator: "eq", value: "undeclared" },
		{
			dimension: "event_property",
			property_key: "email",
			operator: "eq",
			value: privateLabel,
		},
		{
			dimension: "event_property",
			property_key: "page_id",
			operator: "eq",
			value: visitor.toString("hex"),
		},
		{ dimension: "page_path", operator: "contains", value: "private" },
		{ dimension: "page_path", operator: "eq", value: "/users/42" },
		{ dimension: "utm_campaign", operator: "eq", value: "hidden" },
	];
	for (const item of filters)
		for (const method of ["totals", "timeseries", "breakdown"]) {
			const extra = method === "breakdown" ? { dimension: "channel" } : {};
			const res = await ask(
				`query/${method}`,
				{ range, metrics: ["events"], filters: [item], ...extra },
				key,
			);
			expect.soft(res.status, `${method} ${item.dimension}`).toBe(403);
		}
	for (const extra of [
		{ dimension: "event_property", property_key: "email" },
		{ dimension: "utm_source" },
		{ dimension: "referrer_host" },
	]) {
		const res = await ask(
			"query/breakdown",
			{ range, metrics: ["events"], ...extra },
			key,
		);
		expect.soft(res.status).toBe(403);
	}
});
it("marks declared Privacy event names for a read key (#100)", async () => {
	const answer = await ask(
		"query/breakdown",
		{ range, dimension: "event_name", metrics: ["events"] },
		key,
	);
	expect(answer.body.rows).toEqual([
		{ value: "outbound_click", declared: true, metrics: { events: 2 } },
	]);
});
it("counts two clicks by one visitor on public resources without an identity", async () => {
	const filters = [
		{ dimension: "event_name", operator: "eq", value: "outbound_click" },
		{
			dimension: "event_property",
			property_key: "page_id",
			operator: "eq",
			value: "p_01",
		},
	];
	const report = await ask(
		"query/breakdown",
		{
			range,
			metrics: ["visitors", "events"],
			filters,
			dimension: "event_property",
			property_key: "link_id",
		},
		key,
	);
	expect(report.body.rows).toEqual([
		{ value: "l_01", metrics: { visitors: 1, events: 2 } },
	]);
	for (const marker of never)
		expect(JSON.stringify(logs.lines) + report.text).not.toContain(marker);
	expect((await ask("query/actors", { range }, key, control)).status).toBe(404);
	const extended = await ask(
		"query/traffic",
		{ range, kinds: ["bot"] },
		owner.headers,
		control,
	);
	expect(extended.body).toMatchObject({
		sessions_available: true,
		sessions: [{ actor: account }],
	});
});
it("refuses the owner override form before writing or redirecting", async () => {
	const response = await fetch(
		`http://127.0.0.1:${server.port}/v1/sites/${site}/traffic-override/decision`,
		{
			method: "POST",
			headers: { cookie: owner.cookie, "sec-fetch-site": "same-origin" },
			redirect: "manual",
			body: new URLSearchParams({
				csrf_token: owner.csrf,
				type: "user",
				actor: account,
				kind: "bot",
			}),
		},
	);
	expect(response.status).toBe(403);
	expect(response.headers.has("location")).toBe(false);
});
it("refuses event details even for a declared Privacy event (#59)", async () => {
	for (const auth of [owner.headers, key]) {
		const result = await ask(
			"query/breakdown",
			{
				range,
				dimension: "event_name",
				metrics: ["events"],
				event_details: true,
			},
			auth,
		);
		expect(result.status).toBe(403);
	}
});
