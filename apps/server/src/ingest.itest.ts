import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	get,
	serveApp,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * Ingest from request to row to count, on a real database, with real sites.
 * the tests read the rows back with a query of their own.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
let port = 0;
let close: () => Promise<void> = async () => {};
let buffer: EventBuffer;
let a: Site;
let b: Site;
let archived: Site;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test", "www.a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	archived = await sites.create({
		...base,
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(archived.id, { archived: true });
	const store = new PgEventStore(scratch().pool);
	// The real buffer, as the server has it. A 202 means accepted into memory,
	// so a test that reads the table waits for the flush first.
	buffer = createEventBuffer({ store, logger: captureLogger().logger });
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sink: buffer,
			sites,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
	await buffer.drain();
});

/** Writes what is waiting. Bounded, so a stuck flush fails the test. */
async function settle() {
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
}

const post = (
	body: unknown,
	headers: Record<string, string> = {
		"content-type": "text/plain;charset=UTF-8",
	},
) => {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	return get(port, "/api/event", {
		method: "POST",
		headers: {
			"user-agent": BROWSER_USER_AGENT,
			...headers,
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
};

const rows = async () => {
	await settle();
	return (
		await scratch().pool.query(
			"select site_id, type, name, received_at, properties, underlying_kind, declared_bot from events order by id",
		)
	).rows;
};

const total = async () => {
	await settle();
	const found = await scratch().pool.query(
		"select count(*)::int as n from events where type = 'pageview'",
	);
	return found.rows[0].n as number;
};

const view = (site: Site, over: Record<string, unknown> = {}) => ({
	site: site.siteKey,
	type: "pageview",
	url: "https://a.test/p?q=1#h",
	...over,
});

describe("ingest to totals on Postgres", () => {
	it("starts at zero", async () => {
		expect(await total()).toBe(0);
	});

	it("stores a text/plain page view for its site and counts it", async () => {
		const before = Date.now();
		const res = await post(view(a));
		expect(res.status).toBe(202);
		expect(res.body.length).toBe(0);
		const stored = await rows();
		expect(stored).toHaveLength(1);
		expect(stored[0].site_id).toBe(a.id);
		expect(stored[0].type).toBe("pageview");
		expect(stored[0].name).toBeNull();
		expect(stored[0].received_at.getTime()).toBeGreaterThanOrEqual(
			before - 1000,
		);
		expect(await total()).toBe(1);
	});

	it("stores a JSON custom event for site B with its name", async () => {
		const res = await post(
			{ site: b.siteKey, type: "event", name: "signup", properties: { p: 1 } },
			{ "content-type": "application/json" },
		);
		expect(res.status).toBe(202);
		const stored = await rows();
		expect(stored).toHaveLength(2);
		expect(stored[1].site_id).toBe(b.id);
		expect(stored[1].type).toBe("event");
		expect(stored[1].name).toBe("signup");
		// The total counts page views only.
		expect(await total()).toBe(1);
	});

	it("stores nothing for a bad body, an unknown key, an archived site or the old skeleton body", async () => {
		const bodies = [
			"",
			"{nope",
			{ type: "pageview" },
			view(a, { site: `mm_${"0".repeat(32)}` }),
			view(archived),
			view(a, { url: "javascript:1" }),
			{ ...view(a), pad: "x".repeat(9_000) },
		];
		for (const body of bodies) {
			const res = await post(body);
			expect(res.status).toBe(202);
			expect(res.body.length).toBe(0);
		}
		expect(await rows()).toHaveLength(2);
	});

	it("stores the properties and keeps the url, the referrer and any client time out of the table", async () => {
		const m = `mk${randomBytes(8).toString("hex")}`;
		const res = await post(
			view(a, {
				url: `https://a.test/${m}?q=${m}#${m}`,
				referrer: `https://r.test/${m}`,
				properties: { [m]: m },
				time: "2001-01-01T00:00:00Z",
			}),
		);
		expect(res.status).toBe(202);
		const stored = await rows();
		expect(stored).toHaveLength(3);
		// The key and the value of the one property are the only places the
		// marker may appear. The url, the referrer and the time are not stored.
		const withoutProperties = stored.map(({ properties: _p, ...rest }) => rest);
		expect(JSON.stringify(withoutProperties)).not.toContain(m);
		expect(stored[2].properties).toEqual({ [m]: m });
		expect(stored.every((row) => row.underlying_kind === null)).toBe(true);
		expect(stored.every((row) => row.declared_bot === null)).toBe(true);
		expect(stored[1].properties).toEqual({ p: 1 });
		expect(stored[0].properties).toEqual({});
		expect(stored[2].received_at.getFullYear()).toBeGreaterThan(2020);
		const columns = await scratch().pool.query(
			"select column_name from information_schema.columns where table_name = 'events' order by 1",
		);
		expect(columns.rows.map((r) => r.column_name)).toEqual([
			"declared_bot",
			"has_click_id",
			"hostname",
			"id",
			// The effective actor kind (#249).
			"kind",
			"name",
			"origin",
			"params",
			"path",
			"properties",
			"received_at",
			"session_id",
			"site_id",
			"type",
			// Only overridden server events retain their prior kind (#254).
			"underlying_kind",
			"user_id",
			"visitor_id",
		]);
		expect(await total()).toBe(2);
	});

	it("keeps the events of two sites apart when they arrive at once", async () => {
		await scratch().pool.query("delete from events");
		const sends: Promise<unknown>[] = [];
		for (let i = 0; i < 30; i++) {
			sends.push(post(view(a)));
			sends.push(post({ site: b.siteKey, type: "event", name: `n${i}` }));
		}
		await Promise.all(sends);
		const stored = await rows();
		expect(stored).toHaveLength(60);
		expect(
			stored
				.filter((r) => r.site_id === a.id)
				.every((r) => r.type === "pageview"),
		).toBe(true);
		expect(
			stored.filter((r) => r.site_id === b.id).every((r) => r.type === "event"),
		).toBe(true);
		expect(stored.filter((r) => r.site_id === a.id)).toHaveLength(30);
	});

	it("finds a site by key and by host name, and answers CORS for a stored host", async () => {
		const sites = new PgSiteStore(scratch().pool);
		expect((await sites.findBySiteKey(a.siteKey))?.id).toBe(a.id);
		expect(await sites.findBySiteKey("mm_nope")).toBeNull();
		expect((await sites.findByHostname("www.a.test"))?.id).toBe(a.id);
		expect((await sites.findByHostname("old.test"))?.archivedAt).not.toBeNull();
		expect(await sites.findByHostname("nowhere.test")).toBeNull();
		const res = await get(port, "/api/event", {
			method: "OPTIONS",
			headers: { origin: "https://WWW.a.test.:8443" },
		});
		expect(res.status).toBe(204);
		expect(res.headers["access-control-allow-origin"]).toBe(
			"https://www.a.test:8443",
		);
		const none = await get(port, "/api/event", {
			method: "OPTIONS",
			headers: { origin: "http://old.test" },
		});
		expect(none.headers["access-control-allow-origin"]).toBeUndefined();
	});
});

describe("text the database cannot store", () => {
	const tag = () => `p${Math.random().toString(36).slice(2, 8)}`;

	// The characters are written as JSON escapes, so the request body holds
	// the six characters of the escape and the parsed value holds the NUL.
	const poisons: [string, string][] = [
		["a NUL in a property value", '{"message":"a\\u0000b"}'],
		["a lone surrogate in a property value", '{"message":"a\\ud800b"}'],
		["a NUL in a property key", '{"a\\u0000b":"x"}'],
	];

	for (const [label, properties] of poisons) {
		it(`still stores the event sent after ${label}`, async () => {
			const first = tag();
			const second = tag();
			const poison = `{"site":"${a.siteKey}","type":"event","name":"${tag()}","url":"https://a.test/2","properties":${properties}}`;
			await post(
				`{"site":"${a.siteKey}","type":"event","name":"${first}","url":"https://a.test/1"}`,
			);
			expect((await post(poison)).status).toBe(202);
			expect(
				(
					await post(
						`{"site":"${a.siteKey}","type":"event","name":"${second}","url":"https://a.test/3"}`,
					)
				).status,
			).toBe(202);
			const names = (await rows()).map((r) => r.name);
			expect(names).toContain(first);
			expect(names).toContain(second);
		});
	}

	it("refuses the poison at the schema, so it never reaches the buffer", async () => {
		const before = buffer.counters();
		const name = tag();
		await post(
			`{"site":"${a.siteKey}","type":"event","name":"${name}","properties":{"m":"a\\u0000b"}}`,
		);
		await settle();
		expect((await rows()).map((r) => r.name)).not.toContain(name);
		expect(buffer.counters().droppedUnstorable).toBe(before.droppedUnstorable);
		expect(buffer.counters().failedFlushes).toBe(before.failedFlushes);
	});

	it("stores the same characters in an address, a campaign value and the rest of a referrer, after cleaning", async () => {
		const marker = tag();
		for (const bad of ["%00", "%ED%A0%80", "\\u0000", "\\ud800"]) {
			const res = await post(
				`{"site":"${a.siteKey}","type":"pageview","url":"https://a.test/${marker}${bad}x?utm_campaign=c${bad}d","referrer":"https://r.example/p${bad}x?q=${bad}"}`,
			);
			expect(res.status).toBe(202);
		}
		await post(
			`{"site":"${a.siteKey}","type":"event","name":"${marker}-after","url":"https://a.test/ok"}`,
		);
		await settle();
		expect(buffer.counters().droppedUnstorable).toBe(0);
		expect(buffer.counters().failedFlushes).toBe(0);
		expect((await rows()).map((r) => r.name)).toContain(`${marker}-after`);
		const stored = await scratch().pool.query(
			"select count(*)::int as n from events where path like $1",
			[`/${marker}%`],
		);
		expect(stored.rows[0].n).toBe(4);
	});
});
