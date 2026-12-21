import { resolve } from "node:path";
import type { DropReason, TrafficRule } from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	ownerSession,
	requestFromPeer,
	type TestSession,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * A page that the script sends and the site's server reports (#89), when a
 * traffic rule (#114) matches one arrival or both, on a real database, in
 * both orders. A page ends either stored once or counted under a rule once,
 * never both and never neither. An address rule and a user agent rule match
 * both arrivals, because the site's backend passes on the visitor's address
 * and user agent. A marker rule matches the browser's arrival, and the
 * report's only when the backend passes the marker on, which the tests below
 * do one way and the other.
 *
 * - Both match: the first is counted under the rule, the second is the same
 *   page and is dropped as `duplicate_page_view`.
 * - The marked browser first: counted under the rule, and the server's
 *   report of it is dropped as `duplicate_page_view`.
 * - The server's report first, without the marker: it is stored, and the
 *   marked browser's page view of it is dropped as
 *   `duplicate_marked_page_view` (#289), not counted under the rule and not
 *   turned into a browser row. That is a
 *   setup mistake since the recheck of #114: a site's backend passes the
 *   marker on with its report, and then both arrivals match, in either order.
 *
 * Nothing of the site's own traffic raises the time of its latest event.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const logs = captureLogger();
let app: ReturnType<typeof createApp>;
let buffer: EventBuffer;
let owner: TestSession;
const drops: [string | null, DropReason][] = [];
const traffic: [string, string][] = [];

const OFFICE = "203.0.113.40";
const HOME = "198.51.100.40";
const PINGER = `${BROWSER_USER_AGENT} molted-pinger/1.0`;
const RULES: TrafficRule[] = [
	{ name: "office", action: "internal", address: "203.0.113.0/24" },
	{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	{ name: "e2e", action: "internal", marker: "e2e-run" },
];

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const store = new PgEventStore(scratch().pool);
	buffer = createEventBuffer({ store, logger: logs.logger });
	const owners = new PgOwnerStore(scratch().pool);
	owner = await ownerSession(owners);
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			logger: logs.logger,
			store,
			sink: buffer,
			sites: new PgSiteStore(scratch().pool),
			owners,
			visitors: createVisitorResolver({ store }),
			drops: { note: (siteId, reason) => drops.push([siteId, reason]) },
			trafficCounts: { note: (siteId, rule) => traffic.push([siteId, rule]) },
		}),
	);
});
afterAll(async () => {
	await buffer.drain();
});

async function newSite(slug: string): Promise<Site> {
	const site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { traffic_rules: RULES },
		slug,
		name: slug,
		hostnames: [`${slug}.test`],
	});
	// The site has reported a page in this process, as a site that runs both
	// has, so its pages are matched (#89). Another visitor, another page.
	await report(site, "192.0.2.200", BROWSER_USER_AGENT, "/primer");
	return site;
}

async function report(
	site: Site,
	address: string,
	agent: string,
	path: string,
	marker?: string,
) {
	const text = JSON.stringify({
		site: site.siteKey,
		url: `https://${site.slug}.test${path}`,
		address,
		user_agent: agent,
		...(marker === undefined ? {} : { marker }),
	});
	const res = await requestFromPeer(app, "198.51.100.9", "/v1/page-requests", {
		method: "POST",
		headers: {
			...owner.headers,
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(text)),
		},
		body: text,
	});
	expect(res.status).toBe(202);
	return ((await res.json()) as { outcome: string }).outcome;
}

async function fromBrowser(
	site: Site,
	address: string,
	agent: string,
	path: string,
	marker?: string,
) {
	const res = await requestFromPeer(app, address, "/api/event", {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": agent },
		body: JSON.stringify({
			site: site.siteKey,
			type: "pageview",
			url: `https://${site.slug}.test${path}`,
			...(marker === undefined ? {} : { marker }),
		}),
	});
	expect(res.status).toBe(202);
}

/** What one page left: its rows, its counts under a rule and as a duplicate. */
async function outcome(site: Site, path: string) {
	await buffer.settle();
	const rows = await scratch().pool.query(
		"select origin from events where site_id = $1 and path = $2",
		[site.id, path],
	);
	const latest = await scratch().pool.query(
		"select count(*)::int as n from site_latest_events where site_id = $1 and origin = 'browser'",
		[site.id],
	);
	return {
		stored: rows.rows.map((row) => row.origin as string),
		internal: traffic.filter(([id]) => id === site.id).map(([, rule]) => rule),
		duplicates: drops.filter(
			([id, reason]) =>
				id === site.id &&
				(reason === "duplicate_page_view" ||
					reason === "duplicate_marked_page_view"),
		).length,
		marked: drops.filter(
			([id, reason]) =>
				id === site.id && reason === "duplicate_marked_page_view",
		).length,
		browserFreshness: latest.rows[0].n as number,
	};
}

type Matcher = "address" | "user agent" | "marker";
const senders: Record<
	Matcher,
	{ address: string; agent: string; marker?: string; rule: string }
> = {
	address: { address: OFFICE, agent: BROWSER_USER_AGENT, rule: "office" },
	"user agent": { address: HOME, agent: PINGER, rule: "uptime" },
	marker: {
		address: HOME,
		agent: BROWSER_USER_AGENT,
		marker: "e2e-run",
		rule: "e2e",
	},
};

let n = 0;
describe("a page of the site's own traffic that the script sends and the server reports (#114, #89)", () => {
	for (const matcher of ["address", "user agent", "marker"] as const) {
		for (const order of ["browser first", "report first"] as const) {
			it(`by ${matcher}, ${order}: stored once or counted under the rule once, never both and never neither`, async () => {
				const site = await newSite(`pair-${++n}`);
				const s = senders[matcher];
				const browser = () =>
					fromBrowser(site, s.address, s.agent, "/page", s.marker);
				const server = () => report(site, s.address, s.agent, "/page");
				if (order === "browser first") {
					await browser();
					await server();
				} else {
					await server();
					await browser();
				}
				const left = await outcome(site, "/page");
				// Exactly one of the two, and the other arrival is the duplicate.
				expect(left.duplicates).toBe(1);
				if (matcher === "marker" && order === "report first") {
					// This report does not pass the marker on, which is a setup
					// mistake, so it is stored. The marked page view of it is the
					// duplicate, and is not counted under the rule. It is counted
					// apart, for the marker_rules check of doctor (#289).
					expect(left.stored).toEqual(["request"]);
					expect(left.internal).toEqual([]);
					expect(left.marked).toBe(1);
				} else {
					expect(left.stored).toEqual([]);
					expect(left.internal).toEqual([s.rule]);
					expect(left.marked).toBe(0);
				}
				// The site's own traffic raises no time of a browser event.
				expect(left.browserFreshness).toBe(0);
			});
		}
	}

	for (const order of ["browser first", "report first"] as const) {
		it(`by marker passed on by the site's backend too, ${order}: counted under the rule once, nothing stored (recheck)`, async () => {
			const site = await newSite(`pair-marked-${order.split(" ")[0]}`);
			const browser = () =>
				fromBrowser(site, HOME, BROWSER_USER_AGENT, "/marked", "e2e-run");
			const server = () =>
				report(site, HOME, BROWSER_USER_AGENT, "/marked", "e2e-run");
			if (order === "browser first") {
				await browser();
				expect(await server()).toBe("duplicate");
			} else {
				expect(await server()).toBe("internal");
				await browser();
			}
			const left = await outcome(site, "/marked");
			expect(left.stored).toEqual([]);
			expect(left.internal).toEqual(["e2e"]);
			expect(left.duplicates).toBe(1);
			expect(left.marked).toBe(0);
			expect(left.browserFreshness).toBe(0);
			// No session was made for the page.
			const sessions = await scratch().pool.query(
				"select count(*)::int as n from sessions where site_id = $1 and entry_page = '/marked'",
				[site.id],
			);
			expect(sessions.rows[0].n).toBe(0);
		});
	}

	it("still stores a page of a visitor no rule names, from both, once", async () => {
		const site = await newSite("pair-plain");
		await fromBrowser(site, HOME, BROWSER_USER_AGENT, "/plain");
		await report(site, HOME, BROWSER_USER_AGENT, "/plain");
		const left = await outcome(site, "/plain");
		expect(left.stored).toEqual(["browser"]);
		expect(left.internal).toEqual([]);
		expect(left.duplicates).toBe(1);
	});

	it("counts a page whose report was turned into the browser's row once in what a share is measured against", async () => {
		const site = await newSite("pair-flip");
		await report(site, HOME, BROWSER_USER_AGENT, "/flip");
		await fromBrowser(site, HOME, BROWSER_USER_AGENT, "/flip");
		const left = await outcome(site, "/flip");
		expect(left.stored).toEqual(["browser"]);
		const store = new PgEventStore(scratch().pool);
		const now = Date.now();
		// The primer's report and the flipped page, each once. The flipped page
		// is a browser row, because the script ran (#273).
		expect(
			await store.countJudgedEvents({
				siteId: site.id,
				from: new Date(now - 3_600_000),
				to: new Date(now + 3_600_000),
			}),
		).toEqual({ judged: 2, browser: 1, declared: 0 });
	});

	it("answers a reported request a rule matches as internal", async () => {
		const site = await newSite("pair-answer");
		expect(await report(site, OFFICE, BROWSER_USER_AGENT, "/answer")).toBe(
			"internal",
		);
		expect(await report(site, HOME, PINGER, "/answer-2")).toBe("internal");
		const left = await outcome(site, "/answer");
		expect(left.stored).toEqual([]);
		expect(left.internal).toEqual(["office", "uptime"]);
	});
});
