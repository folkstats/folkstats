import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { silenceJob } from "../jobs/schedules.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { testEncryptionKey, testKey, testOptions } from "../test-helpers.js";
import { fakeMolted } from "../testing/fake-molted.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEmailSetup } from "./setup.js";
import { checkSilence, inspectSilence } from "./silence.js";

const scratch = useScratchDatabase();
const key = testEncryptionKey();
let site: string, other: string, recipient: string;
let email: PgEmailSetup;
let fake: Awaited<ReturnType<typeof fakeMolted>>;
const now = new Date("2026-03-16T13:00:00Z");
const shift = (hours: number) => new Date(+now + hours * 3600000);
const address = `owner-${randomUUID()}@mail.example.edu`;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	const create = (slug: string) =>
		sites.create({
			name: "Sample",
			slug,
			settings: {},
			timeZone: "UTC",
			baseCurrency: "USD",
			hostnames: [`${slug}.test`],
		});
	site = (await create("studio")).id;
	other = (await create("other")).id;
});
const config = async (extra: Record<string, unknown> = {}) =>
	scratch().pool.query(
		"update sites set settings=jsonb_build_object('email',$2::jsonb) where id=$1",
		[
			site,
			JSON.stringify({ recipients: [recipient], silence: true, ...extra }),
		],
	);
beforeEach(async () => {
	const { pool } = scratch();
	await pool.query("truncate email_outbox,email_sender,site_latest_events");
	await pool.query("delete from events");
	await pool.query("truncate silence_alerts");
	await pool.query(
		"update sites set archived_at=null,time_zone='UTC',settings='{}'",
	);
	fake = await fakeMolted();
	email = new PgEmailSetup(pool, createSecretBox(key), fake.baseUrl);
	const result = await email.setup({
		site_id: site,
		to: address,
		run_id: randomUUID(),
		api_key: fake.apiKey,
	});
	if (!result.recipient_id) throw Error("Setup test failed");
	recipient = result.recipient_id;
	await config();
});
afterEach(async () => await fake.close());
async function events(at: Date, count = 1, id = site) {
	const { pool } = scratch();
	await pool.query(
		"insert into events(received_at,site_id,type,name,origin) select $1,$2,'event','page','server' from generate_series(1,$3::int)",
		[at, id, count],
	);
	await pool.query(
		"insert into site_latest_events(site_id,origin,at) values($1,'server',$2) on conflict(site_id,origin)do update set at=greatest(excluded.at,site_latest_events.at)",
		[id, at],
	);
}
async function baseline(count = 5) {
	await events(shift(-24 * 21));
	for (const days of [14, 7]) await events(shift(-24 * days - 1), count);
}
const inspect = async (at = now) => {
	const status = await inspectSilence(scratch().pool, site, at);
	if (!status) throw Error("Missing observation");
	return status;
};
const check = (at = now) => checkSilence(scratch().pool, email, at);
it("sends one silence during a long outage, survives restart, and sends one recovery", async () => {
	await baseline();
	expect((await inspect()).state).toBe("silent");
	await Promise.all([check(), check()]);
	await email.outbox.run();
	email = new PgEmailSetup(scratch().pool, createSecretBox(key), fake.baseUrl);
	await silenceJob(scratch().pool, email).run({ now: shift(0.5) });
	await check(shift(5));
	await email.outbox.run();
	expect(fake.sends).toHaveLength(2);
	expect((await inspect(shift(5))).state).toBe("silent");
	expect(fake.sends.map((m) => m.payload.subject)).toEqual([
		"Folkstats email test",
		"No events for studio",
	]);
	await events(shift(6));
	await check(shift(6));
	await check(shift(7));
	await email.outbox.run();
	expect(fake.sends.map((m) => m.payload.subject)).toEqual([
		"Folkstats email test",
		"No events for studio",
		"Events resumed for studio",
	]);
	const footer = "Sent by Folkstats through Molted Email.";
	for (const { payload } of fake.sends.slice(1)) {
		expect(payload.text.split("\n").at(-1)).toBe(footer);
		expect(payload.text.match(/Molted Email/g)).toHaveLength(1);
		expect(payload.html).toBeUndefined();
	}
	expect(fake.sends[1]?.payload.text).toContain(now.toISOString());
	expect(fake.sends[2]?.payload.text).toContain(shift(6).toISOString());
	expect(fake.sends[2]?.payload.text).toContain(now.toISOString());
	expect((await inspect(shift(7))).state).toBe("active");
});
it("keeps ordinary nights quiet even when another site has traffic", async () => {
	await baseline();
	for (const days of [14, 7]) await events(shift(10 - 24 * days), 30, other);
	expect((await inspect(shift(11))).state).toBe("quiet");
	await check(shift(11));
	await email.outbox.run();
	expect(fake.sends).toHaveLength(1);
});
it("requires both historical intervals and never treats a new site as healthy", async () => {
	await events(shift(-169), 15);
	expect((await inspect()).state).toBe("not_enough_history");
	await check();
	expect(fake.sends).toHaveLength(1);
});
it("requires both weeks to meet the threshold and respects the window", async () => {
	await baseline(4);
	expect((await inspect()).state).toBe("quiet");
	await config({ silence_threshold: 4 });
	expect((await inspect()).state).toBe("silent");
	await events(shift(-1));
	expect((await inspect()).state).toBe("active");
	await config({ silence_window_minutes: 30, silence_threshold: 4 });
	expect((await inspect()).state).toBe("quiet");
});
it("uses local calendar weeks across DST and reevaluates zone changes", async () => {
	await events(shift(-500));
	await events(shift(-169.75), 5);
	await events(shift(-335.75), 5);
	expect((await inspect()).state).toBe("quiet");
	await scratch().pool.query(
		"update sites set time_zone='America/New_York' where id=$1",
		[site],
	);
	expect((await inspect()).state).toBe("silent");
	await check();
	await scratch().pool.query("update sites set time_zone='UTC' where id=$1", [
		site,
	]);
	expect((await inspect()).state).toBe("quiet");
});
it("does not recover to a replacement recipient or send queued mail after revocation", async () => {
	await baseline();
	await check();
	const second = await email.setup({
		site_id: site,
		to: "replacement@mail.example.edu",
		run_id: randomUUID(),
		api_key: fake.apiKey,
	});
	expect(
		(
			await scratch().pool.query(
				"select 1 from email_outbox where kind='silence'",
			)
		).rowCount,
	).toBe(1);
	await config({ recipients: [second.recipient_id] });
	await email.outbox.run();
	await events(shift(1));
	await check(shift(1));
	await email.outbox.run();
	expect(fake.sends).toHaveLength(2);
});
it("scopes the read to the authorized site and omits the recipient list", async () => {
	const { pool } = scratch();
	const keys = new PgKeyStore(pool);
	const key = await testKey(keys, { scopes: ["read"], siteId: site });
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			silence: pool,
			now: () => now,
			sites: new PgSiteStore(pool),
			keys,
		}),
	);
	const read = (id: string, query = "") => {
		const path = `/v1/sites/${id}/silence${query}`;
		return app.request(
			path,
			{ method: "GET", headers: { host: "127.0.0.1", ...key.headers } },
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
	};
	await baseline();
	const reply = await read(site);
	expect(reply.status).toBe(200);
	const text = await reply.text();
	expect(JSON.parse(text).state).toBe("silent");
	expect(text.includes(recipient) || text.includes(address)).toBe(false);
	expect((await read(other)).status).toBe(404);
	expect((await read(site, "?window_minutes=1")).status).toBe(400);
	expect(await (await read(site, "?window_minutes=30")).json()).toMatchObject({
		state: "quiet",
		window_minutes: 30,
	});
	expect((await inspect()).state).toBe("silent");
	expect((await pool.query("select 1 from silence_alerts")).rowCount).toBe(0);
});
it("rolls back both the episode and every queued recipient when an enqueue fails", async () => {
	await baseline();
	const second = await email.setup({
		site_id: site,
		to: "replacement@mail.example.edu",
		run_id: randomUUID(),
		api_key: fake.apiKey,
	});
	await config({ recipients: [recipient, second.recipient_id] });
	const enqueue = email.outbox.enqueue.bind(email.outbox);
	let writes = 0;
	email.outbox.enqueue = async (...args) => {
		if (++writes === 2) throw new Error("Synthetic write failure");
		return enqueue(...args);
	};
	await expect(check()).rejects.toThrow("Synthetic write failure");
	const { pool } = scratch();
	expect(
		(await pool.query("select 1 from email_outbox where kind='silence'"))
			.rowCount,
	).toBe(0);
	expect((await pool.query("select 1 from silence_alerts")).rowCount).toBe(0);
	email.outbox.enqueue = enqueue;
	await check();
	await email.outbox.run();
	expect(fake.sends).toHaveLength(4);
});
it("treats a source still producing events as site activity and ignores synthetic tests", async () => {
	await baseline();
	const { pool } = scratch();
	await pool.query(
		"insert into site_latest_events(site_id,origin,at)values($1,'request',$2)",
		[site, shift(-1)],
	);
	expect((await inspect()).state).toBe("active");
	await pool.query(
		"delete from site_latest_events where site_id=$1 and origin='request'",
		[site],
	);
	await pool.query("update sites set last_test_event_at=$2 where id=$1", [
		site,
		now,
	]);
	expect((await inspect()).state).toBe("silent");
});
it("refuses a comparison containing the missing spring hour", async () => {
	await baseline();
	await scratch().pool.query(
		"update sites set time_zone='America/New_York' where id=$1",
		[site],
	);
	expect((await inspect(new Date("2026-03-15T07:30:00Z"))).state).toBe(
		"not_enough_history",
	);
});
it("never opens an episode for disabled or archived sites", async () => {
	await baseline();
	await config({ silence: false });
	expect((await inspect()).state).toBe("disabled");
	await check();
	await config();
	await scratch().pool.query("update sites set archived_at=now() where id=$1", [
		site,
	]);
	await check();
	await email.outbox.run();
	expect(fake.sends).toHaveLength(1);
});
it("remains blind when both endpoints fall inside a repeated local hour", async () => {
	await baseline();
	await config({ silence_window_minutes: 5 });
	await scratch().pool.query(
		"update sites set time_zone='America/New_York' where id=$1",
		[site],
	);
	expect((await inspect(new Date("2026-11-08T06:35:00Z"))).state).toBe(
		"not_enough_history",
	);
});
it("continues monitoring other sites when one site cannot commit its episode", async () => {
	const { pool } = scratch();
	await baseline();
	const blocked = [site, other].sort()[0];
	await pool.query(
		"update sites set settings=(select settings from sites where id=$1) where id=$2",
		[site, other],
	);
	for (const hours of [-169, -337, -505]) await events(shift(hours), 5, other);
	const enqueue = email.outbox.enqueue.bind(email.outbox);
	email.outbox.enqueue = async (...args) => {
		if (args[0].siteId === blocked) throw new Error("Synthetic write failure");
		return enqueue(...args);
	};
	await expect(check()).rejects.toThrow("Synthetic write failure");
	await email.outbox.run();
	expect(fake.sends).toHaveLength(2);
	expect((await pool.query("select site_id from silence_alerts")).rows).toEqual(
		[{ site_id: blocked === site ? other : site }],
	);
	email.outbox.enqueue = enqueue;
	await check(shift(0.1));
	await email.outbox.run();
	expect(fake.sends).toHaveLength(3);
});
it("does not mark a second outage as active when a delayed check sees a previous recovery", async () => {
	await baseline();
	await check();
	await events(shift(1));
	for (const days of [14, 7]) await events(shift(4 - days * 24), 5);
	expect((await inspect(shift(5))).state).toBe("silent");
	await check(shift(5));
	await check(shift(5.1));
	await email.outbox.run();
	expect(fake.sends.map((m) => m.payload.subject)).toEqual([
		"Folkstats email test",
		"No events for studio",
		"Events resumed for studio",
		"No events for studio",
	]);
});

it("reads the event clocks and both half-open weekly windows on the locked site connection (#35)", async () => {
	const { pool } = scratch();
	const query = { siteId: site, zone: "UTC", now, minutes: 120, threshold: 1 };
	await events(shift(-24 * 21));
	await events(shift(-24 * 7), 1);
	await events(shift(-24 * 14 - 2), 1);
	await events(shift(-24 * 7 - 1), 1, other);
	const db = await pool.connect();
	try {
		await db.query("begin");
		await db.query("select id from sites where id=$1 for update", [site]);
		const before = await PgEventStore.silenceEvidence(db, query);
		expect(before).toEqual({
			lastEventAt: shift(-24 * 7),
			history: true,
			expected: false,
		});
		await db.query(
			"insert into events(received_at,site_id,type,name,origin) values($1,$2,'event','page','server')",
			[shift(-24 * 7 - 2), site],
		);
		await db.query(
			"insert into site_latest_events(site_id,origin,at)values($1,'request',$2)",
			[site, shift(-1)],
		);
		expect(await PgEventStore.silenceEvidence(db, query)).toEqual({
			lastEventAt: shift(-1),
			history: true,
			expected: true,
		});
		expect(await PgEventStore.silenceEvidence(pool, query)).toEqual(before);
	} finally {
		await db.query("rollback");
		db.release();
	}
});
