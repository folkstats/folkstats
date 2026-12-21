import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { run } from "@folkstats/cli";
import {
	emailSettingsSchema,
	normalizeFunnel,
	normalizeTrackingPlan,
} from "@folkstats/core";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { hostileValue } from "../demo/hostile.js";
import { isShowcase } from "../demo/money.js";
import { planSites } from "../demo/plan.js";
import { scaleForTarget } from "../demo/scale.js";
import { seedDemo } from "../demo/seed.js";
import { replaceDailySales } from "../store/daily-sales.js";
import { changeMarker } from "../store/markers.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgFunnelStore } from "../store/pg-funnel-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgRevenueStore } from "../store/pg-revenue-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import type { Site } from "../store/site-store.js";
import {
	fakeOwnerStore,
	ownerSession,
	requestFromPeer,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { fakeMolted } from "../testing/fake-molted.js";
import { useScratchDatabase } from "../testing/scratch.js";
import {
	buildDigest,
	createDigestRunner,
	deliverDigests,
	readDigestSite,
} from "./digest.js";
import { validHighlights } from "./highlights.js";
import { PgEmailOutbox } from "./outbox.js";
import { PgEmailSetup } from "./setup.js";

const scratch = useScratchDatabase();
const at = new Date("2026-12-07T12:00:00Z");
let busy: Site, quiet: Site;
let deps: {
	store: PgEventStore;
	sites: PgSiteStore;
	funnels: PgFunnelStore;
	plans: PgTrackingPlanStore;
	pool: ReturnType<typeof scratch>["pool"];
};
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool),
		store = new PgEventStore(pool);
	deps = {
		sites,
		store,
		funnels: new PgFunnelStore(pool),
		plans: new PgTrackingPlanStore(pool),
		pool,
	};
	const seed = { seed: "itest", endDate: new Date("2026-12-07T00:00:00Z") };
	const options = { ...seed, scale: scaleForTarget(seed, 5000) };
	await seedDemo({
		...options,
		sites,
		store,
		revenue: new PgRevenueStore(pool),
		force: false,
	});
	const plan = planSites(options);
	const site = async (id?: string) => {
		const saved = id && (await sites.get(id));
		if (!saved) throw Error("Missing demo site.");
		return saved;
	};
	busy = await site(plan.find(isShowcase)?.id);
	quiet = await site(plan.find((s) => s.kind === "empty")?.id);
	await deps.funnels.create(
		busy.id,
		normalizeFunnel({
			slug: "signup",
			name: "Do not quote this label",
			steps: [{ path: "/pricing" }, { event: "signup" }],
		}),
	);
});
function scan(message: { subject: string; text: string; html: string }) {
	for (const part of [message.subject, message.text, message.html]) {
		expect(part).not.toMatch(
			/[:—]|(?:https?:|www\.|href=|src=|<a\b|<img|<svg|<iframe|<style|<link)/i,
		);
		expect(part).not.toContain("Do not quote");
	}
	expect(message.html).not.toContain("<script>");
	expect(message.html).toContain("<p>");
}
const deliver = async (site: Site) =>
	buildDigest([await readDigestSite(deps, site, at)]);
it("snapshots a busy demo week and agrees with the query API (#26)", async () => {
	const message = await deliver(busy);
	expect(message.text).toContain(busy.slug);
	scan(message);
	expect(message.text).toMatchSnapshot();
	const owners = fakeOwnerStore(),
		owner = await ownerSession(owners);
	const app = createApp(
		testOptions({
			owners,
			sites: deps.sites,
			store: deps.store,
			funnels: deps.funnels,
			planStore: deps.plans,
			dashboardOrigin: "http://127.0.0.1:9",
			now: () => at,
		}),
	);
	const query = async (path: string, params = {}) => {
		const result = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${busy.id}/query/${path}`,
			{
				method: "POST",
				headers: { ...owner.headers, "content-type": "application/json" },
				body: JSON.stringify({
					range: { from: "2026-11-30", to: "2026-12-06" },
					...params,
				}),
			},
		);
		expect(result.status, path).toBe(200);
		return result.json();
	};
	const counts = (await query("totals", {
		metrics: ["visitors", "sessions"],
	})) as { metrics: { visitors: number; sessions: number } };
	const sources = (await query("breakdown", {
		metrics: ["sessions"],
		dimension: "channel",
	})) as { rows: { value: string; metrics: { sessions: number } }[] };
	const money = (await query("revenue/totals")) as {
		new_customers: number;
		currencies: {
			currency: string;
			net_revenue: number;
			minor_unit_digits: number;
		}[];
	};
	const funnel = (await query("funnel", { slug: "signup" })) as {
		steps: { actors: number }[];
	};
	const { text } = message;
	expect(text).toContain(`Visitors ${counts.metrics.visitors} `);
	expect(text).toContain(`Sessions ${counts.metrics.sessions} `);
	expect(text).toContain(
		`${sources.rows[0]?.value} ${sources.rows[0]?.metrics.sessions} `,
	);
	expect(text).toContain(`New customers ${money.new_customers} `);
	for (const m of money.currencies)
		expect(text).toContain(
			`${m.currency} ${(m.net_revenue / 10 ** m.minor_unit_digits).toFixed(m.minor_unit_digits)} `,
		);
	expect(text).toContain(
		`${funnel.steps.at(-1)?.actors} of ${funnel.steps[0]?.actors}`,
	);
});
it("snapshots a quiet demo week and checks reported Privacy sales separately (#26)", async () => {
	const message = await deliver(quiet);
	expect(message.text).toMatch(/quiet/i);
	scan(message);
	expect(message.text).toMatchSnapshot();
	const site = await deps.sites.create({
		name: "Quiet",
		slug: "quiet",
		hostnames: ["quiet.test"],
		settings: {},
		timeZone: "Pacific/Auckland",
		baseCurrency: "USD",
	});
	expect((await deliver(site)).text).toContain("No daily sales reported");
	await replaceDailySales(
		deps.pool,
		site.id,
		{
			time_zone: site.timeZone,
			currency: "USD",
			revision: 1,
			day: "2026-12-05",
			sales: 0,
			refunds: 0,
			gross_minor: 0,
			refunded_minor: 0,
		},
		at,
	);
	const mail = await deliver(site);
	expect(mail.text).toContain("USD 0.00");
	expect(mail.text).toContain("1 of 7 days");
	expect(mail.text).not.toMatch(/customer|attribut/i);
});
it("keeps email goal names declared, bounded and inert in both formats (#26)", async () => {
	const goal = hostileValue("event_name", "script_tag");
	const address = hostileValue("event_name", "javascript_url");
	for (const [slug, event] of [
		["declared", goal],
		["excluded", address],
	] as const)
		await deps.funnels.create(
			quiet.id,
			normalizeFunnel({
				slug,
				name: "Do not quote this label",
				steps: [{ path: "/start" }, { event }],
			}),
		);
	expect((await deliver(quiet)).text).not.toContain(goal);
	await deps.plans.replace(
		quiet.id,
		normalizeTrackingPlan({
			events: {
				[goal]: { description: "Synthetic" },
				[address]: { description: "Synthetic" },
			},
		}),
	);
	const report = await deliver(quiet);
	expect(report.text).toContain(goal);
	expect(report.html).toContain("&lt;script&gt;");
	expect(report.text).not.toContain(address);
	scan(report);
});

it("previews recipient-specific reports and reuses the queue entry on retry and the selected weekday (#26)", async () => {
	const subscriptions = [
		{ id: randomUUID(), to: `${randomUUID()}@example.test` },
		{ id: randomUUID(), to: `${randomUUID()}@example.test` },
	];
	const [both, one] = subscriptions;
	if (!one || !both) throw Error();
	const sent: { text: string; html?: string }[] = [];
	const outbox = new PgEmailOutbox(
		deps.pool,
		createSecretBox(testEncryptionKey()),
		async () => ({
			connectionId: "synthetic",
			caps: { digest: 10, sale: 1, silence: 1, test: 1 },
			sender: {
				budget: async () => ({
					daily: 20,
					hourly: 20,
					monthly: 20,
					negativeSignals: 20,
				}),
				send: async (mail) => {
					sent.push(mail);
					return "queued" as const;
				},
			},
		}),
		() => at,
	);
	const grants = [
		{ site: busy, recipients: [both], weekday: 3, mode: "combined" as const },
		{
			site: quiet,
			recipients: [both, one],
			weekday: 1,
			mode: "combined" as const,
		},
	];
	const count = async () =>
		Number(
			(
				await deps.pool.query(
					"select count(*) as n from email_outbox where kind='digest'",
				)
			).rows[0].n,
		);
	const run = (action: "preview" | "queue" | "scheduled", now = at) =>
		deliverDigests(deps, outbox, grants, now, action);
	const revoked = await deliverDigests(
		deps,
		outbox,
		[
			{
				site: { ...busy, archivedAt: at },
				recipients: [both],
				weekday: 1,
				mode: "combined",
			},
		],
		at,
		"preview",
	);
	expect.soft(revoked.messages).toEqual([]);
	const previews = await run("preview");
	expect.soft(previews.messages).toHaveLength(2);
	expect.soft(await count()).toBe(0);
	expect(JSON.stringify(previews)).not.toContain("@");
	for (const message of previews.messages) {
		const footer = "Sent by Folkstats through Molted Email.";
		expect(message.text.split("\n").at(-1)).toBe(footer);
		expect(message.html.split("\n").at(-1)).toBe(`<p>${footer}</p>`);
		for (const part of [message.text, message.html])
			expect(part.match(/Molted Email/g)).toHaveLength(1);
	}
	const pair = previews.messages.find((m) => m.recipient_id === both.id);
	const single = previews.messages.find((m) => m.recipient_id === one.id);
	expect(pair?.weekday).toBe(3);
	expect(pair?.text).toContain(busy.timeZone);
	expect(pair?.text).toContain(quiet.timeZone);
	expect(single?.text).toContain(quiet.slug);
	expect(single?.text).not.toContain(busy.slug);
	expect(
		pair?.text.split("\n").find((line) => line.startsWith(quiet.slug)),
	).toContain("Visitors 0");
	expect(single?.text).toContain("quiet week");
	await run("scheduled");
	expect(await count()).toBe(1);
	await Promise.all([run("queue"), run("queue")]);
	await run("scheduled", new Date("2026-12-09T12:00:00Z"));
	expect(await count()).toBe(2);
	const changed = await deliverDigests(
		deps,
		outbox,
		[{ site: quiet, recipients: [both], weekday: 1, mode: "combined" }],
		at,
		"queue",
	);
	expect(changed.existing).toBe(1);
	await outbox.run();
	expect(sent).toHaveLength(2);
	for (const preview of previews.messages)
		expect(sent).toContainEqual(
			expect.objectContaining({ text: preview.text, html: preview.html }),
		);
	const separate = grants.map((g) => ({
		...g,
		mode: "per_site" as const,
		recipients: [both],
	}));
	await deliverDigests(deps, outbox, separate, at, "queue");
	await deliverDigests(deps, outbox, separate, at, "queue");
	expect(await count()).toBe(4);
	await run("scheduled", new Date("2026-12-14T11:59:59Z"));
	expect(await count()).toBe(4);
	await run("scheduled", new Date("2026-12-14T12:00:00Z"));
	expect(await count()).toBe(5);
});
it("does not describe missing traffic data as a quiet week (#26)", async () => {
	const unavailable = vi
		.spyOn(deps.store, "timeSeriesMany")
		.mockResolvedValueOnce([]);
	try {
		await expect(deliver(quiet)).rejects.toThrow("Unavailable report count.");
	} finally {
		unavailable.mockRestore();
	}
});

it("reports approved Search and marker evidence, never hostile labels, across grants (#452)", async () => {
	const { pool, sites } = deps;
	const fake = await fakeMolted();
	try {
		const email = new PgEmailSetup(
			pool,
			createSecretBox(testEncryptionKey()),
			fake.baseUrl,
		);
		const registered = async () => {
			const to = `weekly-${randomUUID()}@mail.example.edu`;
			const result = await email.setup({
				to,
				site_id: busy.id,
				run_id: randomUUID(),
				api_key: fake.apiKey,
			});
			if (!result.recipient_id) throw Error("Missing test recipient.");
			return { id: result.recipient_id, to };
		};
		const both = await registered();
		const only = await registered();
		const host = "pages.test",
			property = `https://${host}/`;
		const page = await sites.create({
			name: "Pages",
			slug: "pages",
			hostnames: [host],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {
				analytics_mode: "privacy",
				excluded_paths: ["/private/*"],
				search_console: { property, coverage: "url_prefix" },
				email: emailSettingsSchema.parse({
					recipients: [both.id, only.id],
					digest: true,
					digest_search: true,
					digest_changes: true,
					daily_caps: { digest: 5 },
				}),
			},
		});
		const id = page.id,
			grant = randomUUID(),
			revision = randomUUID();
		await pool.query(
			`insert into search_console_connections(site_id,property,hostnames,connection_id,revision,ciphertext,nonce,tag,key_version,checked_at,state) values ($1,$2,$3,$4,$5,$6,$7,$8,1,now(),'connected')`,
			[
				id,
				property,
				[host],
				grant,
				revision,
				Buffer.alloc(1),
				Buffer.alloc(12),
				Buffer.alloc(16),
			],
		);
		await pool.query(
			"insert into search_runs(site_id,connection_id,revision,property) values ($1,$2,$3,$4)",
			[id, grant, revision, property],
		);
		for (const scope of ["overall", "generativeAi"]) {
			for (const current of [false, true]) {
				const clicks = scope === "overall" ? (current ? 8 : 3) : 1;
				const impressions = scope === "overall" ? 100 : 20;
				const metric = {
					clicks,
					impressions,
					ctr: clicks / impressions,
					position: 4,
				};
				await pool.query(
					`insert into search_days(site_id,connection_id,property,day,scope,aggregation,coverage,fetched_at,total,pages,redacted,capped)
 select $1,$2,$3,$4::date+n,$5,'byProperty','reported',now(),$6,$7,0,false from generate_series(0,6)n`,
					[
						id,
						grant,
						property,
						current ? "2026-11-27" : "2026-11-20",
						scope,
						metric,
						JSON.stringify([
							{ host, path: "/pricing", ...metric },
							{ host, path: "/private/ticket", ...metric },
							{ host, path: "/evil.example", ...metric },
						]),
					],
				);
			}
		}
		const marker = await changeMarker(pool, id, {
			op: "create",
			automatic: false,
			data: {
				category: "deployment",
				source: "manual",
				occurred_at: "2026-11-26T06:00:00Z",
				label: "Untrusted release label",
			},
		});
		if (!("value" in marker) || !marker.value.marker) throw Error();
		await pool.query(
			`insert into sessions(id,site_id,visitor_id,started_at,last_activity_at,pageviews,events,duration_seconds,bounce,channel,source,landing_page,rules_version)
 select gen_random_uuid(),$1,decode(md5(n::text||'-'||v::text),'hex'),day,day,1,1,0,true,'direct','Direct','/pricing',1 from (select n,'2026-11-19'::date+n as day from generate_series(0,14)n where n<>7)s cross join lateral generate_series(1,case when n<7 then 6 else 8 end)v`,
			[id],
		);
		await pool.query(
			`insert into events(received_at,type,site_id,session_id,visitor_id,hostname,path)
 select started_at,'pageview',site_id,id,visitor_id,$2,landing_page from sessions where site_id=$1`,
			[id, host],
		);
		const owners = fakeOwnerStore(),
			owner = await ownerSession(owners);
		const keys = new PgKeyStore(pool);
		const app = createApp(
			testOptions({
				owners,
				keys,
				sites,
				email,
				digest: createDigestRunner({ ...deps, email }),
				store: deps.store,
				planStore: deps.plans,
				searchConsole: { pool },
				markers: { read: pool, write: pool },
				dashboardOrigin: "http://127.0.0.1:9",
				now: () => at,
			}),
		);
		const query = async (path: string, body: unknown) => {
			const result = await requestFromPeer(
				app,
				"127.0.0.1",
				`/v1/sites/${id}/query/${path}`,
				{
					method: "POST",
					headers: { ...owner.headers, "content-type": "application/json" },
					body: JSON.stringify(body),
				},
			);
			expect(result.status, path).toBe(200);
			return JSON.parse(await result.text());
		};
		const search = await query("search-console", {
			from: "2026-11-27",
			to: "2026-12-03",
			compare: true,
		});
		const comparison = await query("marker-comparison", {
			marker_id: marker.value.marker.id,
			revision: 1,
		});
		const outbox = email.outbox;
		const disconnected = await sites.update(busy.id, {
			settings: {
				email: emailSettingsSchema.parse({
					recipients: [both.id],
					digest: true,
					digest_search: true,
				}),
			},
		});
		if (!disconnected) throw Error();
		const grants = [
			{
				site: page,
				recipients: [both, only],
				weekday: 1,
				mode: "combined" as const,
			},
			{
				site: disconnected,
				recipients: [both],
				weekday: 1,
				mode: "combined" as const,
			},
		];
		const preview = await deliverDigests(deps, outbox, grants, at, "preview");
		expect(preview.messages.length).toBe(2);
		for (const message of preview.messages) {
			scan(message);
			expect(message.text).toContain(
				`Clicks ${search.current.overall.total.clicks} vs ${search.previous.overall.total.clicks}`,
			);
			expect(message.text).toContain(
				`AI subset · ${search.current.generativeAi.total.clicks} clicks`,
			);
			expect(message.text).toContain(
				`Visitors ${comparison.before.visitors} before and ${comparison.after.visitors} after`,
			);
			expect(message.text).toContain("/pricing");
			expect(JSON.stringify(message)).not.toMatch(
				/Untrusted release|private|evil|pages\.test/i,
			);
		}
		expect(
			preview.messages.find((x) => x.recipient_id === only.id)?.text,
		).toMatchSnapshot("privacy only");
		expect(
			preview.messages.find((x) => x.recipient_id === both.id)?.text,
		).toMatchSnapshot("combined");

		const server = await serveApp(app);
		try {
			const access = await testKey(keys, { scopes: ["read", "manage"] });
			const output: string[] = [];
			const code = await run(["email", "digest", "--preview", "--json"], {
				env: {
					METRICS_URL: `http://127.0.0.1:${server.port}`,
					METRICS_API_KEY: access.key,
				},
				out: (t) => output.push(t),
				err: () => {},
			});
			expect(code).toBe(0);
			const actual = JSON.parse(output.join("\n"));
			expect(actual.messages).toEqual(expect.arrayContaining(preview.messages));
			expect(fake.sends).toHaveLength(2);
		} finally {
			await server.close();
		}
		const withheld = vi
			.spyOn(deps.store, "markerComparison")
			.mockRejectedValueOnce(Error("Provider unavailable"));
		const failed = await deliver(page);
		expect(failed.text).toContain("Google Search");
		expect(failed.text).not.toContain("Deployment");
		withheld.mockRestore();

		const off = await deliver({
			...page,
			settings: {
				...page.settings,
				email: emailSettingsSchema.parse({
					recipients: [both.id],
					digest: true,
				}),
			},
		});
		expect(off.text).not.toMatch(/Google Search|Deployment/);
		expect(off.text).toContain("No daily sales reported");
		const queued = await deliverDigests(deps, outbox, grants, at, "queue");
		expect(queued.submitted).toBe(2);
		expect(
			(await deliverDigests(deps, outbox, grants, at, "scheduled")).existing,
		).toBe(2);
		const status = async () =>
			(
				await pool.query(
					"select state from email_outbox where $1=any(site_ids) and kind='digest'",
					[id],
				)
			).rows.map((r) => r.state);
		expect(await status()).toEqual(["pending", "pending"]);
		fake.controls.remaining = 1;
		await outbox.run();
		expect(await status()).toEqual(["budget_low", "budget_low"]);
		fake.controls.remaining = 40;

		// Revoke between attempts. The worker must not leak the sealed copy,
		// even to the recipient whose other site is still authorized.
		await pool.query(
			"update search_console_connections set state='expired_or_revoked' where site_id=$1",
			[id],
		);
		await pool.query(
			"update email_outbox set next_at=now() where $1=any(site_ids)",
			[id],
		);
		await outbox.run();
		expect(await status()).toEqual(["accepted", "accepted"]);
		expect(fake.sends.length).toBe(4);
		const baseOnly = (index: number) => {
			const message = fake.sends[index]?.payload;
			expect(message?.text).toContain(page.slug);
			expect(message?.html).toContain(page.slug);
			expect(JSON.stringify(message)).not.toMatch(
				/Google Search|Deployment|pricing|AI subset|marker|guard|baseDigest/,
			);
		};
		baseOnly(2);
		baseOnly(3);
		expect(
			fake.sends.slice(2).filter((s) => s.payload.text.includes(busy.slug)),
		).toHaveLength(1);
		expect(
			(await deliverDigests(deps, outbox, grants, at, "scheduled")).existing,
		).toBe(2);
		const revoked = await deliver(page);
		expect(revoked.text).toContain("Deployment");
		expect(revoked.text).not.toContain("Google Search");

		await pool.query(
			"update search_console_connections set state='connected' where site_id=$1",
			[id],
		);
		// Different per-site deliveries exercise normal sync and a settings
		// change separately. Neither may resend the old highlights.
		const queueOne = async (recipient: typeof both) => {
			const queued = await deliverDigests(
				deps,
				outbox,
				[{ site: page, recipients: [recipient], weekday: 1, mode: "per_site" }],
				at,
				"queue",
			);
			expect(queued.submitted).toBe(1);
		};
		await queueOne(only);
		await pool.query(
			"update search_runs set generation=gen_random_uuid() where site_id=$1",
			[id],
		);
		await outbox.run();
		baseOnly(4);
		await queueOne(both);
		const original = page.settings.email;
		if (!original) throw Error();
		await sites.update(id, {
			settings: { email: { ...original, digest_changes: false } },
		});
		await outbox.run();
		baseOnly(5);
		expect(fake.sends.length).toBe(6);
		await sites.update(id, { settings: { email: original } });
		await pool.query(
			"delete from search_days where site_id=$1 and day='2026-12-03' and scope='generativeAi'",
			[id],
		);
		const allowed = page.settings.email;
		const evidence = (await readDigestSite(deps, page, at)).grant;
		if (!allowed || !evidence.marker) throw Error();
		const release = { marker: evidence.marker };
		expect(await validHighlights(pool, id, allowed, release)).toBe(true);
		expect(
			await validHighlights(
				pool,
				id,
				{ ...allowed, digest_changes: false },
				release,
			),
		).toBe(false);
		await pool.query(
			"update site_markers set revision=revision+1 where site_id=$1",
			[id],
		);
		expect(await validHighlights(pool, id, allowed, release)).toBe(false);
		const partialAi = await deliver(page);
		expect(partialAi.text).toContain("Google Search");
		expect(partialAi.text).not.toContain("AI subset");
		// A full, high-volume comparison with no click change still qualifies
		// for the low CTR opportunity. The same rate on a tiny sample does not.
		const low = async (impressions: number) => {
			const metric = {
				clicks: 1,
				impressions,
				ctr: 1 / impressions,
				position: 4,
			};
			await pool.query(
				"update search_days set total=$2,pages=$3 where site_id=$1 and scope='overall'",
				[id, metric, JSON.stringify([{ host, path: "/pricing", ...metric }])],
			);
			return deliver(page);
		};
		expect((await low(100)).text).toContain("Low click-through rate");
		expect((await low(10)).text).not.toContain("Google Search");
		await low(100);
		await pool.query(
			"delete from search_days where site_id=$1 and day='2026-12-03'",
			[id],
		);
		const stale = await deliver(page);
		expect(stale.text).not.toContain("Google Search");
		expect(stale.text).toContain("Deployment");
		await pool.query(
			"delete from events where site_id=$1 and received_at>='2026-12-03' and received_at<'2026-12-04'",
			[id],
		);
		await pool.query(
			"delete from sessions where site_id=$1 and started_at>='2026-12-03' and started_at<'2026-12-04'",
			[id],
		);
		const partial = await deliver(page);
		expect(partial.text).not.toContain("Deployment");
		expect(partial.text).toContain("Change comparison withheld");
		expect(partial.text).toMatchSnapshot("incomplete coverage");
	} finally {
		await fake.close();
	}
});
