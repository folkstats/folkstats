import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { run as cli } from "@folkstats/cli";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { PgJobStore } from "../jobs/pg-job-store.js";
import { createJobRunner } from "../jobs/runner.js";
import { emailJob, saleNotificationsJob } from "../jobs/schedules.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { actorHasher } from "../store/pg-objections.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { fakeMolted } from "../testing/fake-molted.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgSaleNotifications } from "./sales.js";
import { PgEmailSetup } from "./setup.js";

const scratch = useScratchDatabase();
const root = "https://metrics.test";
let email: PgEmailSetup,
	store: PgEventStore,
	money: PgRevenueStore,
	site: string,
	fake: Awaited<ReturnType<typeof fakeMolted>>,
	recipient: string,
	now: Date;
const create = async () => {
	const slug = `sale-${randomUUID().slice(0, 8)}`;
	return (
		await new PgSiteStore(scratch().pool).create({
			slug,
			name: slug,
			timeZone: "America/New_York",
			baseCurrency: "USD",
			hostnames: [`${slug}.test`],
			settings: { analytics_mode: "extended" },
		})
	).id;
};
const setup = async () => {
	const result = await email.setup({
		site_id: site,
		run_id: randomUUID(),
		to: `operator-${randomUUID()}@mail.example.edu`,
		api_key: fake.apiKey,
	});
	expect(result.state).toBe("accepted");
	return result.recipient_id ?? "";
};
beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	store = new PgEventStore(pool);
	money = new PgRevenueStore(pool);
});
beforeEach(async () => {
	const pool = scratch().pool;
	await pool.query("truncate email_outbox,email_sender");
	await pool.query("update sites set settings=settings-'email'");
	now = new Date("2026-03-08T03:30:00Z");
	site = await create();
	fake = await fakeMolted();
	email = new PgEmailSetup(
		pool,
		createSecretBox(testEncryptionKey()),
		fake.baseUrl,
		{ store, publicUrl: root, clock: () => now },
	);
	recipient = await setup();
	fake.sends.length = 0;
});
afterEach(() => fake.close());
const configure = (
	sales = "first",
	sales_test = false,
	sale = 10,
	recipients = [recipient],
) =>
	scratch().pool.query(
		"update sites set settings=jsonb_set(settings,'{email}',$2::jsonb) where id=$1",
		[
			site,
			JSON.stringify({ sales, sales_test, recipients, daily_caps: { sale } }),
		],
	);
const pay = async (
	customer: string | null,
	live = true,
	type: "payment" | "renewal" = "payment",
	user: string | null = null,
) => {
	const id = randomUUID();
	await money.record({
		siteId: site,
		provider: "manual",
		providerObjectId: id,
		type,
		paymentObjectId: null,
		occurredAt: now,
		receivedAt: now,
		amountMinor: 1250,
		currency: "USD",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: live,
		customerRef: customer,
		userId: user,
		productRef: "pro_annual",
		subscriptionRef: null,
	});
	now = new Date(+now + 1000);
	return id;
};
const run = async () => {
	await email.sales?.run();
	await email.outbox.run();
};
const payload = (n = 0) => fake.sends[n]?.payload;
const footer = "Sent by Folkstats through Molted Email.";
function checkFooter(text: string | undefined) {
	expect(text?.split("\n").at(-1)).toBe(footer);
	expect(text?.match(/Molted Email/g)).toHaveLength(1);
}
it("reduces hostile landing paths, referrers and events to a path and hostname in plain text", async () => {
	await configure();
	const actor = randomUUID(),
		id = randomUUID(),
		v = Buffer.alloc(16, 3),
		trap = `trap${randomUUID().slice(0, 8)}`;
	const pool = scratch().pool;
	await pool.query(
		"insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,events,pageviews,duration_seconds,bounce,referrer_host) values($1,$2,$3,$4,$4,1,1,0,true,'news.test')",
		[id, site, v, new Date(+now - 120000)],
	);
	await pool.query(
		"insert into events(site_id,session_id,visitor_id,received_at,type,properties) values($1,$2,$3,$4,'pageview',$5)",
		[site, id, v, now, JSON.stringify({ text: trap })],
	);
	await pool.query(
		"insert into identity_links(session_id,site_id,visitor_id,user_id,linked_at,proof) values($1,$2,$3,$4,$5,'backend')",
		[id, site, v, actor, now],
	);
	const ref = await pay("customer", true, "payment", actor);
	await pool.query(
		"update revenue_events set first_session_id=$2,last_session_id=$2,first_channel='referral',first_source=$3,last_channel='paid',last_source=$4,first_landing_page=$5,attribution_state='attributed',attribution_basis='user',attributed_at=now() where provider_object_id=$1",
		[
			ref,
			id,
			`https://news.test/private?${trap}`,
			`${trap}<script>`,
			`/pricing?${trap}#private`,
		],
	);
	await run();
	expect(fake.sends.length).toBe(1);
	const item = payload();
	expect(item?.html).toBeUndefined();
	checkFooter(item?.text);
	for (const allowed of [
		"12.50 USD",
		"pro_annual",
		"news.test",
		"Last touch paid",
		"/pricing",
		"120 seconds",
		"Sessions 1",
	])
		expect(item?.text.includes(allowed)).toBe(true);
	for (const value of [
		trap,
		"<script>",
		"?",
		"#private",
		actor,
		id,
		ref,
		"customer",
	])
		expect(item?.text.includes(value)).toBe(false);
});
it("never includes a customer address or actor in the subject, body or opaque owner link", async () => {
	await configure();
	const actor = `${randomUUID()}@mail.example.edu`;
	await pay("sample", true, "payment", actor);
	await run();
	expect(fake.sends.length).toBe(1);
	const body = JSON.stringify(payload());
	expect(body.includes(actor)).toBe(false);
	expect(body.includes("@")).toBe(false);
	const url = payload()?.text.match(
		/https:\/\/metrics\.test\/v1\/email\/sales\/[a-f0-9-]{36}/,
	)?.[0];
	expect(!!url).toBe(true);
	const { app, headers, read } = await api();
	const path = (url ?? "").slice(root.length);
	expect(
		(await requestFromPeer(app, "127.0.0.1", path, { headers: read })).status,
	).toBe(403);
	const result = await requestFromPeer(app, "127.0.0.1", path, { headers });
	expect(result.status).toBe(303);
	expect(
		result.headers.get("location")?.includes(encodeURIComponent(actor)),
	).toBe(true);
	await scratch().pool.query(
		"update revenue_events set user_id=null where site_id=$1",
		[site],
	);
	expect(
		(await requestFromPeer(app, "127.0.0.1", path, { headers })).status,
	).toBe(404);
});
it("limits individuals per local day and combines all excess into one summary on rollover", async () => {
	await configure("every", false, 2);
	for (let i = 0; i < 5; i++) await pay("same");
	await run();
	await run();
	expect(fake.sends.length).toBe(2);
	now = new Date("2026-03-08T05:01:00Z");
	await run();
	await run();
	expect(fake.sends.length).toBe(3);
	checkFooter(payload(2)?.text);
	expect(payload(2)?.text).toContain("Additional live sales 3");
	expect(payload(2)?.text).not.toContain("https");
});
it("announces unresolved money once, without resending after late attribution", async () => {
	await configure();
	const id = await pay("sample");
	await run();
	expect(payload()?.text).toContain("source not known yet");
	await scratch().pool.query(
		"update revenue_events set first_channel='direct',last_channel='direct',attribution_state='attributed',attribution_basis='user',attributed_at=now() where provider_object_id=$1",
		[id],
	);
	await run();
	expect(fake.sends.length).toBe(1);
});
it("keeps test money off by default and marks it explicitly after opt-in", async () => {
	await configure();
	await pay("one", false);
	await run();
	expect(fake.sends.length).toBe(0);
	await configure("first", true);
	await pay("two", false);
	await run();
	expect(fake.sends.length).toBe(1);
	expect(payload()?.subject).toContain("Test");
});
it("never backfills old sales and omits renewals and repeated buyers in first mode", async () => {
	await pay("history");
	await configure();
	await pay("history");
	await pay("renewing", true, "renewal");
	await pay("new");
	await pay("new");
	await run();
	expect(fake.sends.length).toBe(1);
	await configure("every");
	await pay("new", true, "renewal");
	await run();
	expect(fake.sends.length).toBe(2);
});
it("cancels a held test notification on opt-out and never forwards another recipient's backlog", async () => {
	const second = await setup();
	fake.sends.length = 0;
	await configure("every", true);
	fake.controls.remaining = 1;
	await pay("one", false);
	await run();
	expect(
		(await email.outbox.health()).some(
			(r) => r.kind === "sale" && r.state === "budget_low",
		),
	).toBe(true);
	await configure("every", false);
	now = new Date(+now + 70000);
	fake.controls.remaining = 30;
	await run();
	expect(fake.sends.length).toBe(0);
	await pay("two");
	await configure("every", false, 10, [second]);
	await run();
	expect(fake.sends.length).toBe(0);
});
async function api() {
	const { pool } = scratch();
	const keys = new PgKeyStore(pool),
		owners = new PgOwnerStore(pool);
	const { headers } = await ownerSession(owners);
	const credential = await testKey(keys, { scopes: ["read"], siteId: site });
	const read = credential.headers;
	const app = createApp(
		testOptions({
			owners,
			keys,
			store,
			sites: new PgSiteStore(pool),
			dashboardOrigin: "http://127.0.0.1:9",
			email,
		}),
	);
	return { app, headers, read, key: credential.key };
}
it("previews one reduced test sale with read scope without sending or returning a link", async () => {
	await configure("every", true);
	await pay("example", false);
	const { app, read } = await api();
	const result = await requestFromPeer(
		app,
		"127.0.0.1",
		`/v1/sites/${site}/email/preview-sale?mode=test`,
		{ headers: read },
	);
	expect(result.status).toBe(200);
	const answer = (await result.json()) as { subject: string; text: string };
	expect(answer.subject).toContain("Test");
	expect(answer.text).not.toContain("https");
	expect(fake.sends.length).toBe(0);
	checkFooter(answer.text);
	await run();
	expect(payload()).toEqual(answer);
});
it("carries summaries across days without multiplying counts when the cap is smaller than the recipient list", async () => {
	const second = await setup();
	const secondInbox = fake.sends[0]?.recipientEmail;
	fake.sends.length = 0;
	await configure("every", true, 1, [recipient, second]);
	await pay("one");
	await pay("two", false);
	await pay("three");
	await Promise.all([email.sales.run(), email.sales.run()]);
	await run();
	expect(fake.sends.length).toBe(1);
	expect(fake.sends[0]?.recipientEmail === secondInbox).toBe(false);
	for (const day of ["2026-03-08T05:10:00Z", "2026-03-09T04:10:00Z"]) {
		now = new Date(day);
		await run();
		await run();
	}
	expect(fake.sends.length).toBe(3);
	for (const item of fake.sends.slice(1)) {
		expect(item.payload.subject).toContain("test");
		expect(item.payload.text).toBe(
			"Additional live sales " +
				(item.recipientEmail === secondInbox ? 2 : 1) +
				`\nAdditional test sales 1\n\n${footer}`,
		);
	}
	expect(new Set(fake.sends.slice(1).map((s) => s.recipientEmail)).size).toBe(
		2,
	);
});
it("cancels a held linked snapshot after unlink or permission reversal and skips an unknown first customer", async () => {
	await configure();
	await pay(null);
	await pay(null, true, "payment", "original");
	await email.sales.run();
	expect(
		(
			await scratch().pool.query(
				"select count(*)::int as n from email_outbox where kind='sale'",
			)
		).rows[0].n,
	).toBe(1);
	await scratch().pool.query(
		"update revenue_events set user_id=null where site_id=$1",
		[site],
	);
	await run();
	expect(fake.sends.length).toBe(0);
	await pay("next");
	await email.sales.run();
	await configure("off");
	await configure();
	await run();
	expect(fake.sends.length).toBe(0);
});
it("omits a destination if the deployment has no public HTTPS origin", async () => {
	await configure();
	await pay("one", true, "payment", "known");
	const sales = new PgSaleNotifications(
		scratch().pool,
		email.outbox,
		(siteId) => email.recipients(siteId, "sale"),
		{ store, clock: () => now },
	);
	await sales.run();
	await email.outbox.run();
	expect(payload()?.text).not.toContain("Timeline");
});
it("projects visitor text out of CLI output unless requested and never sends from preview", async () => {
	await configure("every", true);
	const ref = await pay("preview", false);
	await scratch().pool.query(
		"update revenue_events set first_channel='referral',last_channel='direct',first_source='campaign.invalid',first_landing_page='/pricing',attribution_state='attributed',attribution_basis='user',attributed_at=now() where provider_object_id=$1",
		[ref],
	);
	const { app, key } = await api();
	const server = await serveApp(app);
	try {
		for (const include of [false, true]) {
			const output: string[] = [];
			const code = await cli(
				[
					"email",
					"preview-sale",
					site,
					"--test",
					"--json",
					...(include ? ["--include-untrusted"] : []),
				],
				{
					env: {
						METRICS_URL: `http://127.0.0.1:${server.port}`,
						METRICS_API_KEY: key,
					},
					out: (t) => output.push(t),
					err: (t) => output.push(t),
				},
			);
			expect(code).toBe(0);
			const preview = JSON.parse(output.join(""));
			expect(preview.subject).toBe("Test payment");
			expect(preview.text).toContain("12.50 USD");
			checkFooter(preview.text);
			for (const value of ["First touch referral", "/pricing"])
				expect(preview.text.includes(value)).toBe(include);
		}
		expect(fake.sends.length).toBe(0);
	} finally {
		await server.close();
	}
});
it("records a failed preparation in job health and retries atomically while the outbox still runs", async () => {
	const { pool } = scratch();
	await configure("every");
	await pay("one");
	await email.sales.run();
	await pay("two");
	await pool.query(
		"alter table revenue_events add constraint simulated_failure check (not sale_staged) not valid",
	);
	const runner = createJobRunner({
		store: new PgJobStore(pool),
		jobs: [saleNotificationsJob(email.sales), emailJob(email.outbox)],
		logger: captureLogger().logger,
		now: () => now,
	});
	try {
		await runner.tick();
		const job = (
			await pool.query(
				"select last_failure_at from jobs where name='sale_notifications'",
			)
		).rows[0];
		expect(job.last_failure_at).toBeInstanceOf(Date);
		expect(fake.sends.length).toBe(1);
		expect(
			(
				await pool.query(
					"select count(*)::int as n from revenue_events where site_id=$1 and not sale_staged",
					[site],
				)
			).rows[0].n,
		).toBe(1);
	} finally {
		await pool.query(
			"alter table revenue_events drop constraint simulated_failure",
		);
	}
	await run();
	await run();
	expect(fake.sends.length).toBe(2);
});
it("denies previews across sites, without read scope and on Privacy sites", async () => {
	const { app, read, headers } = await api();
	const pool = scratch().pool;
	const keys = new PgKeyStore(pool);
	const manage = (await testKey(keys, { siteId: site, scopes: ["manage"] }))
		.headers;
	const privacy = await new PgSiteStore(pool).create({
		name: "Private",
		slug: "private-notifications",
		hostnames: ["private-notifications.test"],
		settings: { analytics_mode: "privacy" },
		baseCurrency: "USD",
		timeZone: "UTC",
	});
	const original = site;
	site = await create();
	await pay("belongs_elsewhere");
	for (const [id, credential, expected] of [
		[site, read, 404],
		[original, manage, 403],
		[privacy.id, headers, 403],
	] as const) {
		const answer = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${id}/email/preview-sale`,
			{ headers: credential },
		);
		expect(answer.status).toBe(expected);
	}
});
it("withholds private and excluded landing paths and never mistakes campaign text for a referrer", async () => {
	const pool = scratch().pool;
	await configure("every");
	await pool.query(
		"update sites set settings=jsonb_set(settings,'{excluded_paths}','[\"/internal/*\"]') where id=$1",
		[site],
	);
	for (const path of [
		"/customers/alice",
		"/internal/status",
		"/reset/private-link",
	]) {
		const ref = await pay("buyer");
		await pool.query(
			"update revenue_events set first_channel='referral',first_source='campaign.invalid',last_channel='paid',last_source='offer.invalid',first_landing_page=$2,attribution_state='attributed',attribution_basis='user',attributed_at=now() where provider_object_id=$1",
			[ref, path],
		);
		const preview = await email.sales.preview(site, true);
		expect(preview?.text.includes(".invalid")).toBe(false);
		expect(preview?.text.includes(path)).toBe(false);
	}
	await run();
	expect(fake.sends.length).toBe(3);
	for (const send of fake.sends) {
		expect(send.payload.text).toContain("Landing page unavailable");
		expect(send.payload.text).not.toContain(".invalid");
	}
});
it("expires held sale snapshots when an exclusion changes", async () => {
	await configure();
	const ref = await pay("buyer", true, "payment", "linked");
	const pool = scratch().pool;
	await pool.query(
		"update revenue_events set first_channel='direct',last_channel='direct',first_landing_page='/special',attribution_state='attributed',attribution_basis='user',attributed_at=now() where provider_object_id=$1",
		[ref],
	);
	await email.sales.run();
	await pool.query(
		"update sites set settings=jsonb_set(settings,'{excluded_paths}','[\"/special\"]') where id=$1",
		[site],
	);
	await run();
	expect(fake.sends.length).toBe(0);
});
it("withholds a queued snapshot and timeline after accounting is unlinked", async () => {
	await configure();
	await pay("prior", true, "payment", "retired");
	await email.sales.run();
	const db = scratch().pool;
	const token = (
		await db.query("select sale_token from revenue_events where site_id=$1", [
			site,
		])
	).rows[0].sale_token;
	expect(token).toBeTruthy();
	expect(await email.sales.timeline(token)).toBeTruthy();
	// A retained accounting row might still hold legacy actor fields. The
	// explicit unlink takes precedence even if these fields are repopulated.
	await db.query(
		"update revenue_events set actor_unlinked=true where site_id=$1",
		[site],
	);
	expect.soft(await email.sales.timeline(token)).toBeNull();
	await email.outbox.run();
	expect(fake.sends.length).toBe(0);
});
it("omits stored attribution from a preview and a new notice after unlink", async () => {
	await configure("every");
	await pay("former", true, "payment", "deleted");
	await scratch().pool.query(
		"update revenue_events set actor_unlinked=true,user_id=null,first_landing_page='/private-example',first_channel='referral',last_channel='paid',attribution_state='attributed',attribution_basis='user',attributed_at=now() where site_id=$1",
		[site],
	);
	const preview = await email.sales.preview(site, true);
	await run();
	for (const mail of [preview, payload()]) {
		expect(mail?.text).toContain("Amount 12.50 USD");
		expect.soft(mail?.text).not.toMatch(/touch|Landing page|Timeline|Sessions/);
	}
});

it("deletion keeps the amount but blocks a queued notification and its owner link", async () => {
	await configure();
	const user = randomUUID();
	const ref = await pay("customer", true, "payment", user);
	await email.sales.run();
	const db = scratch().pool;
	const token = (
		await db.query(
			"select sale_token from revenue_events where provider_object_id=$1",
			[ref],
		)
	).rows[0].sale_token;
	expect(token).toBeTruthy();
	expect(await email.sales.timeline(token)).toBeTruthy();
	store.configureObjections(actorHasher(testEncryptionKey()));
	await store.actOnActor({
		siteId: site,
		type: "user",
		actor: user,
		keyId: null,
		action: "delete",
	});
	const row = (
		await db.query(
			"select actor_unlinked,amount_minor::int,user_id from revenue_events where provider_object_id=$1",
			[ref],
		)
	).rows[0];
	expect(row).toEqual({
		actor_unlinked: true,
		amount_minor: 1250,
		user_id: null,
	});
	expect(await email.sales.timeline(token)).toBeNull();
	await email.outbox.run();
	expect(fake.sends.length).toBe(0);
});
