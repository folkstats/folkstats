import type { DropReason, TrafficRule } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import { createTrustedProxies } from "./client-address.js";
import type { SessionRecord } from "./store/event-store.js";
import type { SiteSettings } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	fakeSiteStore,
	fakeStore,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { createVisitorResolver, type VisitorResolver } from "./visitors.js";

/**
 * The traffic rules on every kind of browser request (#114, review). A
 * marked build sends an identify and asks for its ids too, and by address
 * and user agent those could reach an unmarked session of its own or of a
 * colleague behind the same address. So an identify that a rule matches is
 * counted under the rule and does nothing else, and an ids question that a
 * rule matches answers null. Each matcher on each kind of request.
 *
 * And the consent check of `doctor` must still see the operator's own setup
 * traffic: an event or an identify that a rule matches on a site that
 * requires consent, without the mark, is still counted as `consent_missing`.
 */

const PINGER = "molted-pinger/1.0";
const PEER = "198.51.100.7";
const OFFICE = "203.0.113.9";
const RULES: TrafficRule[] = [
	{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	{ name: "office", action: "internal", address: "203.0.113.0/24" },
	{ name: "e2e", action: "internal", marker: "e2e-run" },
];
const SESSION_ID = "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b";

async function setup(settings: Partial<SiteSettings> = {}) {
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { traffic_rules: RULES, ...settings },
	});
	const store = fakeStore();
	const drops: [string | null, DropReason][] = [];
	const traffic: [string, string][] = [];
	const asked: string[] = [];
	const real = createVisitorResolver({
		store,
		trusted: createTrustedProxies([]),
	});
	// An open session for every address and user agent, as a colleague's or
	// the browser's own unmarked one would be.
	const visitors: VisitorResolver = {
		...real,
		openSession: async (input): Promise<SessionRecord> => {
			asked.push(input.siteId);
			const at = new Date("2026-12-10T10:00:00.000Z");
			return {
				id: SESSION_ID,
				siteId: input.siteId,
				visitorId: Buffer.alloc(16, 1),
				startedAt: at,
				lastActivityAt: at,
				entryPage: "/",
				exitPage: "/",
				pageviews: 1,
				events: 1,
				source: null,
			};
		},
	};
	const identified: string[] = [];
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			store,
			visitors,
			drops: { note: (siteId, reason) => drops.push([siteId, reason]) },
			trafficCounts: { note: (siteId, rule) => traffic.push([siteId, rule]) },
			// Only the browser path is asked here, so the rest is never called.
			identifier: {
				fromBrowser: async (input: { userId: string }) => {
					identified.push(input.userId);
					return "no_session";
				},
			} as unknown as AppOptions["identifier"],
		}),
	);
	const post = async (
		body: Record<string, unknown>,
		agent = BROWSER_USER_AGENT,
		peer = PEER,
	) => {
		const res = await requestFromPeer(app, peer, "/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": agent },
			body: JSON.stringify({ site: site.siteKey, ...body }),
		});
		expect(res.status).toBe(202);
		await new Promise((done) => setImmediate(done));
	};
	const ids = async (
		query: string,
		agent = BROWSER_USER_AGENT,
		peer = PEER,
	) => {
		const res = await requestFromPeer(
			app,
			peer,
			`/api/event?site=${site.siteKey}${query}`,
			{ method: "GET", headers: { "user-agent": agent } },
		);
		expect(res.status).toBe(200);
		return ((await res.json()) as { ids: unknown }).ids;
	};
	return { site, drops, traffic, identified, asked, post, ids };
}

const identify = (more: Record<string, unknown> = {}) => ({
	type: "identify",
	user_id: "test-user",
	// The shape of a proof, so only the identifier would judge it. Built at
	// run time, since it looks like a token.
	proof: ["v1", "1", `${"A".repeat(42)}A`].join("."),
	...more,
});

describe("an identify that a traffic rule matches (#114, review)", () => {
	it("is counted under the rule and does nothing else, for each matcher", async () => {
		const t = await setup();
		await t.post(identify({ marker: "e2e-run" }));
		await t.post(identify(), PINGER);
		await t.post(identify(), BROWSER_USER_AGENT, OFFICE);
		expect(t.traffic).toEqual([
			[t.site.id, "e2e"],
			[t.site.id, "uptime"],
			[t.site.id, "office"],
		]);
		expect(t.identified).toEqual([]);
		expect(t.drops).toEqual([]);
	});

	it("goes on as before when no rule matches", async () => {
		const t = await setup();
		await t.post(identify({ marker: "other" }));
		expect(t.traffic).toEqual([]);
		expect(t.identified).toEqual(["test-user"]);
	});
});

describe("an ids question that a traffic rule matches (#114, review)", () => {
	it("answers null for each matcher, and the ids otherwise", async () => {
		const t = await setup();
		expect(await t.ids("")).not.toBeNull();
		expect(await t.ids("&marker=e2e-run")).toBeNull();
		expect(await t.ids("", PINGER)).toBeNull();
		expect(await t.ids("", BROWSER_USER_AGENT, OFFICE)).toBeNull();
		expect(await t.ids("&marker=E2E-RUN")).not.toBeNull();
		// It is no event, so nothing is counted under the rule.
		expect(t.traffic).toEqual([]);
	});

	it("never lets a marker of any shape break the question", async () => {
		const t = await setup();
		expect(await t.ids(`&marker=${"x".repeat(300)}`)).not.toBeNull();
		expect(await t.ids("&marker=")).not.toBeNull();
	});
});

describe("the consent of the operator's own traffic (#114, review)", () => {
	it("still counts consent_missing for an event or identify a rule matches without the mark, on a site that requires consent", async () => {
		const t = await setup({ require_consent: true });
		await t.post({
			type: "pageview",
			url: "https://a.test/",
			marker: "e2e-run",
		});
		await t.post(identify(), PINGER);
		expect(t.drops).toEqual([
			[t.site.id, "consent_missing"],
			[t.site.id, "consent_missing"],
		]);
		expect(t.traffic).toEqual([
			[t.site.id, "e2e"],
			[t.site.id, "uptime"],
		]);
	});

	it("counts nothing more with the mark, or on a site that does not require consent", async () => {
		const required = await setup({ require_consent: true });
		await required.post({
			type: "pageview",
			url: "https://a.test/",
			marker: "e2e-run",
			consent: true,
		});
		expect(required.drops).toEqual([]);
		const open = await setup({ require_consent: false });
		await open.post({
			type: "pageview",
			url: "https://a.test/",
			marker: "e2e-run",
		});
		expect(open.drops).toEqual([]);
		expect(open.traffic).toEqual([[open.site.id, "e2e"]]);
	});
});

it("a public bot label leaves proof and checkout ids available (#255)", async () => {
	const t = await setup({
		traffic_rules: [{ name: "lab", action: "bot", marker: "run" }],
	});
	await t.post(identify({ marker: "run" }));
	expect(t.identified).toEqual(["test-user"]);
	expect(await t.ids("&marker=run")).not.toBeNull();
	expect(t.traffic).toEqual([]);
});
