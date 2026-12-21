import { type DropReason, normalizeTrackingPlan } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { BotCountSink } from "./bots/counter.js";
import { EMPTY_USER_AGENT } from "./bots/rules.js";
import type { DropSink } from "./drops.js";
import type { Site, SiteSettings } from "./store/site-store.js";
import {
	captureLogger,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	requestFromPeer,
	testOptions,
} from "./test-helpers.js";
import { createTrackingPlans } from "./tracking-plans.js";

/**
 * Declared bots at ingest (#57, #213). Only keep writes an event.
 * None of the three settings creates a visit. Each test uses the real app.
 */

const CHROME =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const GOOGLEBOT =
	"Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const GPTBOT =
	"Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)";

function dropRecorder(): DropSink & { notes: [string | null, DropReason][] } {
	const notes: [string | null, DropReason][] = [];
	return { notes, note: (siteId, reason) => notes.push([siteId, reason]) };
}

function botRecorder(): BotCountSink & {
	notes: [string, string, string | null][];
} {
	const notes: [string, string, string | null][] = [];
	return {
		notes,
		note: (siteId, bot, path) => notes.push([siteId, bot, path]),
	};
}

async function setup(
	settings: Partial<SiteSettings> = {},
	extra: (
		sites: ReturnType<typeof fakeSiteStore>,
		site: Site,
	) => Promise<Partial<AppOptions>> = async () => ({}),
) {
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { excluded_paths: ["/admin/*"], ...settings },
	});
	const store = fakeStore();
	const drops = dropRecorder();
	const bots = botRecorder();
	const testMarks: string[] = [];
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			drops,
			botCounts: bots,
			testMarks: { add: (siteId: string) => testMarks.push(siteId) },
			...(await extra(sites, site)),
		}),
	);
	const send = async (
		body: Record<string, unknown>,
		userAgent: string | null,
		headers: Record<string, string> = {},
	) => {
		const res = await requestFromPeer(app, "198.51.100.7", "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				...(userAgent === null ? {} : { "user-agent": userAgent }),
				...headers,
			},
			body: JSON.stringify({ site: site.siteKey, ...body }),
		});
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("");
		// The write-through sink stores on the next turn.
		await new Promise((done) => setImmediate(done));
	};
	return { app, store, drops, bots, site, send, testMarks };
}

const pageview = (path = "/pricing") => ({
	type: "pageview",
	url: `https://a.test${path}?utm_source=x#top`,
});

describe("declared bots at ingest (#57)", () => {
	it("counts a search crawler, an AI crawler and an empty user agent by bot and path, and stores nothing", async () => {
		const made = await setup();
		await made.send(pageview("/pricing"), GOOGLEBOT);
		await made.send(pageview("/docs/start"), GPTBOT);
		await made.send(pageview("/"), "");
		await made.send(pageview("/about"), null);
		await made.send(
			{ type: "event", name: "signup", url: "https://a.test/pricing" },
			GPTBOT,
		);
		expect(made.bots.notes).toEqual([
			[made.site.id, "Googlebot", "/pricing"],
			[made.site.id, "GPTBot", "/docs/start"],
			[made.site.id, EMPTY_USER_AGENT, "/"],
			[made.site.id, EMPTY_USER_AGENT, "/about"],
			[made.site.id, "GPTBot", "/pricing"],
		]);
		expect(made.store.events).toEqual([]);
		expect(made.store.sessions.size).toBe(0);
		expect(made.store.salts.size).toBe(0);
		expect(made.drops.notes).toEqual([]);
	});

	it("drops them on a site set to drop, counted as declared_bot, and stores nothing", async () => {
		const made = await setup({ declared_bots: "drop" });
		await made.send(pageview(), GOOGLEBOT);
		await made.send(pageview(), GPTBOT);
		await made.send(pageview(), "");
		expect(made.drops.notes).toEqual([
			[made.site.id, "declared_bot"],
			[made.site.id, "declared_bot"],
			[made.site.id, "declared_bot"],
		]);
		expect(made.bots.notes).toEqual([]);
		expect(made.store.events).toEqual([]);
		expect(made.store.sessions.size).toBe(0);
	});

	it("keeps only permitted events isolated from visits and counts them (#213)", async () => {
		const t = await setup(
			{ declared_bots: "keep", require_consent: true, strict: true },
			async (sites, site) => {
				const store = fakeTrackingPlanStore(sites);
				await store.replace(
					site.id,
					normalizeTrackingPlan({
						events: { signup: { description: "Completed signup." } },
					}),
				);
				const plans = createTrackingPlans({
					store,
					logger: captureLogger().logger,
				});
				await plans.reload();
				return { plans };
			},
		);
		await t.send(pageview(), GPTBOT);
		await t.send({ ...pageview(), consent: true }, GOOGLEBOT, {
			"sec-gpc": "1",
		});
		await t.send({ type: "event", name: "bad", consent: true }, GPTBOT);
		await t.send({ ...pageview("/admin/x"), consent: true }, GPTBOT);
		await t.send({ ...pageview(), consent: true, test: true }, GPTBOT);
		expect(t.bots.notes).toEqual([]);
		expect(t.drops.notes.map(([, r]) => r)).toEqual([
			"consent_missing",
			"gpc",
			"undeclared_event",
			"excluded_path",
		]);
		await t.send({ ...pageview(), consent: true }, GOOGLEBOT);
		await t.send({ type: "event", name: "signup", consent: true }, GPTBOT);
		await t.send({ ...pageview(), consent: true }, null);
		expect(t.bots.notes).toEqual([
			[t.site.id, "Googlebot", "/pricing"],
			[t.site.id, "GPTBot", null],
			[t.site.id, EMPTY_USER_AGENT, "/pricing"],
		]);
		expect(t.store.events).toMatchObject([
			{ declaredBot: "Googlebot", path: "/pricing" },
			{ declaredBot: "GPTBot", name: "signup" },
			{ declaredBot: EMPTY_USER_AGENT },
		]);
		for (const row of t.store.events) {
			expect(row.kind).toBe("crawler");
			expect(row.visitorId).toBeUndefined();
			expect(row.sessionId).toBeUndefined();
			expect(row.session).toBeUndefined();
			expect(row.properties).toEqual({});
			expect(row.params).toBeUndefined();
		}
		expect(t.store.sessions.size).toBe(0);
		expect(t.store.salts.size).toBe(0);
	});

	it("keeps Privacy restrictions on crawler paths and event names (#213)", async () => {
		const t = await setup({ analytics_mode: "privacy", declared_bots: "keep" });
		await t.send(pageview("/profile/01234567890123456789"), GOOGLEBOT);
		await t.send({ type: "event", name: "signup" }, GPTBOT);
		await t.send(pageview(), GOOGLEBOT);
		expect(t.store.events).toMatchObject([
			{ path: "/pricing", kind: "crawler" },
		]);
		expect(t.bots.notes).toEqual([[t.site.id, "Googlebot", "/pricing"]]);
	});

	it("shares the event name budget without consuming property slots (#213)", async () => {
		const t = await setup({
			declared_bots: "keep",
			max_event_names: 1,
			max_property_keys: 1,
		});
		await t.send(
			{ type: "event", name: "first", properties: { unwanted: "no" } },
			GPTBOT,
		);
		await t.send({ type: "event", name: "second" }, CHROME);
		await t.send(
			{ type: "event", name: "first", properties: { wanted: "yes" } },
			CHROME,
		);
		expect(t.drops.notes).toEqual([[t.site.id, "event_name_cap"]]);
		expect(t.store.events).toMatchObject([
			{ declaredBot: "GPTBot", properties: {} },
			{ name: "first", properties: { wanted: "yes" } },
		]);
	});

	it("stores a person as before, on every setting", async () => {
		for (const declared_bots of ["count", "drop", "keep"] as const) {
			const made = await setup({ declared_bots });
			await made.send(pageview(), CHROME);
			expect(made.store.events).toHaveLength(1);
			expect(made.store.events[0]).toMatchObject({
				siteId: made.site.id,
				path: "/pricing",
			});
			expect(made.bots.notes).toEqual([]);
			expect(made.drops.notes).toEqual([]);
		}
	});

	it("runs the host and path checks first, and counts a bot before the consent gate", async () => {
		const made = await setup({ require_consent: true });
		// Another host, and an excluded path, are what they were.
		await made.send(
			{ type: "pageview", url: "https://elsewhere.test/" },
			GOOGLEBOT,
		);
		await made.send(pageview("/admin/users"), GOOGLEBOT);
		expect(made.drops.notes).toEqual([
			[made.site.id, "hostname_not_allowed"],
			[made.site.id, "excluded_path"],
		]);
		// A bot with no consent, and one with Global Privacy Control, on a site
		// that requires consent, is counted as a bot and never as a consent drop.
		await made.send(pageview(), GOOGLEBOT);
		await made.send(pageview("/docs"), GPTBOT, { "sec-gpc": "1" });
		await made.send(pageview("/"), "");
		expect(made.bots.notes).toEqual([
			[made.site.id, "Googlebot", "/pricing"],
			[made.site.id, "GPTBot", "/docs"],
			[made.site.id, EMPTY_USER_AGENT, "/"],
		]);
		expect(made.drops.notes).toHaveLength(2);
		// A person there is held to the gate as before.
		await made.send(pageview(), CHROME);
		expect(made.drops.notes.slice(2)).toEqual([
			[made.site.id, "consent_missing"],
		]);
		expect(made.store.events).toEqual([]);
	});

	it("drops a bot as declared_bot and never as a consent drop on a site that requires consent", async () => {
		const made = await setup({ require_consent: true, declared_bots: "drop" });
		await made.send(pageview(), GOOGLEBOT);
		await made.send(pageview(), CHROME);
		await made.send({ ...pageview(), consent: true }, CHROME);
		expect(made.drops.notes).toEqual([
			[made.site.id, "declared_bot"],
			[made.site.id, "consent_missing"],
		]);
		expect(made.store.events).toHaveLength(1);
	});

	it("is not held to the tracking plan in strict mode, so an undeclared event is a bot and not a drop", async () => {
		const made = await setup({ strict: true }, async (sites, site) => {
			const planStore = fakeTrackingPlanStore(sites);
			await planStore.replace(
				site.id,
				normalizeTrackingPlan({
					events: { signup: { description: "A person signed up." } },
				}),
			);
			const plans = createTrackingPlans({
				store: planStore,
				logger: captureLogger().logger,
			});
			await plans.reload();
			return { plans };
		});
		await made.send(
			{ type: "event", name: "made_up", url: "https://a.test/x" },
			GPTBOT,
		);
		expect(made.drops.notes).toEqual([]);
		expect(made.bots.notes).toEqual([[made.site.id, "GPTBot", "/x"]]);
	});

	it("never judges a test event, so doctor's round trip works whatever it sends", async () => {
		const made = await setup({ declared_bots: "drop" });
		await made.send({ ...pageview(), test: true }, "");
		expect(made.testMarks).toEqual([made.site.id]);
		expect(made.drops.notes).toEqual([]);
		expect(made.bots.notes).toEqual([]);
	});
});
