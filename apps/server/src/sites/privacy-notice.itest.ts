import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { emailGrantRevision, emailSettingsSchema } from "@folkstats/core";
import { expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { noticeSchema } from "./privacy-notice.js";

const scratch = useScratchDatabase();
it("reads bounded evidence for only this site, distinguishing historical links from fresh signals (#407)", async () => {
	const pool = scratch().pool;
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const now = new Date("2026-12-10T12:00:00Z");
	const store = new PgEventStore(pool);
	const app = createApp(
		testOptions({
			owners,
			sites,
			store,
			now: () => now,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const make = (slug: string) =>
		sites.create({
			name: "never-echo",
			slug,
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {
				analytics_mode: "extended",
				identity_mode: "persistent",
				require_consent: true,
				stale_after_minutes: 60,
			},
		});
	const a = await make("alpha");
	const b = await make("beta");
	const shop = await sites.create({
		name: "never-echo",
		slug: "shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "privacy" },
	});
	const session = randomUUID();
	const visitor = randomBytes(16);
	const planted = "hostile@example.invalid";
	await pool.query(
		"insert into site_latest_events (site_id,origin,at) values ($1,'browser',$2),($1,'server',$3),($1,'request',$2)",
		[a.id, now, new Date(now.getTime() - 7200000)],
	);
	await pool.query(
		"insert into ingest_drops(site_id,day,reason,count) values ($1,'2026-12-09','consent_missing',3)",
		[a.id],
	);
	await pool.query(
		"insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,pageviews,events,duration_seconds,bounce) values ($1,$2,$3,$4,$4,1,1,0,true)",
		[session, a.id, visitor, now],
	);
	await pool.query(
		"insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values ($1,$2,$3,$4,$5,'backend')",
		[session, a.id, visitor, planted, now],
	);
	await pool.query(
		`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id,session_id) values ($1,'example','never-echo','payment',$2,$2,500,'USD',true,$3,$4)`,
		[a.id, now, planted, session],
	);
	await pool.query(
		"insert into persistent_visitors(site_id,generation,credential_hash,visitor_id,expires_at) values ($1,$2,$3,$4,$5)",
		[
			a.id,
			a.identityGeneration,
			randomBytes(32),
			visitor,
			new Date(now.getTime() + 60000),
		],
	);
	const read = async (id: string) => {
		const response = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${id}/privacy-notice`,
			{
				method: "POST",
				headers: { ...owner.headers, "content-type": "application/json" },
				body: "{}",
			},
		);
		expect(response.status).toBe(200);
		const data = noticeSchema.parse(await response.json());
		const text = JSON.stringify(data);
		for (const hidden of [
			session,
			planted,
			"never-echo",
			visitor.toString("hex"),
			a.identityGeneration,
		])
			expect(text).not.toContain(hidden);
		return data;
	};
	await pool.query(
		"insert into history_datasets (site_id,source,api,zone,first_day,last_day,cutoff,plan,base_generation) values ($1,'never-echo','v2','UTC','2026-12-01','2026-12-02','2026-12-03',repeat('1',64),0)",
		[shop.id],
	);
	const before = await read(shop.id);
	expect(before.evidence.stored_import).toBe("not_seen");
	expect(before.live.long).not.toContain("holds imported");
	expect(before.live.capabilities.daily_sales).toBe(true);
	expect(before.evidence.daily_sales).toBe("not_seen");
	expect(before.live.short).not.toContain("daily sales");
	await pool.query(
		"insert into daily_sales (site_id,day,currency,time_zone,revision,sales,refunds,gross_minor,refunded_minor) values ($1,'2026-12-09','USD','UTC',1,0,0,0,0)",
		[shop.id],
	);
	const sales = await read(shop.id);
	expect(sales.evidence.daily_sales).toBe("seen");
	expect(sales.live.short).toContain("daily sales");
	expect(sales.live.long).toContain("totals");
	expect(sales.live.short).not.toContain("purchases");
	await pool.query(
		"insert into user_traits(site_id,user_id,key,value,source,updated_at) values ($1,$2,'never-echo',$2,'backend',$3)",
		[a.id, planted, now],
	);
	const live = await read(a.id);
	expect(live.live.long).toContain("before consent");
	expect(live.live.long).toContain("waiting option");
	expect(live.live.capabilities.daily_sales).toBe(false);
	expect(live.evidence.daily_sales).toBe("not_seen");
	expect(live.evidence.stored_traits).toBe("seen");
	expect(live.live.long).toContain("retained account traits");
	expect(live.live.review.join(" ")).toContain("email");
	expect(live.evidence).toMatchObject({
		browser: "recent",
		backend_events: "stale",
		page_requests: "recent",
		account_links: "seen",
		payments: "seen",
		payment_links: "seen",
		consent_missing: "seen",
		cookie_issued: "seen",
	});
	expect(live.live.short).toMatch(/purchases/);
	expect(live.live.long).toMatch(/checkout/);
	expect(live.live.review.join(" ")).toContain("consent_missing");
	const other = await read(b.id);
	expect(other.evidence).toMatchObject({
		browser: "not_seen",
		backend_events: "not_seen",
		page_requests: "not_seen",
		account_links: "not_seen",
		payments: "not_seen",
		payment_links: "not_seen",
		cookie_issued: "not_seen",
	});
	expect(other.live.short).not.toContain("purchases");
	expect(other.evidence.stored_traits).toBe("not_seen");
	await pool.query(
		"insert into stripe_webhook_secrets (site_id,livemode,ciphertext,nonce,tag,key_version) values ($1,true,$2,$3,$4,1)",
		[b.id, randomBytes(8), randomBytes(12), randomBytes(16)],
	);
	const connected = await read(b.id);
	expect(connected.evidence.stripe_configured).toBe("seen");
	expect(connected.evidence.payments).toBe("not_seen");
	expect(connected.live.long).toContain("If our Stripe checkout is in use");
	expect(connected.live.long).not.toContain("We keep payment amounts");
	expect(connected.live.short).toContain("If we receive");
	await pool.query(
		"update persistent_visitors set expires_at=$1 where site_id=$2",
		[now, a.id],
	);
	expect((await read(a.id)).evidence.cookie_issued).toBe("not_seen");
});

it("records only explicit, authorized reviews of current facts under the site lock (#411)", async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	const owners = fakeOwnerStore(),
		owner = await ownerSession(owners),
		keys = fakeKeyStore();
	const app = createApp(
		testOptions({
			owners,
			sites,
			keys,
			store: new PgEventStore(pool),
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const make = (slug: string) =>
		sites.create({
			slug,
			name: "Studio",
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { analytics_mode: "extended" },
		});
	const a = await make("review-a"),
		b = await make("review-b");
	const call = (
		id: string,
		path: string,
		body: unknown,
		headers: Record<string, string> = owner.headers,
	) =>
		requestFromPeer(app, "127.0.0.1", `/v1/sites/${id}/privacy-${path}`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const read = async (id = a.id, body = {}) =>
		noticeSchema.parse(await (await call(id, "notice", body)).json());
	const mark = (
		revision: string | null,
		headers?: Record<string, string>,
		id = a.id,
	) => call(id, "review", { revision }, headers);
	const first = (await read()).review;
	expect(first).toMatchObject({
		state: "never",
		reviewed_at: null,
		revision: expect.any(String),
	});
	const preview = await read(a.id, {
		preview: {
			slug: a.slug,
			settings: { traits: true, search_console: "daily", plan_events: true },
		},
	});
	expect(preview.review).toEqual(first);
	expect(preview.proposal?.changes).toEqual(
		expect.arrayContaining([
			"Account identification and traits",
			"Google Search Console access",
			"Declared events and properties",
		]),
	);
	for (const scopes of [["read"], ["manage"]] as const) {
		const key = await testKey(keys, { siteId: a.id, scopes: [...scopes] });
		expect((await mark(first.revision, key.headers)).status).toBe(403);
	}
	const manager = await testKey(keys, {
		siteId: a.id,
		scopes: ["read", "manage"],
	});
	expect((await mark(first.revision, manager.headers, b.id)).status).toBe(404);
	expect((await mark(first.revision, undefined, b.id)).status).toBe(409);
	expect((await read(b.id)).review.state).toBe("never");
	expect((await read()).review).toEqual(first);
	expect((await mark(first.revision, manager.headers)).status).toBe(200);
	const saved = (await read()).review;
	expect(saved).toMatchObject({
		state: "current",
		reviewed_at: expect.any(String),
		changes: [],
	});
	await sites.update(a.id, {
		name: "Different",
		settings: { stale_after_minutes: 5, strict: false },
	});
	await sites.update(a.id, {
		settings: { strict: false, stale_after_minutes: 5 },
	});
	await pool.query(
		"insert into site_latest_events(site_id,origin,at) values ($1,'browser',now())",
		[a.id],
	);
	expect((await read()).review).toEqual(saved);
	await pool.query(
		"insert into site_identify_secrets (site_id,ciphertext,nonce,tag,key_version,rotated_at) values ($1,$2,$3,$4,1,now())",
		[a.id, randomBytes(8), randomBytes(12), randomBytes(16)],
	);
	expect((await read()).evidence.identify_configured).toBe("seen");
	expect((await read(b.id)).evidence.identify_configured).toBe("not_seen");
	const changed = (await read()).review;
	expect(changed).toMatchObject({
		state: "changed",
		reviewed_at: saved.reviewed_at,
		changes: ["Account identification and traits"],
	});
	expect((await mark(first.revision)).status).toBe(409);
	expect((await read()).review).toEqual(changed);
	expect((await mark(changed.revision)).status).toBe(200);
	const writer = await pool.connect();
	try {
		await writer.query("begin");
		await writer.query(
			`update sites set settings=settings||'{"respect_gpc":false}'::jsonb where id=$1`,
			[a.id],
		);
		const pending = mark(changed.revision);
		await expect
			.poll(
				async () =>
					(
						await writer.query(
							"select exists(select from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
						)
					).rows[0].blocked,
			)
			.toBe(true);
		await writer.query("commit");
		expect((await pending).status).toBe(409);
		expect((await read()).review).toMatchObject({
			state: "changed",
			changes: ["Global Privacy Control"],
		});
	} finally {
		await writer.query("rollback");
		writer.release();
	}
	// A grant can change without turning off email. The read and the
	// locked acknowledgement must project exactly the same private facts.
	const left = randomUUID(),
		right = randomUUID(),
		other = randomUUID();
	const grant = emailSettingsSchema.parse({
		digest: true,
		recipients: [left, right],
	});
	const put = (email: typeof grant) =>
		sites.update(b.id, { settings: { email } });
	await put(grant);
	const before = (await read(b.id)).review;
	expect((await mark(before.revision, undefined, b.id)).status).toBe(200);
	const reviewed = (await read(b.id)).review;
	expect(reviewed.state).toBe("current");
	await put({ ...grant, recipients: [right, left] });
	expect((await read(b.id)).review).toEqual(reviewed);
	const updated = { ...grant, recipients: [other, left] };
	const project = async (email: typeof grant) =>
		read(b.id, {
			preview: {
				slug: b.slug,
				delivery_revision: emailGrantRevision(b.id, email),
				settings: { email_delivery: true },
			},
		});
	expect((await project(grant)).proposal?.changes).toEqual([]);
	const candidate = await project(updated);
	expect(candidate.review).toEqual(reviewed);
	expect(candidate.proposal?.changes).toEqual(["Report recipients"]);
	await put(updated);
	const modified = await read(b.id);
	expect(modified.review).toMatchObject({
		state: "changed",
		reviewed_at: reviewed.reviewed_at,
		changes: ["Report recipients"],
	});
	expect((await mark(before.revision, undefined, b.id)).status).toBe(409);
	const stored = await pool.query(
		"select facts from privacy_reviews where site_id=$1",
		[b.id],
	);
	for (const value of [
		left,
		right,
		other,
		emailGrantRevision(b.id, grant),
		emailGrantRevision(b.id, updated),
	]) {
		if (!value) throw Error();
		expect(JSON.stringify([modified, candidate, stored.rows])).not.toContain(
			value,
		);
	}
	await put({ ...grant, silence: true });
	expect((await read(b.id)).review.changes).toEqual(["Report recipients"]);
	await put(grant);
	expect((await read(b.id)).review).toEqual(reviewed);
	await pool.query(
		"update sites set settings=jsonb_set(settings,'{retention_months}','12') where id=$1",
		[b.id],
	);
	expect((await read(b.id)).review.changes).toEqual([
		"How long analytics records are kept",
	]);
	// A site carried over from before retention has no stored window.
	await pool.query(
		"update sites set settings=settings-'retention_months' where id=$1",
		[b.id],
	);
	const undecided = await read(b.id);
	expect(undecided.live.settings.retention_months).toBeNull();
	expect(undecided.live.capabilities.purge).toBe(false);
	expect(undecided.review.changes).toEqual([
		"How long analytics records are kept",
	]);
	expect((await mark(undecided.review.revision, undefined, b.id)).status).toBe(
		200,
	);
	const pendingReview = (await read(b.id)).review;
	expect(pendingReview.state).toBe("current");
	await sites.update(b.id, { settings: { retention_months: 24 } });
	const active = await read(b.id);
	expect(active.live.settings.retention_months).toBe(24);
	expect(active.live.capabilities.purge).toBe(true);
	expect(active.review).toMatchObject({
		state: "changed",
		reviewed_at: pendingReview.reviewed_at,
		changes: ["How long analytics records are kept"],
	});
	expect((await mark(pendingReview.revision, undefined, b.id)).status).toBe(
		409,
	);
	const latest = (await read()).review;
	await pool.query(
		`update privacy_reviews set facts='{"template":"invalid"}'::jsonb where site_id=$1`,
		[a.id],
	);
	expect((await read()).review).toMatchObject({
		state: "unavailable",
		revision: null,
	});
	expect((await mark(latest.revision)).status).toBe(409);
});
