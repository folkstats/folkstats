import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { createEventBuffer } from "./event-buffer.js";
import { createNameRegister } from "./name-register.js";
import type { NewEvent } from "./store/event-store.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { insertLegacySite } from "./testing/legacy-site.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The register of event names and property keys on Postgres (#180):
 * migration 0019 fills it from the events already stored, the write path
 * adds to it in the transaction of the events that carry a new name or key,
 * a new server instance on the same database loads it, and it holds names
 * and keys and never a value.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const before = mkdtempSync(join(tmpdir(), "mm-register-0019-"));

/** A property value no row of the register may ever hold. */
const VALUE = `value-${randomUUID()}`;
const HOUR = 3_600_000;
const AT = new Date(Math.floor(Date.now() / HOUR) * HOUR - 5 * HOUR);
const at = (hours: number) => new Date(AT.getTime() + hours * HOUR);

let old: Pick<Site, "id">;
let wall: Pick<Site, "id">;
let fresh: Site;

const makeSite = (slug: string, settings: Partial<Site["settings"]> = {}) =>
	new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended", ...settings },
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
	});

/** Every row of the register of one site, names and keys apart, sorted. */
async function registerOf(siteId: string) {
	const names = await scratch().pool.query<{
		name: string;
		first_seen_at: Date;
	}>(
		"select name, first_seen_at from event_names where site_id = $1 order by name",
		[siteId],
	);
	const keys = await scratch().pool.query<{
		key: string;
		first_seen_at: Date;
	}>(
		"select key, first_seen_at from property_keys where site_id = $1 order by key",
		[siteId],
	);
	return { names: names.rows, keys: keys.rows };
}

beforeAll(async () => {
	const pool = scratch().pool;
	for (const file of readdirSync(directory)) {
		if (file.endsWith(".sql") && file < "0019") {
			cpSync(join(directory, file), join(before, file));
		}
	}
	const applied = await runMigrations({ pool, directory: before });
	expect(applied.at(-1)).toBe(18);
	old = await insertLegacySite(pool, "register-old");
	wall = await insertLegacySite(pool, "register-wall");
	// Events stored before the register existed, written with SQL as a server
	// of 0018 left them. A browser event and a server event.
	const event = (
		siteId: string,
		when: Date,
		name: string | null,
		properties: Record<string, unknown>,
		origin = "browser",
	) =>
		pool.query(
			`insert into events (received_at, type, site_id, name, properties, origin, user_id)
			 values ($1, $2, $3::uuid, $4, $5::jsonb, $6, $7)`,
			[
				when,
				name === null ? "pageview" : "event",
				siteId,
				name,
				JSON.stringify(properties),
				origin,
				origin === "server" ? "acct_1" : null,
			],
		);
	await event(old.id, at(2), "signup", { plan: VALUE });
	await event(old.id, at(1), "signup", { seats: 3 });
	await event(old.id, at(3), null, { section: VALUE });
	await event(old.id, at(4), "invoice_paid", { amount: 5 }, "server");
	await event(wall.id, at(0), "other", { only_here: true });
	await runMigrations({ pool, directory });
});
afterAll(() => {
	rmSync(before, { recursive: true, force: true });
});

describe("migration 0019 (#180)", () => {
	it("fills the register from the stored events, by site, with the first time each was seen", async () => {
		expect(await registerOf(old.id)).toEqual({
			names: [
				{ name: "invoice_paid", first_seen_at: at(4) },
				{ name: "signup", first_seen_at: at(1) },
			],
			keys: [
				{ key: "amount", first_seen_at: at(4) },
				{ key: "plan", first_seen_at: at(2) },
				{ key: "seats", first_seen_at: at(1) },
				{ key: "section", first_seen_at: at(3) },
			],
		});
		expect(await registerOf(wall.id)).toEqual({
			names: [{ name: "other", first_seen_at: at(0) }],
			keys: [{ key: "only_here", first_seen_at: at(0) }],
		});
	});

	it("holds names and keys and never a value", async () => {
		const columns = await scratch().pool.query<{
			table_name: string;
			column_name: string;
		}>(
			`select table_name, column_name from information_schema.columns
			 where table_name in ('event_names', 'property_keys')
			 order by table_name, ordinal_position`,
		);
		expect(
			columns.rows.map((row) => `${row.table_name}.${row.column_name}`),
		).toEqual([
			"event_names.site_id",
			"event_names.name",
			"event_names.first_seen_at",
			"property_keys.site_id",
			"property_keys.key",
			"property_keys.first_seen_at",
		]);
		const dump = await scratch().pool.query(
			"select (select json_agg(n) from event_names n)::text || (select json_agg(k) from property_keys k)::text as text",
		);
		expect(dump.rows[0].text).not.toContain(VALUE);
	});
});

describe("the write path (#180)", () => {
	const browser = (
		siteId: string,
		name: string | null,
		properties: Record<string, string | number | boolean>,
		receivedAt = new Date(),
	): NewEvent => ({
		siteId,
		type: name === null ? "pageview" : "event",
		name,
		receivedAt,
		properties,
	});

	beforeAll(async () => {
		fresh = await makeSite("register-fresh", {
			max_event_names: 2,
			max_property_keys: 2,
		});
	});

	it("adds a new name or key in the transaction of its events, and keeps the first time it was seen", async () => {
		const store = new PgEventStore(scratch().pool);
		const first = new Date(Date.now() - 60_000);
		await store.insertBatch([
			browser(fresh.id, "first", { a: VALUE }, first),
			browser(fresh.id, null, { b: 1 }, first),
		]);
		await store.insertBatch([browser(fresh.id, "first", { a: "x" })]);
		expect(await registerOf(fresh.id)).toEqual({
			names: [{ name: "first", first_seen_at: first }],
			keys: [
				{ key: "a", first_seen_at: first },
				{ key: "b", first_seen_at: first },
			],
		});
		// A batch the database refuses writes nothing, register rows included.
		await expect(
			store.insertBatch([
				browser(fresh.id, "refused", { c: 1 }),
				{ ...browser(fresh.id, "refused", {}), siteId: randomUUID() },
			]),
		).rejects.toMatchObject({ name: "DataRefusedError" });
		expect((await registerOf(fresh.id)).names).toHaveLength(1);
	});

	it("registers the names and keys of the server events the store writes", async () => {
		const store = new PgEventStore(scratch().pool);
		const result = await store.insertServerEvents(
			[
				{
					siteId: fresh.id,
					type: "event",
					name: "invoice_paid",
					receivedAt: new Date(),
					properties: { amount: 3, currency: "EUR" },
					userId: "acct_1",
					idempotencyKey: randomUUID(),
				},
			],
			new Date(),
		);
		expect(result.inserted).toBe(1);
		const held = await registerOf(fresh.id);
		expect(held.names.map((row) => row.name)).toEqual([
			"first",
			"invoice_paid",
		]);
		expect(held.keys.map((row) => row.key)).toEqual([
			"a",
			"amount",
			"b",
			"currency",
		]);
	});

	it("names the places of the server events it wrote, and a duplicate adds nothing", async () => {
		const store = new PgEventStore(scratch().pool);
		const key = randomUUID();
		const event = {
			siteId: fresh.id,
			type: "event",
			name: "order_placed",
			receivedAt: new Date(),
			properties: { total: 1 },
			userId: "acct_1",
			idempotencyKey: key,
		};
		expect(await store.insertServerEvents([event], new Date())).toEqual({
			inserted: 1,
			duplicates: 0,
			refused: 0,
			written: [0],
		});
		// The same key with another name and key, beside a new event.
		const result = await store.insertServerEvents(
			[
				{ ...event, idempotencyKey: randomUUID(), properties: {} },
				{ ...event, name: "reused", properties: { reused_key: 1 } },
			],
			new Date(),
		);
		expect(result).toEqual({
			inserted: 1,
			duplicates: 1,
			refused: 0,
			written: [0],
		});
		const held = await registerOf(fresh.id);
		expect(held.names.map((row) => row.name)).not.toContain("reused");
		expect(held.keys.map((row) => row.key)).not.toContain("reused_key");
	});

	it("reads one site's register only", async () => {
		const store = new PgEventStore(scratch().pool);
		expect(await store.readRegister(wall.id)).toEqual({
			names: ["other"],
			keys: ["only_here"],
		});
	});
});

describe("the register across a restart (#180)", () => {
	/** One process of the server, with its own register in memory. */
	function boot() {
		const { logger } = captureLogger();
		const pool = scratch().pool;
		const store = new PgEventStore(pool);
		const buffer = createEventBuffer({ store, logger });
		const dropStore = new PgDropStore(pool);
		const drops = createDropCounter({ store: dropStore, logger });
		const owners = new PgOwnerStore(pool);
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				logger,
				store,
				sink: buffer,
				sites: new PgSiteStore(pool),
				owners,
				drops,
				dropStore,
				register: createNameRegister({ store }),
			}),
		);
		const send = async (body: unknown) => {
			const res = await requestFromPeer(app, "198.51.100.9", "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
				},
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(202);
		};
		return { app, buffer, drops, owners, send };
	}

	const custom = (
		site: Site,
		name: string,
		properties: Record<string, unknown> = {},
	) => ({
		site: site.siteKey,
		type: "event",
		name,
		url: `https://${site.slug}.test/`,
		properties,
	});

	it("is loaded by a new server on the same database, which refuses what is new at the cap and takes what is known", async () => {
		const site = await makeSite("register-restart", {
			max_event_names: 2,
			max_property_keys: 1,
		});
		const first = boot();
		await first.send(custom(site, "one", { k: VALUE }));
		await first.send(custom(site, "two"));
		await first.send(custom(site, "three", { other: 1 }));
		await first.buffer.drain();
		await first.drops.drain();

		const second = boot();
		await second.send(custom(site, "four"));
		await second.send(custom(site, "two", { k: 1, other: 2 }));
		await second.send(custom(site, "one"));
		await second.buffer.drain();
		await second.drops.drain();

		const stored = await scratch().pool.query<{
			name: string;
			properties: object;
		}>("select name, properties from events where site_id = $1 order by id", [
			site.id,
		]);
		expect(stored.rows).toEqual([
			{ name: "one", properties: { k: VALUE } },
			{ name: "two", properties: {} },
			{ name: "two", properties: { k: 1 } },
			{ name: "one", properties: {} },
		]);
		const held = await registerOf(site.id);
		expect(held.names.map((row) => row.name)).toEqual(["one", "two"]);
		expect(held.keys.map((row) => row.key)).toEqual(["k"]);

		// Each drop is counted with its reason, and the route reads it back.
		const owner = await ownerSession(second.owners);
		const res = await requestFromPeer(
			second.app,
			"127.0.0.1",
			`/v1/sites/${site.id}/drops`,
			{ headers: owner.headers },
		);
		expect(res.status).toBe(200);
		// biome-ignore lint/suspicious/noExplicitAny: an answer read by a test
		const body: any = await res.json();
		expect(body.reasons).toEqual(
			expect.arrayContaining([
				{ reason: "event_name_cap", count: 2 },
				{ reason: "property_key_cap", count: 1 },
			]),
		);
		expect(body.total).toBe(3);
	});
});
