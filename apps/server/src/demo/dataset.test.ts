import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { eventSchema } from "@folkstats/core";
import { beforeAll, describe, expect, it } from "vitest";
import { isTimeZone } from "../sites/validate.js";
import { CHANNELS } from "../sources/channels.js";
import { classifySource } from "../sources/classify.js";
import {
	isBounce,
	type NewEvent,
	type SessionRecord,
	sessionDurationSeconds,
} from "../store/event-store.js";
import { countEvents, generateDataset, siteBatches } from "./dataset.js";
import {
	FIELD_CAPS,
	HOSTILE_CLASSES,
	HOSTILE_FIELDS,
	type HostileField,
	hostileClassesOf,
} from "./hostile.js";
import {
	type DatasetOptions,
	type DemoSite,
	planSites,
	SILENT_DAYS,
	WINDOW_DAYS,
} from "./plan.js";
import { MIN_TARGET_EVENTS, scaleForTarget } from "./scale.js";

const DAY = 86_400_000;
const END = new Date(Date.UTC(2026, 11, 6));
const OPTIONS: DatasetOptions = { seed: "unit", endDate: END, scale: 1 };

interface Loaded {
	sites: DemoSite[];
	events: NewEvent[];
	bySite: Map<string, NewEvent[]>;
	sessions: Map<string, SessionRecord>;
	eventsOfSession: Map<string, NewEvent[]>;
}

function load(options: DatasetOptions): Loaded {
	const sites: DemoSite[] = [];
	const events: NewEvent[] = [];
	const bySite = new Map<string, NewEvent[]>();
	const sessions = new Map<string, SessionRecord>();
	const eventsOfSession = new Map<string, NewEvent[]>();
	for (const part of generateDataset(options)) {
		sites.push(part.site);
		bySite.set(part.site.id, part.events);
		for (const event of part.events) {
			events.push(event);
			if (event.sessionId) {
				const list = eventsOfSession.get(event.sessionId) ?? [];
				list.push(event);
				eventsOfSession.set(event.sessionId, list);
				if (event.session) sessions.set(event.sessionId, event.session);
			}
		}
	}
	return { sites, events, bySite, sessions, eventsOfSession };
}

let cached: Loaded | undefined;
const data = () => {
	cached ??= load(OPTIONS);
	return cached;
};

/**
 * One dataset per other seed, built once. Two tests look at the same extra
 * seed, and a build is the slow part, so the second one reuses the first.
 */
const bySeed = new Map<string, Loaded>();
const dataOfSeed = (seed: string) => {
	let loaded = bySeed.get(seed);
	if (loaded === undefined) {
		loaded = load({ ...OPTIONS, seed });
		bySeed.set(seed, loaded);
	}
	return loaded;
};

// The first test that asks for the default dataset would otherwise pay for
// building it (about half a second alone, several times that on a busy
// machine) inside its own limit. The build is the size of the dataset and
// cannot be smaller, because every test reads the default one.
beforeAll(() => {
	data();
}, 60_000);

const dayOf = (at: Date) => at.toISOString().slice(0, 10);
const START = new Date(END.getTime() - WINDOW_DAYS * DAY);

/**
 * Collects the first few values that break one rule while a test walks the
 * whole dataset, so the test asserts once per rule (an empty list) and not once
 * per row, and a failure still names the offending values.
 */
class Breaks {
	readonly found: string[] = [];
	get count() {
		return this.found.length;
	}
	/** Records `what` when `ok` is false, keeping only the first five. */
	check(ok: boolean, what: () => string) {
		if (!ok && this.found.length < 5) this.found.push(what());
	}
}

/** The text of a value that JSON cannot hold, so two datasets can be compared. */
const plain = (value: unknown) =>
	JSON.stringify(value, (_key, v) =>
		v !== null &&
		typeof v === "object" &&
		(v as { type?: string }).type === "Buffer"
			? Buffer.from((v as { data: number[] }).data).toString("hex")
			: v,
	);

describe("the demo sites", () => {
	it("has at least twenty sites with their own ids, slugs, keys, time zones and reserved host names", () => {
		const { sites } = data();
		expect(sites.length).toBeGreaterThanOrEqual(20);
		expect(new Set(sites.map((s) => s.id)).size).toBe(sites.length);
		expect(new Set(sites.map((s) => s.slug)).size).toBe(sites.length);
		expect(new Set(sites.map((s) => s.siteKey)).size).toBe(sites.length);
		const hostnames = sites.flatMap((s) => s.hostnames);
		expect(new Set(hostnames).size).toBe(hostnames.length);
		for (const site of sites) {
			expect(site.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab]/);
			expect(site.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
			expect(site.slug.length).toBeLessThanOrEqual(63);
			expect(site.name.length).toBeGreaterThan(0);
			expect(site.name.length).toBeLessThanOrEqual(100);
			expect(site.siteKey).toMatch(/^mm_[0-9a-f]{32}$/);
			expect(site.hostnames.length).toBeGreaterThan(0);
			for (const host of site.hostnames) {
				expect(host).toMatch(/^([a-z0-9-]+\.)+example$/);
			}
			expect(isTimeZone(site.timeZone)).toBe(true);
			expect(Intl.supportedValuesOf("currency")).toContain(site.baseCurrency);
		}
		const zones = new Set(sites.map((s) => s.timeZone));
		expect(zones.size).toBeGreaterThanOrEqual(4);
		// One with daylight saving, one without.
		expect(zones.has("America/New_York")).toBe(true);
		expect(zones.has("Asia/Tokyo") || zones.has("UTC")).toBe(true);
	});

	it("has sites of clearly different sizes", () => {
		const { sites, bySite } = data();
		const sizes = sites
			.map((s) => (bySite.get(s.id) ?? []).length)
			.filter((n) => n > 0)
			.sort((a, b) => a - b);
		expect(sizes.length).toBeGreaterThanOrEqual(20);
		expect(
			(sizes[sizes.length - 1] as number) / (sizes[0] as number),
		).toBeGreaterThan(20);
		// Not all in one band: the middle is well apart from both ends.
		const middle = sizes[Math.floor(sizes.length / 2)] as number;
		expect(middle).toBeGreaterThan((sizes[0] as number) * 3);
		expect(middle * 3).toBeLessThan(sizes[sizes.length - 1] as number);
	});

	it("has one site that went silent and one that never received an event", () => {
		const { sites, bySite } = data();
		const silent = sites.filter((s) => s.kind === "silent");
		const empty = sites.filter((s) => s.kind === "empty");
		expect(silent).toHaveLength(1);
		expect(empty).toHaveLength(1);
		expect(bySite.get((empty[0] as DemoSite).id)).toEqual([]);
		const quiet = bySite.get((silent[0] as DemoSite).id) as NewEvent[];
		expect(quiet.length).toBeGreaterThan(100);
		const cutoff = END.getTime() - SILENT_DAYS * DAY;
		expect(Math.max(...quiet.map((e) => e.receivedAt.getTime()))).toBeLessThan(
			cutoff,
		);
	});

	// Six datasets are built because a tiny site could miss two weeks by chance
	// under one seed and not under another, so the number of seeds is the point
	// of the test. Each build is about a fifth of a second alone, and the
	// default dataset and the "another" one are shared with other tests.
	it("keeps every site but the silent one sending in the last two weeks, however small it is", () => {
		const cutoff = END.getTime() - SILENT_DAYS * DAY;
		for (const seed of ["unit", "itest", "another", "x1", "x2", "x3"]) {
			const { sites, bySite } = seed === "unit" ? data() : dataOfSeed(seed);
			for (const site of sites) {
				if (site.kind !== "active") continue;
				const events = bySite.get(site.id) as NewEvent[];
				expect(events.length, `${seed} ${site.slug}`).toBeGreaterThan(0);
				expect(
					Math.max(...events.map((e) => e.receivedAt.getTime())),
					`${seed} ${site.slug}`,
				).toBeGreaterThanOrEqual(cutoff);
			}
		}
	}, 60_000);
});

describe("the traffic", () => {
	it("covers 90 days, every one of them, and nothing outside them", () => {
		const { events } = data();
		const days = new Set(events.map((e) => dayOf(e.receivedAt)));
		expect(days.size).toBe(WINDOW_DAYS);
		const early = new Breaks();
		const late = new Breaks();
		for (const event of events) {
			const at = event.receivedAt.getTime();
			early.check(at >= START.getTime(), () => event.receivedAt.toISOString());
			late.check(at < END.getTime(), () => event.receivedAt.toISOString());
		}
		expect(early.found, "events before the window").toEqual([]);
		expect(late.found, "events after the window").toEqual([]);
		expect([...days].sort()[0]).toBe(dayOf(START));
		expect([...days].sort().pop()).toBe(dayOf(new Date(END.getTime() - DAY)));
	});

	it("has a weekly rhythm and some sites that grow and some that decline", () => {
		const { sites, sessions, bySite } = data();
		const perSite = (id: string) =>
			[...sessions.values()].filter((s) => s.siteId === id);
		const biggest = [...sites].sort(
			(a, b) =>
				(bySite.get(b.id) as NewEvent[]).length -
				(bySite.get(a.id) as NewEvent[]).length,
		)[0] as DemoSite;
		const days = new Map<string, number>();
		for (const s of perSite(biggest.id)) {
			days.set(dayOf(s.startedAt), (days.get(dayOf(s.startedAt)) ?? 0) + 1);
		}
		let week = 0;
		let weekDays = 0;
		let weekend = 0;
		let weekendDays = 0;
		for (let i = 0; i < WINDOW_DAYS; i++) {
			const at = new Date(START.getTime() + i * DAY);
			const count = days.get(dayOf(at)) ?? 0;
			if (at.getUTCDay() === 0 || at.getUTCDay() === 6) {
				weekend += count;
				weekendDays++;
			} else {
				week += count;
				weekDays++;
			}
		}
		expect(week / weekDays).toBeGreaterThan((weekend / weekendDays) * 1.3);

		const ratios = sites
			.map((s) => perSite(s.id))
			.filter((list) => list.length >= 150)
			.map((list) => {
				const first = list.filter(
					(x) => x.startedAt.getTime() < START.getTime() + 30 * DAY,
				);
				const last = list.filter(
					(x) => x.startedAt.getTime() >= END.getTime() - 30 * DAY,
				);
				return last.length / Math.max(1, first.length);
			});
		expect(ratios.length).toBeGreaterThanOrEqual(4);
		expect(Math.max(...ratios)).toBeGreaterThan(1.3);
		expect(Math.min(...ratios)).toBeLessThan(0.8);
	});

	it("has all seven channels, each labelled as the real classifier labels its inputs", () => {
		const { sessions, eventsOfSession, sites } = data();
		const siteById = new Map(sites.map((s) => [s.id, s]));
		const seen = new Set<string>();
		const noSource = new Breaks();
		const mislabelled = new Breaks();
		const wrongLanding = new Breaks();
		for (const session of sessions.values()) {
			const source = session.source;
			noSource.check(source !== null && source !== undefined, () => session.id);
			if (source === null || source === undefined) continue;
			seen.add(source.channel);
			const landing = [...(eventsOfSession.get(session.id) as NewEvent[])].sort(
				(a, b) => a.receivedAt.getTime() - b.receivedAt.getTime(),
			)[0] as NewEvent;
			const again = classifySource({
				referrerHost: source.referrerHost,
				params: landing.params ?? {},
				hasClickId: landing.hasClickId ?? false,
				ownHosts: (siteById.get(session.siteId) as DemoSite).hostnames,
			});
			const { landingPage, ...label } = source;
			mislabelled.check(isDeepStrictEqual(label, again), () =>
				plain({ session: session.id, label, again }),
			);
			wrongLanding.check(landingPage === landing.path, () =>
				plain({ session: session.id, landingPage, path: landing.path }),
			);
		}
		expect(noSource.found, "sessions without a source").toEqual([]);
		expect(
			mislabelled.found,
			"sessions the classifier labels differently",
		).toEqual([]);
		expect(wrongLanding.found, "sessions whose landing page differs").toEqual(
			[],
		);
		expect([...seen].sort()).toEqual([...CHANNELS].sort());
		// A real mix, not seven equal parts and not one big one.
		const counts = new Map<string, number>();
		for (const s of sessions.values()) {
			const c = s.source?.channel as string;
			counts.set(c, (counts.get(c) ?? 0) + 1);
		}
		const biggest = Math.max(...counts.values());
		expect(biggest / sessions.size).toBeLessThan(0.6);
		expect(counts.get("direct")).toBeGreaterThan(sessions.size * 0.1);
		expect(counts.get("search")).toBeGreaterThan(sessions.size * 0.1);
	});

	it("has sessions whose rows agree with their events", () => {
		const { sessions, eventsOfSession } = data();
		expect(sessions.size).toBeGreaterThan(5000);
		let bounces = 0;
		let moved = 0;
		let withCustom = 0;
		const rules = {
			startedAt: new Breaks(),
			lastActivityAt: new Breaks(),
			events: new Breaks(),
			pageviews: new Breaks(),
			atLeastOnePageview: new Breaks(),
			entryPage: new Breaks(),
			exitPage: new Breaks(),
			visitorIdLength: new Breaks(),
			eventSite: new Breaks(),
			eventVisitor: new Breaks(),
			eventSession: new Breaks(),
			gap: new Breaks(),
			duration: new Breaks(),
			bounceDuration: new Breaks(),
			entryPageCap: new Breaks(),
		};
		const same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);
		for (const session of sessions.values()) {
			const events = [...(eventsOfSession.get(session.id) as NewEvent[])].sort(
				(a, b) => a.receivedAt.getTime() - b.receivedAt.getTime(),
			);
			const pages = events.filter(
				(e) => e.path !== null && e.path !== undefined,
			);
			const id = () => session.id;
			rules.startedAt.check(
				same(session.startedAt, (events[0] as NewEvent).receivedAt),
				id,
			);
			rules.lastActivityAt.check(
				same(
					session.lastActivityAt,
					(events[events.length - 1] as NewEvent).receivedAt,
				),
				id,
			);
			rules.events.check(session.events === events.length, id);
			rules.pageviews.check(
				session.pageviews ===
					events.filter((e) => e.type === "pageview").length,
				id,
			);
			rules.atLeastOnePageview.check(session.pageviews >= 1, id);
			rules.entryPage.check(
				session.entryPage === (pages[0] as NewEvent).path,
				id,
			);
			rules.exitPage.check(
				session.exitPage === (pages[pages.length - 1] as NewEvent).path,
				id,
			);
			rules.visitorIdLength.check(session.visitorId.length === 16, id);
			for (const event of events) {
				rules.eventSite.check(event.siteId === session.siteId, id);
				rules.eventVisitor.check(
					event.visitorId?.equals(session.visitorId) === true,
					id,
				);
				rules.eventSession.check(event.session === session, id);
			}
			for (let i = 1; i < events.length; i++) {
				const gap =
					(events[i] as NewEvent).receivedAt.getTime() -
					(events[i - 1] as NewEvent).receivedAt.getTime();
				rules.gap.check(gap <= 30 * 60_000, () => `${session.id} gap ${gap}`);
			}
			rules.duration.check(
				sessionDurationSeconds(session) ===
					Math.floor(
						(session.lastActivityAt.getTime() - session.startedAt.getTime()) /
							1000,
					),
				id,
			);
			if (isBounce(session)) {
				bounces++;
				rules.bounceDuration.check(sessionDurationSeconds(session) === 0, id);
			}
			if (session.entryPage !== session.exitPage) moved++;
			if (session.events > session.pageviews) withCustom++;
			rules.entryPageCap.check(
				(session.entryPage?.length ?? 0) <= 512,
				() => `${session.id} ${session.entryPage?.length}`,
			);
		}
		for (const [rule, breaks] of Object.entries(rules)) {
			expect(breaks.found, `sessions that break ${rule}`).toEqual([]);
		}
		expect(bounces / sessions.size).toBeGreaterThan(0.2);
		expect(bounces / sessions.size).toBeLessThan(0.7);
		expect(moved).toBeGreaterThan(sessions.size * 0.15);
		expect(withCustom).toBeGreaterThan(sessions.size * 0.1);
	});

	it("has a sign-up funnel that falls at every step", () => {
		const { sessions, eventsOfSession, sites } = data();
		const steps = { visit: 0, pricing: 0, started: 0, completed: 0 };
		const perSite = new Map<string, typeof steps>();
		const startedBeforePricing = new Breaks();
		const completedBeforeStart = new Breaks();
		for (const session of sessions.values()) {
			const events = [...(eventsOfSession.get(session.id) as NewEvent[])].sort(
				(a, b) => a.receivedAt.getTime() - b.receivedAt.getTime(),
			);
			const at = (match: (e: NewEvent) => boolean) => events.findIndex(match);
			const pricing = at((e) => e.type === "pageview" && e.path === "/pricing");
			const started = at((e) => e.name === "signup_started");
			const completed = at((e) => e.name === "signup_completed");
			const mine = perSite.get(session.siteId) ?? {
				visit: 0,
				pricing: 0,
				started: 0,
				completed: 0,
			};
			steps.visit++;
			mine.visit++;
			if (pricing >= 0) {
				steps.pricing++;
				mine.pricing++;
			}
			if (started >= 0) {
				steps.started++;
				mine.started++;
				// A sign-up starts after the pricing page was seen.
				startedBeforePricing.check(
					pricing >= 0 && started > pricing,
					() => `${session.id} pricing ${pricing} started ${started}`,
				);
			}
			if (completed >= 0) {
				steps.completed++;
				mine.completed++;
				completedBeforeStart.check(
					started >= 0 && completed > started,
					() => `${session.id} started ${started} completed ${completed}`,
				);
			}
			perSite.set(session.siteId, mine);
		}
		expect(startedBeforePricing.found, "sign-ups not after pricing").toEqual(
			[],
		);
		expect(completedBeforeStart.found, "completions not after start").toEqual(
			[],
		);
		expect(steps.visit).toBeGreaterThan(steps.pricing);
		expect(steps.pricing).toBeGreaterThan(steps.started);
		expect(steps.started).toBeGreaterThan(steps.completed);
		expect(steps.completed).toBeGreaterThan(50);
		for (const mine of perSite.values()) {
			expect(mine.visit).toBeGreaterThanOrEqual(mine.pricing);
			expect(mine.pricing).toBeGreaterThanOrEqual(mine.started);
			expect(mine.started).toBeGreaterThanOrEqual(mine.completed);
		}
		expect(sites.length).toBeGreaterThan(0);
	});

	it("has custom events other than the funnel, with properties", () => {
		const { events } = data();
		const names = new Set(
			events.filter((e) => e.type === "event").map((e) => e.name as string),
		);
		expect(names.size).toBeGreaterThanOrEqual(6);
		expect(events.some((e) => Object.keys(e.properties).length > 0)).toBe(true);
	});
});

describe("the hostile strings in the dataset", () => {
	it("has every class in every one of the five fields", () => {
		const { events, sessions } = data();
		const found: Record<HostileField, Set<string>> = {
			referrer_host: new Set(),
			path: new Set(),
			event_name: new Set(),
			property_value: new Set(),
			utm_campaign: new Set(),
		};
		for (const session of sessions.values()) {
			const host = session.source?.referrerHost;
			if (host)
				for (const c of hostileClassesOf("referrer_host", host))
					found.referrer_host.add(c);
			const campaign = session.source?.utmCampaign;
			if (campaign)
				for (const c of hostileClassesOf("utm_campaign", campaign))
					found.utm_campaign.add(c);
		}
		for (const event of events) {
			if (event.path)
				for (const c of hostileClassesOf("path", event.path)) found.path.add(c);
			if (event.name)
				for (const c of hostileClassesOf("event_name", event.name))
					found.event_name.add(c);
			for (const value of Object.values(event.properties)) {
				if (typeof value === "string") {
					for (const c of hostileClassesOf("property_value", value))
						found.property_value.add(c);
				}
			}
		}
		for (const field of HOSTILE_FIELDS) {
			expect([...found[field]].sort(), field).toEqual(
				[...HOSTILE_CLASSES].sort(),
			);
		}
	});

	it("also puts hostile paths into entry and exit pages, and keeps every value inside its cap", () => {
		const { events, sessions } = data();
		let entry = 0;
		let exit = 0;
		const pageSlash = new Breaks();
		const pageCap = new Breaks();
		const referrerCap = new Breaks();
		const sourceCap = new Breaks();
		const utmCap = new Breaks();
		for (const s of sessions.values()) {
			if (s.entryPage && hostileClassesOf("path", s.entryPage).length > 0)
				entry++;
			if (s.exitPage && hostileClassesOf("path", s.exitPage).length > 0) exit++;
			for (const page of [s.entryPage, s.exitPage, s.source?.landingPage]) {
				if (page) {
					pageSlash.check(page.startsWith("/"), () => page.slice(0, 40));
					pageCap.check(
						page.length <= FIELD_CAPS.path,
						() => `length ${page.length}`,
					);
				}
			}
			const src = s.source;
			if (src) {
				referrerCap.check(
					(src.referrerHost?.length ?? 0) <= 253,
					() => `length ${src.referrerHost?.length}`,
				);
				sourceCap.check(
					(src.source?.length ?? 0) <= 253,
					() => `length ${src.source?.length}`,
				);
				for (const v of [
					src.utmSource,
					src.utmMedium,
					src.utmCampaign,
					src.utmTerm,
					src.utmContent,
				]) {
					utmCap.check(
						(v?.length ?? 0) <= 100,
						() => `length ${v?.length}: ${v?.slice(0, 20)}`,
					);
				}
			}
		}
		expect(pageSlash.found, "pages that do not start with a slash").toEqual([]);
		expect(pageCap.found, "pages over the path cap").toEqual([]);
		expect(referrerCap.found, "referrer hosts over 253").toEqual([]);
		expect(sourceCap.found, "sources over 253").toEqual([]);
		expect(utmCap.found, "campaign values over 100").toEqual([]);
		expect(entry).toBeGreaterThanOrEqual(12);
		expect(exit).toBeGreaterThanOrEqual(6);
		const rules = {
			pathSlash: new Breaks(),
			pathCap: new Breaks(),
			nameMin: new Breaks(),
			nameCap: new Breaks(),
			propertyCount: new Breaks(),
			propertyKeyCap: new Breaks(),
			propertyValueCap: new Breaks(),
			type: new Breaks(),
			typeAndName: new Breaks(),
			hostAndPath: new Breaks(),
		};
		for (const e of events) {
			if (e.path) {
				const path = e.path;
				rules.pathSlash.check(path.startsWith("/"), () => path.slice(0, 40));
				rules.pathCap.check(path.length <= 512, () => `length ${path.length}`);
			}
			if (e.name) {
				const name = e.name;
				rules.nameMin.check(name.length >= 1, () => `length ${name.length}`);
				rules.nameCap.check(
					name.length <= 120,
					() => `length ${name.length}: ${name.slice(0, 20)}`,
				);
			}
			rules.propertyCount.check(
				Object.keys(e.properties).length <= 30,
				() => `${Object.keys(e.properties).length} properties`,
			);
			for (const [key, value] of Object.entries(e.properties)) {
				rules.propertyKeyCap.check(
					key.length <= 64,
					() => `length ${key.length}: ${key.slice(0, 20)}`,
				);
				if (typeof value === "string")
					rules.propertyValueCap.check(
						value.length <= 500,
						() => `length ${value.length} under ${key.slice(0, 20)}`,
					);
			}
			// A custom event or a page view, nothing else.
			rules.type.check(e.type === "pageview" || e.type === "event", () =>
				String(e.type),
			);
			rules.typeAndName.check(
				(e.type === "event") === (e.name !== null),
				() => `${e.type} with name ${e.name === null ? "null" : "set"}`,
			);
			rules.hostAndPath.check(
				(e.hostname == null) === (e.path == null),
				() => `${e.type} host ${e.hostname == null ? "null" : "set"}`,
			);
		}
		for (const [rule, breaks] of Object.entries(rules)) {
			expect(breaks.found, `events that break ${rule}`).toEqual([]);
		}
	});

	it("never holds a lone surrogate, which the database cannot store", () => {
		const { events, sessions } = data();
		const lone =
			/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
		const inJson = new Breaks();
		const inText = new Breaks();
		const inReferrer = new Breaks();
		const where = (text: string) => {
			const at = text.search(lone);
			return `code unit ${text.charCodeAt(at).toString(16)} at ${at}`;
		};
		for (const e of events) {
			const whole = plain([e.name, e.path, e.properties]);
			inJson.check(!lone.test(whole), () => where(whole));
			// JSON escapes a lone surrogate, so look at the strings themselves.
			for (const text of [e.name, e.path, ...Object.values(e.properties)]) {
				if (typeof text === "string")
					inText.check(!lone.test(text), () => where(text));
			}
		}
		for (const s of sessions.values()) {
			const host = s.source?.referrerHost ?? "";
			inReferrer.check(!lone.test(host), () => where(host));
		}
		expect(inJson.found, "events with a lone surrogate in their JSON").toEqual(
			[],
		);
		expect(inText.found, "events with a lone surrogate in a string").toEqual(
			[],
		);
		expect(inReferrer.found, "referrer hosts with a lone surrogate").toEqual(
			[],
		);
	});

	it("keeps the event names and property values acceptable to ingest", () => {
		const { events } = data();
		const distinct = new Map<string, NewEvent>();
		for (const e of events) {
			if (e.type === "event")
				distinct.set(`${e.name}|${plain(e.properties)}`, e);
		}
		expect(distinct.size).toBeGreaterThan(20);
		for (const e of distinct.values()) {
			if (e.session === null || e.session === undefined) continue;
			const parsed = eventSchema.safeParse({
				site: "key",
				type: "event",
				name: e.name,
				properties: e.properties,
			});
			expect(parsed.success, String(e.name?.slice(0, 20))).toBe(true);
		}
	});
});

describe("the actors that only appear through the server", () => {
	const serverOnly = (e: NewEvent) => e.origin === "server";

	it("are a few, each with events and none with a page view or a browser session", () => {
		const { events, sessions } = data();
		const mine = events.filter(serverOnly);
		// A server event (#73) names its actor in the user id, and nothing marks
		// it in the properties any more.
		const actors = new Set(mine.map((e) => e.userId as string));
		expect(mine.filter((e) => "actor" in e.properties)).toEqual([]);
		expect(mine.filter((e) => typeof e.userId !== "string")).toEqual([]);
		expect(actors.size).toBeGreaterThanOrEqual(3);
		expect(actors.size).toBeLessThanOrEqual(8);
		for (const actor of actors) {
			expect(
				mine.filter((e) => e.userId === actor).length,
			).toBeGreaterThanOrEqual(5);
		}
		const fields = {
			type: new Breaks(),
			hostname: new Breaks(),
			path: new Breaks(),
			visitorId: new Breaks(),
			sessionId: new Breaks(),
			session: new Breaks(),
		};
		for (const e of mine) {
			const who = () => String(e.userId);
			fields.type.check(e.type === "event", who);
			fields.hostname.check((e.hostname ?? null) === null, who);
			fields.path.check((e.path ?? null) === null, who);
			fields.visitorId.check((e.visitorId ?? null) === null, who);
			fields.sessionId.check((e.sessionId ?? null) === null, who);
			fields.session.check((e.session ?? null) === null, who);
		}
		for (const [field, breaks] of Object.entries(fields)) {
			expect(breaks.found, `server-only events with a ${field}`).toEqual([]);
		}
		// No browser event names an actor or has a user id, and no session row
		// belongs to one.
		const browserActor = new Breaks();
		for (const e of events) {
			if (!serverOnly(e))
				browserActor.check(
					(e.userId ?? null) === null && !("actor" in e.properties),
					() => String(e.name),
				);
		}
		expect(browserActor.found, "browser events naming an actor").toEqual([]);
		expect(sessions.size).toBeGreaterThan(0);
		const ids = new Set(mine.map((e) => e.siteId));
		const empty = new Breaks();
		for (const s of sessions.values()) empty.check(s.events > 0, () => s.id);
		expect(empty.found, "sessions without events").toEqual([]);
		expect(ids.size).toBeGreaterThanOrEqual(1);
	});
});

describe("determinism", () => {
	it("gives the same rows for the same seed, end date and scale, and other rows for another seed", () => {
		const again = load(OPTIONS);
		const first = data();
		expect(plain(again.sites)).toBe(plain(first.sites));
		expect(again.events.length).toBe(first.events.length);
		expect(plain(again.events)).toBe(plain(first.events));
		const other = dataOfSeed("another");
		expect(plain(other.sites)).not.toBe(plain(first.sites));
		const ids = new Set(first.sites.map((s) => s.id));
		for (const site of other.sites) expect(ids.has(site.id)).toBe(false);
		const slugs = new Set(first.sites.map((s) => s.slug));
		expect(other.sites.filter((s) => slugs.has(s.slug)).length).toBeLessThan(
			other.sites.length / 2,
		);
		const sessionIds = new Set(first.sessions.keys());
		for (const id of other.sessions.keys())
			expect(sessionIds.has(id)).toBe(false);
	});

	it("moves the whole window with the end date and keeps the rest", () => {
		const shifted = load({
			...OPTIONS,
			endDate: new Date(END.getTime() - 10 * DAY),
		});
		const first = data();
		expect(shifted.sites.map((s) => s.slug)).toEqual(
			first.sites.map((s) => s.slug),
		);
		expect(shifted.sites.map((s) => s.id)).toEqual(
			first.sites.map((s) => s.id),
		);
		const last = Math.max(...shifted.events.map((e) => e.receivedAt.getTime()));
		expect(last).toBeLessThan(END.getTime() - 10 * DAY);
	});

	it("names no clock and no unseeded random source anywhere in the generator", () => {
		const forbidden: [string, RegExp][] = [
			["Math.random", /Math\s*\.\s*random/],
			["crypto", /\bcrypto\b|randomBytes|randomUUID|randomInt|getRandomValues/],
			["Date.now", /Date\s*\.\s*now/],
			["new Date()", /new\s+Date\s*\(\s*\)/],
			["performance.now", /performance\s*\.\s*now/],
			["hrtime", /hrtime/],
		];
		const dir = import.meta.dirname;
		const files = readdirSync(dir).filter(
			(f) =>
				f.endsWith(".ts") &&
				!f.endsWith(".test.ts") &&
				!f.endsWith(".itest.ts") &&
				// The commands read the clock for the default end date and to time
				// themselves. Everything they call takes both as arguments.
				f !== "cli.ts" &&
				f !== "main.ts",
		);
		for (const name of [
			"random.ts",
			"hostile.ts",
			"plan.ts",
			"session.ts",
			"dataset.ts",
			"scale.ts",
			"seed.ts",
			"links.ts",
		]) {
			expect(files, name).toContain(name);
		}
		const hits: string[] = [];
		for (const file of files) {
			const text = readFileSync(join(dir, file), "utf8");
			for (const [name, pattern] of forbidden) {
				if (pattern.test(text)) hits.push(`${file}: ${name}`);
			}
		}
		expect(hits).toEqual([]);
		// The check can fail: it sees each name in a sample.
		for (const [sample, [, pattern]] of [
			["Math.random()", forbidden[0]],
			["randomBytes(4)", forbidden[1]],
			["Date.now()", forbidden[2]],
			["new Date()", forbidden[3]],
			["performance.now()", forbidden[4]],
			["process.hrtime()", forbidden[5]],
		] as [string, [string, RegExp]][]) {
			expect(pattern.test(sample), sample).toBe(true);
		}
		expect(forbidden[3]?.[1].test("new Date(0)")).toBe(false);
	});
});

describe("the size of a batch", () => {
	it("stays bounded and never splits a session across two batches", () => {
		const { sites } = data();
		const big = [...sites].sort(
			(a, b) => b.sessionsPerDay - a.sessionsPerDay,
		)[0] as DemoSite;
		const seen = new Map<string, number>();
		let batches = 0;
		for (const batch of siteBatches(big, OPTIONS, big.id, 500)) {
			batches++;
			expect(batch.length).toBeLessThanOrEqual(500 + 80);
			for (const e of batch) {
				if (e.sessionId) {
					const first = seen.get(e.sessionId);
					if (first === undefined) seen.set(e.sessionId, batches);
					else expect(first).toBe(batches);
				}
			}
		}
		expect(batches).toBeGreaterThan(1);
	});
});

describe("the scale", () => {
	it("counts events without keeping them, the same as generating them", () => {
		expect(countEvents(OPTIONS)).toBe(data().events.length);
	});

	it("makes about the chosen number of events, within three percent", () => {
		// The smallest target allowed, where the fixed part is the largest share,
		// and one larger. Every target below 300,000 takes the same path through
		// `scaleForTarget`, so a bigger one only costs time: 60,000 events took
		// 0.8 seconds alone of the 1.3 for the three that were here before.
		for (const target of [MIN_TARGET_EVENTS, 12_000]) {
			const scale = scaleForTarget(
				{ seed: OPTIONS.seed, endDate: END },
				target,
			);
			const count = countEvents({ ...OPTIONS, scale });
			expect(
				Math.abs(count - target) / target,
				`${target} gave ${count}`,
			).toBeLessThan(0.03);
		}
	});

	it("refuses a target the plants alone would overshoot", () => {
		expect(() =>
			scaleForTarget(
				{ seed: OPTIONS.seed, endDate: END },
				MIN_TARGET_EVENTS - 1,
			),
		).toThrow(/at least/);
		expect(() =>
			scaleForTarget({ seed: OPTIONS.seed, endDate: END }, Number.NaN),
		).toThrow();
	});

	it("grows with the multiplier", () => {
		const double = countEvents({ ...OPTIONS, scale: 2 });
		const base = data().events.length;
		expect(double / base).toBeGreaterThan(1.7);
		expect(double / base).toBeLessThan(2.1);
	});
});

describe("the plan alone", () => {
	it("makes the same sites without making any events", () => {
		expect(plain(planSites(OPTIONS))).toBe(plain(data().sites));
	});
});
