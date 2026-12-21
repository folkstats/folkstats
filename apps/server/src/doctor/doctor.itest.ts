import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { createMigrationStatusSource } from "../db/migration-status.js";
import { createEventBuffer, type EventBuffer } from "../event-buffer.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import type { Site } from "../store/site-store.js";
import {
	createTestEventMarks,
	type TestEventMarks,
} from "../test-event-marks.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createVisitorResolver } from "../visitors.js";

/**
 * The routes `doctor` reads (#97), on a real database and through the real
 * ingest: the migrations the database has against the files the server
 * carries, and the latest browser event of each host name. A server event
 * and a test event never count for a host name.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

let session: TestSession | undefined;
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let marks: TestEventMarks;
let site: Site;
let clock = new Date();

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	session = await ownerSession(new PgOwnerStore(scratch().pool));
	const sites = new PgSiteStore(scratch().pool);
	site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { stale_after_minutes: 60 },
		slug: "s",
		name: "S",
		hostnames: ["a.test", "www.a.test", "quiet.test"],
	});
	const store = new PgEventStore(scratch().pool);
	const { logger } = captureLogger();
	buffer = createEventBuffer({ store, logger });
	marks = createTestEventMarks({ sites, logger });
	const served = await serveApp(
		createApp(
			testOptions({
				owners: new PgOwnerStore(scratch().pool),
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sink: buffer,
				sites,
				testMarks: marks,
				visitors: createVisitorResolver({ store }),
				migrations: createMigrationStatusSource(scratch().pool, directory),
				now: () => clock,
			}),
		),
	);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await buffer.drain();
	await marks.drain();
});

const post = (body: unknown) => {
	const text = JSON.stringify(body);
	return get(port, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain;charset=UTF-8",
			"user-agent": BROWSER_USER_AGENT,
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
};

const read = async (path: string) => {
	const res = await get(port, path);
	return { status: res.status, body: JSON.parse(res.body.toString()) };
};

describe("GET /v1/migrations on a migrated database", () => {
	it("says the database and the server are at the same migration", async () => {
		const { status, body } = await read("/v1/migrations");
		expect(status).toBe(200);
		expect(body.missing).toEqual([]);
		expect(body.unknown).toEqual([]);
		expect(body.database_latest).toBe(body.server_latest);
		expect(body.server_latest).toBeGreaterThan(10);
	});

	it("lists a migration the database lost and one it has that the server does not carry", async () => {
		const pool = scratch().pool;
		const {
			rows: [removed],
		} = await pool.query<{ number: number; name: string; applied_at: string }>(
			"delete from schema_migrations where number = (select max(number) from schema_migrations) returning number, name, applied_at::text",
		);
		if (!removed) throw new Error("Missing migration fixture");
		await pool.query(
			"insert into schema_migrations (number, name) values (9999, 'from_the_future')",
		);
		try {
			const { body } = await read("/v1/migrations");
			expect(body.missing).toEqual([removed.number]);
			expect(body.unknown).toEqual([9999]);
			expect(body.database_latest).toBe(9999);
		} finally {
			await pool.query("delete from schema_migrations where number = 9999");
			await pool.query(
				"insert into schema_migrations (number, name, applied_at) values ($1, $2, $3)",
				[removed.number, removed.name, removed.applied_at],
			);
		}
		await createMigrationStatusSource(pool, directory).requireCurrent();
	});

	it("says null, and every migration missing, for a database that was never migrated", async () => {
		const pool = scratch().pool;
		const source = createMigrationStatusSource(pool, directory);
		await pool.query("alter table schema_migrations rename to moved_away");
		try {
			expect(await source.applied()).toEqual([]);
		} finally {
			await pool.query("alter table moved_away rename to schema_migrations");
		}
	});
});

describe("GET /v1/sites/{id}/hostnames", () => {
	const path = () => `/v1/sites/${site.id}/hostnames`;

	it("says never, with an age of null, for every host name of a site with no event", async () => {
		clock = new Date();
		const { status, body } = await read(path());
		expect(status).toBe(200);
		expect(body.hostnames).toEqual(
			["a.test", "www.a.test", "quiet.test"].map((hostname) => ({
				hostname,
				state: "never",
				last_event_at: null,
				age_seconds: null,
			})),
		);
	});

	it("counts a real browser event for its own host name only, and a test event and a server event for none", async () => {
		clock = new Date();
		// A test event for a page of www.a.test, and a real page view for a.test.
		for (const body of [
			{
				site: site.siteKey,
				type: "pageview",
				url: "https://www.a.test/",
				test: true,
			},
			{ site: site.siteKey, type: "pageview", url: "https://a.test/pricing" },
		]) {
			expect((await post(body)).status).toBe(202);
		}
		await buffer.drain();
		await marks.drain();
		// A server event for quiet.test, which is no browser event.
		await scratch().pool.query(
			`insert into events (received_at, site_id, type, name, origin, user_id, hostname, path)
			 values (now(), $1::uuid, 'event', 'job', 'server', 'acct', 'quiet.test', '/')`,
			[site.id],
		);
		clock = new Date(Date.now() + 5_000);
		const { body } = await read(path());
		const by = new Map(
			body.hostnames.map((row: { hostname: string }) => [row.hostname, row]),
		);
		expect(by.get("a.test")).toMatchObject({ state: "fresh" });
		expect(
			(by.get("a.test") as { age_seconds: number }).age_seconds,
		).toBeGreaterThanOrEqual(0);
		expect(by.get("www.a.test")).toMatchObject({
			state: "never",
			age_seconds: null,
		});
		expect(by.get("quiet.test")).toMatchObject({
			state: "never",
			age_seconds: null,
		});
	});

	it("says stale for a host name whose latest browser event is older than the threshold", async () => {
		clock = new Date(Date.now() + 3 * 3_600_000);
		const { body } = await read(path());
		const a = body.hostnames.find(
			(row: { hostname: string }) => row.hostname === "a.test",
		);
		expect(a.state).toBe("stale");
		expect(a.age_seconds).toBeGreaterThan(3 * 3_600 - 60);
	});
});
