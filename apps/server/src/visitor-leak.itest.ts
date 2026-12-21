import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAddressWatch } from "./address-watch.js";
import { createApp } from "./app.js";
import { createTrustedProxies } from "./client-address.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { createIngestLimiter, INGEST_LIMITS } from "./ingest-limits.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * The address and the user agent never reach the database or a log line.
 *
 * A full ingest cycle goes through the real app, the real visitor module and
 * buffer, and a real database. The planted address is the socket address (the
 * test calls the app in process, so it can choose the peer) and sits again in
 * `X-Forwarded-For`, `X-Real-IP` and `Forwarded`. A planted user agent is sent
 * too. After the flush every column of every table is read as text, and
 * every log line is read, and neither value may appear in either. The search
 * covers the text of a value and its bytes in hexadecimal.
 *
 * Since #66 the same address then floods the site past its limit on rate.
 * The limit hashes the address in memory and counts each drop by site, day
 * and reason in `ingest_drops`, and the address is in no row and no line
 * after that either.
 *
 * Since #89 the same holds for a page request a site's server reports on
 * `POST /v1/page-requests`, where the address and the user agent arrive as
 * fields of the body. It was seen to fail with the address stored as a
 * property of the event.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");

const marker = "PlantedAgent/" + randomBytes(5).toString("hex");
const planted = {
	socket: "203.0.113.141",
	forwarded: "203.0.113.142",
	userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64; ${marker}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.7281.999 Safari/537.36`,
};

let site: Site;
let buffer: EventBuffer;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
		slug: "leak",
		name: "Leak",
		hostnames: ["leak.test"],
	});
});
afterAll(async () => {
	await buffer?.drain();
});

async function cycle(trusted: string[]) {
	const { logger, lines } = captureLogger();
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger });
	const sites = new PgSiteStore(scratch().pool);
	const drops = createDropCounter({
		store: new PgDropStore(scratch().pool),
		logger,
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger,
			store,
			sink: buffer,
			sites,
			drops,
			// The clock of the limits stands still, so the count is exact.
			ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0),
			visitors: createVisitorResolver({
				country: (address) =>
					address === planted.forwarded
						? "NO"
						: address === planted.socket
							? "SE"
							: "unknown",
				store,
				trusted: createTrustedProxies(trusted),
				watch: createAddressWatch({ logger }),
			}),
		}),
	);
	for (let i = 0; i < 60; i++) {
		const res = await requestFromPeer(app, planted.socket, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": planted.userAgent,
				"sec-ch-ua-platform": "Android",
				"sec-ch-ua-model": "HiddenModel",
				"x-forwarded-for": `${planted.forwarded}, ${planted.socket}`,
				"x-real-ip": planted.forwarded,
				forwarded: `for=${planted.forwarded}`,
			},
			body: JSON.stringify({
				site: site.siteKey,
				type: i % 5 === 4 ? "event" : "pageview",
				...(i % 5 === 4 ? { name: "signup" } : { url: "https://leak.test/p" }),
			}),
		});
		expect(res.status).toBe(202);
	}
	// A flood from the same address, past the default burst of 300 (#66).
	for (let i = 0; i < 300; i++) {
		const res = await requestFromPeer(app, planted.socket, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": planted.userAgent,
				"sec-ch-ua-platform": "Android",
				"sec-ch-ua-model": "HiddenModel",
				"x-forwarded-for": `${planted.forwarded}, ${planted.socket}`,
			},
			body: JSON.stringify({
				site: site.siteKey,
				type: "pageview",
				url: "https://leak.test/flood",
			}),
		});
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("");
	}
	await drops.drain();
	for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
		await buffer.flush();
	}
	expect(buffer.counters().buffered).toBe(0);
	await buffer.drain();
	return lines;
}

const hex = (value: string) => Buffer.from(value, "utf8").toString("hex");

describe("a full ingest cycle with a planted address and user agent", () => {
	it.each([
		["no trusted proxy", [] as string[]],
		["the peer is a trusted proxy", ["203.0.113.141"]],
	])(
		"leaves them out of every row and every log line, with %s",
		async (_what, trusted) => {
			const lines = await cycle(trusted);
			const dump = await dumpDatabase(scratch());
			const logs = lines.join("\n");
			// The cycle ran. Rows and sessions exist, and the warning was logged.
			expect(dump.includes("-- public.events (")).toBe(true);
			const events = await scratch().pool.query(
				"select count(*)::int as n from events where session_id is not null and visitor_id is not null",
			);
			expect(events.rows[0].n).toBeGreaterThanOrEqual(60);
			const sessions = await scratch().pool.query(
				"select count(*)::int as n from sessions",
			);
			expect(sessions.rows[0].n).toBeGreaterThan(0);
			// The flood was limited and counted, with its reason and nothing else.
			const counted = await scratch().pool.query(
				"select site_id, reason, count::int as count from ingest_drops",
			);
			expect(counted.rows).toEqual([
				{ site_id: site.id, reason: "address_rate", count: 60 },
			]);
			expect(
				lines.filter((l) => JSON.parse(l).event === "one_address_raised"),
			).toHaveLength(1);
			for (const [name, value] of Object.entries(planted)) {
				expect(dump.includes(value), `${name} in a row`).toBe(false);
				expect(dump.includes(hex(value)), `${name} bytes in a row`).toBe(false);
				expect(logs.includes(value), `${name} in a log line`).toBe(false);
			}
			for (const part of [
				marker,
				"7281.999",
				"HiddenModel",
				"Win64",
				"AppleWebKit",
			]) {
				expect(dump.includes(part)).toBe(false);
				expect(logs.includes(part)).toBe(false);
			}
			const reduced = await scratch().pool.query(
				"select distinct country,device,browser,browser_major,os,os_major from sessions",
			);
			expect(reduced.rows).toEqual([
				{
					country: trusted.length ? "NO" : "SE",
					device: "desktop",
					browser: "Chrome",
					browser_major: 133,
					os: "Windows",
					os_major: 10,
				},
			]);
			// Not even its pieces.
			expect(dump.includes("203.0.113")).toBe(false);
			expect(logs.includes("203.0.113")).toBe(false);
			await scratch().pool.query("delete from events");
			await scratch().pool.query("delete from sessions");
			await scratch().pool.query("delete from ingest_drops");
		},
	);
});

describe("a page request a site's server reports, with a planted address and user agent (#89)", () => {
	// An IPv4 address, and an IPv6 address written in full, whose bucket of
	// the limits is its /64 and whose stored forms would be compressed.
	it.each([
		["IPv4", "203.0.113.151", ["203.0.113"]],
		[
			"IPv6",
			"2001:0db8:0000:0005:0000:0000:0000:0151",
			["2001:db8", "2001:0db8", "db8:0:5", "::151"],
		],
	])(
		"leaves an %s address and the user agent out of every row, every log line and every answer, and stores the page with a visitor",
		async (_kind, address, pieces) => {
			const reported = {
				address,
				userAgent: `PlantedAgent/${randomBytes(5).toString("hex")}`,
			};
			const { logger, lines } = captureLogger();
			const store = new PgEventStore(scratch().pool);
			buffer = createEventBuffer({ store, logger });
			const drops = createDropCounter({
				store: new PgDropStore(scratch().pool),
				logger,
			});
			const owners = new PgOwnerStore(scratch().pool);
			const session = await ownerSession(owners);
			const app = createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					logger,
					store,
					sink: buffer,
					sites: new PgSiteStore(scratch().pool),
					owners,
					drops,
					ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0),
					visitors: createVisitorResolver({
						country: (ip) =>
							ip === "203.0.113.151"
								? "NO"
								: ip === "2001:db8:0:5::151"
									? "FI"
									: "unknown",
						store,
						watch: createAddressWatch({ logger }),
					}),
				}),
			);
			// Past the default burst of 300 of the reported address (#66).
			for (let i = 0; i < 320; i++) {
				const body = JSON.stringify({
					site: site.siteKey,
					url: `https://leak.test/p${i % 7}`,
					referrer: "https://search.test/",
					address: reported.address,
					user_agent: reported.userAgent,
				});
				const res = await requestFromPeer(
					app,
					"198.51.100.9",
					"/v1/page-requests",
					{
						method: "POST",
						headers: {
							...session.headers,
							"content-type": "application/json",
							"content-length": String(Buffer.byteLength(body)),
						},
						body,
					},
				);
				expect(res.status).toBe(202);
				const answer = await res.text();
				expect(answer).not.toContain(reported.address);
				expect(answer).not.toContain(reported.userAgent);
			}
			await drops.drain();
			for (let i = 0; i < 50 && buffer.counters().buffered > 0; i++) {
				await buffer.flush();
			}
			await buffer.drain();
			const dump = await dumpDatabase(scratch());
			const logs = lines.join("\n");
			const events = await scratch().pool.query(
				"select count(*)::int as n from events where origin = 'request' and session_id is not null and visitor_id is not null",
			);
			expect(events.rows[0].n).toBe(300);
			expect(
				(
					await scratch().pool.query(
						"select distinct country,browser,device,os from sessions",
					)
				).rows,
			).toEqual([
				{
					country: _kind === "IPv4" ? "NO" : "FI",
					browser: "unknown",
					device: "unknown",
					os: "unknown",
				},
			]);
			const counted = await scratch().pool.query(
				"select reason, count::int as count from ingest_drops",
			);
			expect(counted.rows).toEqual([{ reason: "address_rate", count: 20 }]);
			for (const [name, value] of Object.entries(reported)) {
				expect(dump.includes(value), `${name} in a row`).toBe(false);
				expect(dump.includes(hex(value)), `${name} bytes in a row`).toBe(false);
				expect(logs.includes(value), `${name} in a log line`).toBe(false);
			}
			for (const piece of pieces) {
				expect(dump.includes(piece), piece).toBe(false);
				expect(logs.includes(piece), piece).toBe(false);
			}
			await scratch().pool.query("delete from events");
			await scratch().pool.query("delete from sessions");
			await scratch().pool.query("delete from ingest_drops");
		},
	);
});
