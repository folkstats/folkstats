import type { DropReason, TrafficRule } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import type { BotCountSink } from "./bots/counter.js";
import { createTrustedProxies } from "./client-address.js";
import type { DropSink } from "./drops.js";
import type { SiteSettings } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	fakeSiteStore,
	fakeStore,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import type { TrafficCountSink } from "./traffic/counter.js";

/**
 * The traffic rules at ingest (#114). A browser event a rule matches is
 * marked `internal`: it is never stored as an event, makes no visitor and no
 * session, and is counted under the rule's name. An event no rule matches is
 * untouched, so unknown stays a person. Each case goes through the real app.
 */

const CHROME = BROWSER_USER_AGENT;
const PINGER = "molted-pinger/1.0 (+https://example.test/pinger)";
const GOOGLEBOT =
	"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
/** The address every request comes from unless a test names another. */
const PEER = "198.51.100.7";

const RULES: TrafficRule[] = [
	{ name: "uptime", action: "internal", user_agent: "molted-pinger" },
	{ name: "office", action: "internal", address: "203.0.113.0/24" },
	{ name: "e2e", action: "internal", marker: "e2e-run" },
];

function recorder<T extends unknown[]>() {
	const notes: T[] = [];
	return { notes, note: (...args: T) => notes.push(args) };
}

async function setup(
	settings: Partial<SiteSettings> = { traffic_rules: RULES },
	options: { trusted?: string[] } = {},
) {
	const sites = fakeSiteStore("extended");
	const make = (slug: string, more: Partial<SiteSettings>) =>
		sites.create({
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: { excluded_paths: ["/admin/*"], ...more },
		});
	const site = await make("a", settings);
	// A second site with no rules, beside the first.
	const other = await make("b", {});
	const store = fakeStore();
	const drops = recorder<[string | null, DropReason]>();
	const bots = recorder<[string, string, string | null]>();
	const traffic = recorder<[string, string]>();
	const testMarks: string[] = [];
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			drops: drops as DropSink,
			botCounts: bots as BotCountSink,
			trafficCounts: traffic as TrafficCountSink,
			testMarks: { add: (siteId: string) => testMarks.push(siteId) },
			...(options.trusted === undefined
				? {}
				: { trustedProxies: createTrustedProxies(options.trusted) }),
		}),
	);
	const send = async (
		body: Record<string, unknown>,
		request: {
			userAgent?: string | null;
			peer?: string;
			headers?: Record<string, string>;
			to?: typeof site;
		} = {},
	) => {
		const userAgent =
			request.userAgent === undefined ? CHROME : request.userAgent;
		const target = request.to ?? site;
		const res = await requestFromPeer(app, request.peer ?? PEER, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				...(userAgent === null ? {} : { "user-agent": userAgent }),
				...(request.headers ?? {}),
			},
			body: JSON.stringify({ site: target.siteKey, ...body }),
		});
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("");
		// The write-through sink stores on the next turn.
		await new Promise((done) => setImmediate(done));
	};
	return { store, drops, bots, traffic, site, other, send, testMarks };
}

const pageview = (path = "/pricing", host = "a.test") => ({
	type: "pageview",
	url: `https://${host}${path}?utm_source=x`,
});

describe("the traffic rules at ingest (#114)", () => {
	it("marks an event internal by a user agent token, stores nothing and counts it by rule", async () => {
		const made = await setup();
		await made.send(pageview(), { userAgent: PINGER });
		await made.send(
			{ type: "event", name: "signup", url: "https://a.test/x" },
			{ userAgent: "MOLTED-PINGER" },
		);
		expect(made.traffic.notes).toEqual([
			[made.site.id, "uptime"],
			[made.site.id, "uptime"],
		]);
		expect(made.store.events).toEqual([]);
		expect(made.store.sessions.size).toBe(0);
		expect(made.store.salts.size).toBe(0);
		expect(made.drops.notes).toEqual([]);
	});

	it("marks an event internal by the client address, after the trusted proxies", async () => {
		const made = await setup(undefined, { trusted: ["10.0.0.1"] });
		await made.send(pageview(), { peer: "203.0.113.9" });
		// Through a trusted proxy, the forwarded address decides.
		await made.send(pageview(), {
			peer: "10.0.0.1",
			headers: { "x-forwarded-for": "203.0.113.200" },
		});
		// A forwarded address from a peer that is not trusted is ignored, so a
		// stranger cannot write themselves into the office range.
		await made.send(pageview(), {
			peer: PEER,
			headers: { "x-forwarded-for": "203.0.113.5" },
		});
		expect(made.traffic.notes).toEqual([
			[made.site.id, "office"],
			[made.site.id, "office"],
		]);
		expect(made.store.events).toHaveLength(1);
	});

	it("counts internal traffic before scoring or a stop lookup (#113)", async () => {
		const made = await setup({ traffic_rules: RULES, bots: "stop" });
		await made.send({
			...pageview(),
			marker: "e2e-run",
			automation: ["webdriver", "headless"],
		});
		expect(made.traffic.notes).toHaveLength(1);
		expect(made.store.events).toHaveLength(0);
		expect(made.store.salts.size).toBe(0);
	});
	it("stops a bot even on reset, and resumes after protection", async () => {
		const made = await setup({ bots: "stop" });
		await made.send(pageview());
		made.store.isScoredBot = async () => true;
		await made.send({ ...pageview(), reset: true });
		expect(made.store.events).toHaveLength(1);
		expect(made.drops.notes).toEqual([[made.site.id, "scored_bot"]]);
		made.store.isScoredBot = async () => false;
		await made.send(pageview());
		expect(made.store.events).toHaveLength(2);
	});
	it("marks an event internal by the marker it carries", async () => {
		const made = await setup();
		await made.send({ ...pageview(), marker: "e2e-run" });
		await made.send({
			type: "event",
			name: "signup",
			url: "https://a.test/x",
			marker: "e2e-run",
		});
		expect(made.traffic.notes).toEqual([
			[made.site.id, "e2e"],
			[made.site.id, "e2e"],
		]);
		expect(made.store.events).toEqual([]);
	});

	it("leaves an event that no rule matches exactly as it was", async () => {
		const made = await setup();
		await made.send({ ...pageview(), marker: "E2E-RUN" });
		await made.send({ ...pageview(), marker: `e2e-run${"x".repeat(200)}` });
		await made.send(pageview(), { userAgent: `x${PINGER}` });
		await made.send(pageview(), { peer: "203.0.114.1" });
		expect(made.traffic.notes).toEqual([]);
		expect(made.drops.notes).toEqual([]);
		expect(made.store.events).toHaveLength(4);
		for (const event of made.store.events) {
			expect(event).not.toHaveProperty("marker");
		}
	});

	it("never lets a marker of any shape make an event invalid", async () => {
		const made = await setup();
		await made.send({ ...pageview(), marker: "" });
		await made.send({ ...pageview(), marker: "a marker with spaces \u0000" });
		expect(made.drops.notes).toEqual([]);
		expect(made.store.events).toHaveLength(2);
	});

	it("stores events exactly as before on a site with no rules", async () => {
		const withRules = await setup();
		const without = await setup({});
		for (const made of [withRules, without]) {
			await made.send(pageview("/"));
			await made.send({ ...pageview("/docs"), marker: "nobody" });
			await made.send({
				type: "event",
				name: "signup",
				url: "https://a.test/",
			});
		}
		const strip = (events: typeof withRules.store.events) =>
			events.map(
				({ siteId, visitorId, sessionId, session, receivedAt, ...rest }) =>
					rest,
			);
		expect(strip(withRules.store.events)).toEqual(strip(without.store.events));
		expect(without.store.events).toHaveLength(3);
		expect(without.traffic.notes).toEqual([]);
	});

	it("are walls between sites", async () => {
		const made = await setup();
		await made.send(pageview("/", "b.test"), {
			to: made.other,
			userAgent: PINGER,
		});
		await made.send(
			{ ...pageview("/", "b.test"), marker: "e2e-run" },
			{
				to: made.other,
			},
		);
		await made.send(pageview("/", "b.test"), {
			to: made.other,
			peer: "203.0.113.9",
		});
		expect(made.traffic.notes).toEqual([]);
		expect(made.store.events).toHaveLength(3);
		expect(
			made.store.events.every((event) => event.siteId === made.other.id),
		).toBe(true);
	});

	it("run after the host and path checks, before the declared bots and the consent gate", async () => {
		const made = await setup({ traffic_rules: RULES, require_consent: true });
		await made.send(pageview("/", "elsewhere.test"), { userAgent: PINGER });
		await made.send(pageview("/admin/users"), { userAgent: PINGER });
		expect(made.drops.notes).toEqual([
			[made.site.id, "hostname_not_allowed"],
			[made.site.id, "excluded_path"],
		]);
		// An operator's rule on a request that is also a declared bot wins. The
		// event is counted under the rule, and without the mark of consent it
		// is also counted as consent_missing, so the consent check of doctor
		// still sees a tag that lacks data-require-consent (review). It is
		// never stored, and Global Privacy Control is not noted for it.
		await made.send(pageview(), { userAgent: `${GOOGLEBOT} molted-pinger` });
		await made.send(
			{ ...pageview(), marker: "e2e-run" },
			{
				headers: { "sec-gpc": "1" },
			},
		);
		expect(made.traffic.notes).toEqual([
			[made.site.id, "uptime"],
			[made.site.id, "e2e"],
		]);
		expect(made.bots.notes).toEqual([]);
		expect(made.drops.notes.slice(2)).toEqual([
			[made.site.id, "consent_missing"],
			[made.site.id, "consent_missing"],
		]);
		expect(made.store.events).toEqual([]);
	});

	it("give a visitor's marker no way past the declared bot check", async () => {
		const made = await setup({ traffic_rules: RULES, declared_bots: "drop" });
		for (const marker of ["person", "e2e", "E2E-RUN", "internal"]) {
			await made.send({ ...pageview(), marker }, { userAgent: GOOGLEBOT });
		}
		await made.send({ ...pageview(), marker: "person" }, { userAgent: "" });
		expect(made.drops.notes).toEqual(
			Array.from({ length: 5 }, () => [made.site.id, "declared_bot"]),
		);
		expect(made.traffic.notes).toEqual([]);
		expect(made.store.events).toEqual([]);
	});

	it("never judge a test event, so doctor's round trip works whatever it sends", async () => {
		const made = await setup();
		await made.send(
			{ ...pageview(), test: true, marker: "e2e-run" },
			{ userAgent: PINGER, peer: "203.0.113.9" },
		);
		expect(made.testMarks).toEqual([made.site.id]);
		expect(made.traffic.notes).toEqual([]);
	});
});

describe("kind actions (#255)", () => {
	it("takes a public bot marker and a crawler range through normal ingest", async () => {
		const made = await setup({
			traffic_rules: [
				{ name: "auto", marker: "run", action: "bot" },
				{ name: "robot", address: PEER, action: "crawler" },
			],
		});
		await made.send({ ...pageview(), marker: "run" });
		await made.send(pageview());
		expect(made.store.events.map((e) => e.ruleKind)).toEqual([
			"bot",
			"crawler",
		]);
		expect(made.traffic.notes).toEqual([]);
		const blocked = await setup({
			require_consent: true,
			traffic_rules: [
				{ name: "test", action: "bot", user_agent: "molted-pinger" },
			],
		});
		await blocked.send(pageview(), { userAgent: PINGER });
		expect(blocked.drops.notes[0]?.[1]).toBe("consent_missing");
		await blocked.send({ ...pageview(), consent: true }, { userAgent: PINGER });
		expect(blocked.store.events[0]?.ruleKind).toBe("bot");
	});
	it("even invalid stored rules cannot grant a browser person or agent status", async () => {
		for (const action of ["person", "agent", "crawler"] as const) {
			const made = await setup({
				traffic_rules: [
					{ name: "trusted", server_marker: "secret", action },
					{ name: "malformed", marker: "raw", action },
				],
			});
			for (const marker of ["secret", "raw"])
				await made.send({ ...pageview(), marker });
			expect(made.store.events).toHaveLength(2);
			for (const event of made.store.events)
				expect(event.ruleKind).toBeUndefined();
		}
	});
});
