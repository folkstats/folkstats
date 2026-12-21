import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { identifyProof, normalizeTrackingPlan } from "@folkstats/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox, newIdentifySecret } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testEncryptionKey,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { newSigningSecret } from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createTrackingPlans } from "./tracking-plans.js";

const scratch = useScratchDatabase();
const { logger, lines } = captureLogger();
const field = { type: "string", description: "Public resource" } as const;
const plan = normalizeTrackingPlan({
	page_properties: { page_id: field },
	events: {
		outbound_click: {
			description: "Clicked",
			properties: { page_id: field, link_id: field, link_type: field },
		},
	},
});
const botPaths: (string | null)[] = [];
const oldId = randomBytes(16).toString("hex");
const secret = newIdentifySecret();
const address = "203.0.113.178";
const agent = BROWSER_USER_AGENT;
const when = new Date();
let site: Site,
	control: Site,
	plans: PgTrackingPlanStore,
	server: ReturnType<typeof createApp>,
	sink: ReturnType<typeof createEventBuffer>,
	key: Record<string, string>,
	owner: Record<string, string>;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		store = new PgEventStore(pool),
		keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool),
		revenue = new PgRevenueStore(pool);
	const common = {
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["profiles.test"],
	};
	site = await sites.create({
		...common,
		slug: "private",
		name: "Private",
		settings: {
			require_consent: true,
			respect_gpc: true,
			excluded_paths: ["/excluded"],
		},
	});
	control = await sites.create({
		...common,
		hostnames: ["other.test"],
		slug: "other",
		name: "Other",
		settings: { analytics_mode: "extended" },
	});
	plans = new PgTrackingPlanStore(pool);
	await plans.replace(site.id, plan);
	const cache = createTrackingPlans({ store: plans, logger });
	await cache.reload();
	owner = (await ownerSession(owners)).headers;
	key = (
		await testKey(keys, {
			siteId: site.id,
			scopes: ["read", "manage", "ingest", "revenue"],
		})
	).headers;
	const encryptionKey = testEncryptionKey();
	// Simulate a valid credential already held at ingress. Even a
	// cryptographically valid proof cannot enable identity in Privacy.
	await keys.setIdentifySecret(
		site.id,
		createSecretBox(encryptionKey).seal(secret, site.id),
		when,
	);
	sink = createEventBuffer({ store, logger });
	server = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			encryptionKey,
			sites,
			store,
			keys,
			owners,
			revenue,
			lateResolution: revenue,
			logger,
			sink,
			plans: cache,
			planStore: plans,
			botCounts: {
				note(_siteId, _bot, path) {
					botPaths.push(path);
				},
			},
			now: () => new Date(),
		}),
	);
});
afterAll(async () => {
	await sink?.drain();
});
async function api(
	path: string,
	body: unknown,
	headers = key,
	method = "POST",
) {
	return requestFromPeer(server, address, `/v1${path}`, {
		method,
		headers: { "content-type": "application/json", ...headers },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}
async function browser(
	params: object,
	which = site,
	extra: Record<string, string> = {},
) {
	const res = await requestFromPeer(server, address, "/api/event", {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": agent, ...extra },
		body: JSON.stringify({ site: which.siteKey, consent: true, ...params }),
	});
	expect(res.status).toBe(202);
	expect(await res.text()).toBe("");
}
async function ids(which: Site) {
	const res = await requestFromPeer(
		server,
		address,
		`/api/event?site=${which.siteKey}&consent=1`,
		{
			method: "GET",
			headers: { "user-agent": agent, origin: `https://${which.hostnames[0]}` },
		},
	);
	expect(res.status).toBe(200);
	return (
		(await res.json()) as {
			ids: { session_id: string; visitor_id: string } | null;
		}
	).ids;
}
const page = { type: "pageview", url: "https://profiles.test/fern" };
const click = {
	...page,
	type: "event",
	name: "outbound_click",
	properties: { page_id: "p_01", link_id: "l_02", link_type: "primary" },
};
async function stored() {
	await sink.flush();
	const { rows } = await scratch().pool.query(
		`select e.path,e.name,e.properties,encode(e.visitor_id,'hex') as visitor_id,e.session_id,s.source,s.referrer_host,s.utm_source
 from events e join sessions s on s.site_id=e.site_id and s.id=e.session_id where e.site_id=$1`,
		[site.id],
	);
	return rows;
}

it("keeps daily grouping and counts two public clicks without a checkout handoff", async () => {
	await browser({
		...page,
		url: `${page.url}?utm_source=${oldId}&gclid=${oldId}#${oldId}`,
		referrer: `https://www.google.com/?q=${oldId}`,
		properties: { page_id: "p_01" },
	});
	await browser(click);
	await browser(click);
	const rows = await stored();
	expect(rows).toHaveLength(3);
	expect(new Set(rows.map((r) => r.visitor_id)).size).toBe(1);
	expect(new Set(rows.map((r) => r.session_id)).size).toBe(1);
	expect(
		rows.filter((r) => r.name === "outbound_click").map((r) => r.properties),
	).toEqual([click.properties, click.properties]);
	expect(rows[0]).toMatchObject({
		path: "/fern",
		source: "Google",
		referrer_host: null,
		utm_source: null,
	});
	expect((await ids(site)) === null).toBe(true);
});

it("rejects unsafe page paths before bot counts, requests and sessions and still checks consent, GPC and exclusions", async () => {
	const before = await stored();
	await browser({ ...page, url: `https://profiles.test/${oldId}` });
	await browser({ ...page, url: "https://profiles.test/users/42" });
	await browser({ ...page, user_id: oldId });
	await browser({ ...page, visitor_id: oldId });
	await browser({ ...page, session_id: oldId });
	await browser({ ...page, persistent_id: oldId });
	await browser({ ...page, url: `https://profiles.test/${oldId}` }, site, {
		"user-agent": "Googlebot/2.1",
	});
	await browser({ ...page, consent: false }, site, {
		"user-agent": "Googlebot/2.1",
	});
	await browser(page, site, { "user-agent": "Googlebot/2.1" });
	expect(botPaths).toEqual(["/fern"]);
	await browser({ ...page, url: "https://profiles.test/excluded" });
	await browser({ ...page, consent: false });
	await browser(page, site, { "sec-gpc": "1" });
	const bad = await api("/page-requests", {
		site: site.siteKey,
		url: `https://profiles.test/${oldId}`,
		address,
		user_agent: agent,
		consent: true,
	});
	expect(bad.status).toBe(202);
	expect((await stored()).length).toBe(before.length);
});

it("drops the entire reported page for undeclared fields only in Privacy, without reflecting a key or value", async () => {
	const before = await stored();
	const request = {
		site: site.siteKey,
		url: "https://profiles.test/reported",
		address,
		user_agent: agent,
		consent: true,
	};
	for (const field of [
		"user_id",
		"session_id",
		"visitor_id",
		"properties",
		oldId,
	]) {
		const bad = await api("/page-requests", { ...request, [field]: oldId });
		expect(bad.status).toBe(202);
		expect
			.soft(await bad.json())
			.toEqual({ outcome: "dropped", reason: "invalid_event" });
	}
	expect.soft((await stored()).length).toBe(before.length);
	const valid = await api("/page-requests", request);
	expect(await valid.json()).toEqual({ outcome: "stored", reason: null });
	const old = await api(
		"/page-requests",
		{
			...request,
			site: control.siteKey,
			url: "https://other.test/reported",
			user_id: oldId,
		},
		owner,
	);
	expect(await old.json()).toEqual({ outcome: "stored", reason: null });
	await sink.flush();
	expect((await dumpDatabase(scratch())).includes(oldId)).toBe(false);
	expect(lines.join("").includes(oldId)).toBe(false);
});

it("uses the current declarations, including on a second process with stale or missing cached rules", async () => {
	const before = await stored();
	for (const event of [
		{ ...click, name: "not_declared" },
		{ ...click, properties: { email: oldId } },
		{ ...click, properties: { page_id: oldId } },
		{ ...click, properties: { link_id: 42 } },
		{ ...page, properties: { link_id: "l_01" } },
	])
		await browser(event);
	await plans.replace(site.id, normalizeTrackingPlan({}));
	try {
		await browser(click);
	} finally {
		await plans.replace(site.id, plan);
	}
	expect((await stored()).length).toBe(before.length);
	const badPlan = { page_properties: { user_id: field } };
	expect(
		(await api(`/sites/${site.id}/tracking-plan`, badPlan, key, "PUT")).status,
	).toBe(403);
});

it("keeps browser proof and queued sessions apart even with a preexisting secret", async () => {
	await browser(page);
	await browser({
		type: "identify",
		user_id: oldId,
		proof: identifyProof(secret, site.siteKey, oldId, when),
		traits: { tier: oldId },
	});
	await sink.flush();
	const result = await scratch().pool.query(
		"select count(*)::int as total from identity_links where site_id=$1",
		[site.id],
	);
	expect(result.rows[0].total).toBe(0);
});

it("refuses direct account writes for a key and the owner, including a mixed batch", async () => {
	const event = {
		type: "event",
		site: site.siteKey,
		name: "outbound_click",
		user_id: oldId,
		idempotency_key: "one",
	};
	for (const headers of [key, owner]) {
		expect
			.soft(
				(
					await api(
						"/identify",
						{
							site: site.siteKey,
							address,
							user_agent: agent,
							user_id: oldId,
							traits: { tier: oldId },
						},
						headers,
					)
				).status,
			)
			.toBe(403);
		expect
			.soft((await api("/events", { events: [event] }, headers)).status)
			.toBe(403);
		expect
			.soft(
				(await api(`/sites/${site.id}/identify-secret`, undefined, headers))
					.status,
			)
			.toBe(403);
	}
	expect
		.soft(
			(
				await api(
					"/events",
					{ events: [{ ...event, site: control.siteKey }, event] },
					owner,
				)
			).status,
		)
		.toBe(403);
});

it("refuses Stripe credentials, connection details, resolution and status", async () => {
	const base = `/sites/${site.id}`;
	for (const headers of [key, owner]) {
		expect
			.soft((await api(`${base}/stripe`, undefined, headers, "GET")).status)
			.toBe(403);
		expect
			.soft(
				(
					await api(
						`${base}/stripe/test`,
						{
							endpoint_id: "we_AAA",
							event_types: ["checkout.session.completed"],
							signing_secret: newSigningSecret(),
						},
						headers,
						"PUT",
					)
				).status,
			)
			.toBe(403);
		expect
			.soft(
				(await api(`${base}/revenue/states`, undefined, headers, "GET")).status,
			)
			.toBe(403);
		expect
			.soft(
				(await api(`${base}/revenue/recompute`, { confirm: true }, headers))
					.status,
			)
			.toBe(403);
	}
});

it("refuses retry and checkout linking, but still attributes an Extended purchase", async () => {
	const payment = {
		provider: "stripe",
		provider_object_id: "in_mode",
		type: "payment",
		amount_minor: 1100,
		currency: "USD",
		livemode: true,
		occurred_at: when.toISOString(),
		user_id: oldId,
	};
	await browser(page);
	const first = (await stored())[0];
	const body = {
		...payment,
		site: site.siteKey,
		visitor_id: first.visitor_id,
		session_id: first.session_id,
	};
	for (const headers of [key, owner])
		for (const livemode of [true, false]) {
			expect
				.soft((await api("/revenue", { ...body, livemode }, headers)).status)
				.toBe(403);
		}
	await browser({ type: "pageview", url: "https://other.test/pay" }, control);
	await sink.flush();
	const checkout = await ids(control);
	expect(checkout !== null).toBe(true);
	const paid = await api(
		"/revenue",
		{
			...payment,
			site: control.siteKey,
			user_id: "extended_control",
			occurred_at: new Date().toISOString(),
			...checkout,
		},
		owner,
	);
	expect(paid.status).toBe(200);
	const { rows } = await scratch().pool.query(
		"select site_id,attribution_state from revenue_events where provider_object_id='in_mode'",
	);
	expect(rows).toEqual([
		{ site_id: control.id, attribution_state: "attributed" },
	]);
});

it("keeps planted identity fields and private URLs out of the database and logs", async () => {
	await sink.flush();
	expect((await dumpDatabase(scratch())).includes(oldId)).toBe(false);
	expect(lines.join("").includes(oldId)).toBe(false);
});
