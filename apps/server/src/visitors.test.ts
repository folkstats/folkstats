import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAddressWatch } from "./address-watch.js";
import { createTrustedProxies } from "./client-address.js";
import type { SessionSource } from "./store/event-store.js";
import { fakeStore } from "./test-helpers.js";
import {
	createVisitorResolver,
	type IdentifyInput,
	SESSION_GAP_MS,
} from "./visitors.js";

/**
 * Visitors and sessions with a fake store and a clock that is only a Date in
 * the input, so midnight costs no waiting.
 */
const SITE = "00000000-0000-4000-8000-0000000000a1";
const OTHER_SITE = "00000000-0000-4000-8000-0000000000a2";
const T0 = Date.parse("2026-12-06T10:00:00Z");
const MIN = 60_000;

function setup(
	options: {
		country?: (address: string) => string;
		maxOpenSessions?: number;
		trusted?: string[];
		translations?: string[];
	} = {},
) {
	const store = fakeStore();
	const resolver = createVisitorResolver({
		...(options.country ? { country: options.country } : {}),
		store,
		...(options.trusted === undefined
			? {}
			: {
					trusted: createTrustedProxies(options.trusted, options.translations),
				}),
		...(options.maxOpenSessions === undefined
			? {}
			: { maxOpenSessions: options.maxOpenSessions }),
	});
	const identify = (
		over: Partial<IdentifyInput> & { agent?: string; forwardedFor?: string },
	) => {
		const headers = new Headers();
		if (over.agent !== undefined) headers.set("user-agent", over.agent);
		if (over.forwardedFor !== undefined)
			headers.set("x-forwarded-for", over.forwardedFor);
		const { agent: _a, forwardedFor: _f, ...rest } = over;
		return resolver.identify({
			siteId: SITE,
			socketAddress: "198.51.100.1",
			headers,
			type: "pageview",
			url: "https://a.test/",
			at: new Date(T0),
			...rest,
		});
	};
	/** What the buffer does: the store learns of the sessions of the events. */
	const flush = async (identity: Awaited<ReturnType<typeof identify>>) => {
		await store.insertBatch([
			{
				siteId: identity.session.siteId,
				type: "pageview",
				name: null,
				receivedAt: identity.session.lastActivityAt,
				properties: {},
				visitorId: identity.visitorId,
				sessionId: identity.session.id,
				session: identity.session,
			},
		]);
	};
	return { store, resolver, identify, flush };
}

describe("a visitor id", () => {
	it("is the same for the same site, address and agent on one day", async () => {
		const { identify } = setup();
		const a = await identify({ agent: "A/1" });
		const b = await identify({ agent: "A/1", at: new Date(T0 + 5 * MIN) });
		expect(a.visitorId.equals(b.visitorId)).toBe(true);
		expect(a.visitorId).toHaveLength(16);
	});

	it("differs for two addresses on one agent", async () => {
		const { identify } = setup();
		const a = await identify({ agent: "A/1" });
		const b = await identify({ agent: "A/1", socketAddress: "198.51.100.2" });
		expect(a.visitorId.equals(b.visitorId)).toBe(false);
		expect(a.session.id).not.toBe(b.session.id);
	});

	it("differs for two agents on one address", async () => {
		const { identify } = setup();
		const a = await identify({ agent: "A/1" });
		const b = await identify({ agent: "B/1" });
		expect(a.visitorId.equals(b.visitorId)).toBe(false);
	});

	it("treats a missing agent as an empty one", async () => {
		const { identify } = setup();
		const a = await identify({});
		const b = await identify({ agent: "" });
		expect(a.visitorId.equals(b.visitorId)).toBe(true);
	});

	it("is two unrelated ids and two sessions for one person on two sites", async () => {
		const { identify } = setup();
		const a = await identify({ agent: "A/1" });
		const b = await identify({ agent: "A/1", siteId: OTHER_SITE });
		expect(a.visitorId.equals(b.visitorId)).toBe(false);
		expect(a.session.id).not.toBe(b.session.id);
		expect(a.session.siteId).toBe(SITE);
		expect(b.session.siteId).toBe(OTHER_SITE);
	});

	it("differs the next day", async () => {
		const { identify } = setup();
		const a = await identify({ agent: "A/1" });
		const b = await identify({
			agent: "A/1",
			at: new Date(T0 + 24 * 60 * MIN),
		});
		expect(a.visitorId.equals(b.visitorId)).toBe(false);
	});

	it("ignores a forged header from an untrusted peer", async () => {
		const { identify } = setup({ trusted: ["172.18.0.1"] });
		const a = await identify({ agent: "A/1", forwardedFor: "203.0.113.50" });
		const b = await identify({ agent: "A/1", forwardedFor: "203.0.113.51" });
		const c = await identify({ agent: "A/1" });
		expect(a.visitorId.equals(b.visitorId)).toBe(true);
		expect(a.visitorId.equals(c.visitorId)).toBe(true);
	});

	it("reads the header from a trusted peer", async () => {
		const { identify } = setup({ trusted: ["172.18.0.1"] });
		const via = (forwardedFor: string) =>
			identify({ agent: "A/1", socketAddress: "172.18.0.1", forwardedFor });
		const a = await via("203.0.113.50");
		const b = await via("203.0.113.51");
		const again = await via("203.0.113.50");
		expect(a.visitorId.equals(b.visitorId)).toBe(false);
		expect(a.visitorId.equals(again.visitorId)).toBe(true);
	});

	it("makes the salt once per day and reads it from memory after that", async () => {
		const { identify, store } = setup();
		for (let i = 0; i < 5; i++) {
			await identify({ agent: "A/1", at: new Date(T0 + i * MIN) });
		}
		expect(store.reads.getOrCreateSalt).toBe(1);
		expect(store.salts.size).toBe(1);
		expect([...store.salts.keys()]).toEqual(["2026-12-06"]);
		expect([...store.salts.values()][0]).toHaveLength(32);
	});

	it("deletes salts older than yesterday once a day, whether or not this process runs jobs (#63 keeps it as a backstop)", async () => {
		// The resolver knows nothing of METRICS_JOBS. This is the delete that
		// holds when no runner is alive anywhere.
		const { identify, store } = setup();
		for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
			store.salts.set(day, randomBytes(32));
		}
		await identify({ agent: "A/1" });
		expect([...store.salts.keys()].sort()).toEqual(["2026-12-06"]);
		store.salts.set("2026-12-04", randomBytes(32));
		store.salts.set("2026-12-05", randomBytes(32));
		await identify({ agent: "A/1", at: new Date(T0 + MIN) });
		// Already cleaned today, so nothing runs again and yesterday's stays.
		expect([...store.salts.keys()].sort()).toEqual([
			"2026-12-04",
			"2026-12-05",
			"2026-12-06",
		]);
		expect(store.reads.deleteSaltsBefore).toBe(1);
		await identify({ agent: "A/1", at: new Date(T0 + 24 * 60 * MIN) });
		expect([...store.salts.keys()].sort()).toEqual([
			"2026-12-06",
			"2026-12-07",
		]);
		expect(store.reads.deleteSaltsBefore).toBe(2);
	});
});

describe("a session", () => {
	it("counts page views and events, and keeps entry and exit pages", async () => {
		const { identify } = setup();
		const first = await identify({
			agent: "A/1",
			url: "https://a.test/pricing?x=1#y",
		});
		expect(first.session).toMatchObject({
			siteId: SITE,
			pageviews: 1,
			events: 1,
			entryPage: "/pricing",
			exitPage: "/pricing",
		});
		const second = await identify({
			agent: "A/1",
			url: "https://a.test/signup",
			at: new Date(T0 + 2 * MIN),
		});
		expect(second.session.id).toBe(first.session.id);
		expect(second.session).toMatchObject({
			pageviews: 2,
			events: 2,
			entryPage: "/pricing",
			exitPage: "/signup",
		});
		expect(second.session.startedAt.getTime()).toBe(T0);
		expect(second.session.lastActivityAt.getTime()).toBe(T0 + 2 * MIN);
	});

	it("does not change the pages on a custom event with no address", async () => {
		const { identify } = setup();
		await identify({ agent: "A/1", url: "https://a.test/pricing" });
		const custom = await identify({
			agent: "A/1",
			type: "event",
			url: null,
			at: new Date(T0 + MIN),
		});
		expect(custom.session).toMatchObject({
			pageviews: 1,
			events: 2,
			entryPage: "/pricing",
			exitPage: "/pricing",
		});
	});

	it("starts with no pages when the first event is a custom event with no address", async () => {
		const { identify } = setup();
		const custom = await identify({ agent: "A/1", type: "event", url: null });
		expect(custom.session).toMatchObject({
			pageviews: 0,
			events: 1,
			entryPage: null,
			exitPage: null,
		});
		const view = await identify({
			agent: "A/1",
			url: "https://a.test/x",
			at: new Date(T0 + MIN),
		});
		expect(view.session).toMatchObject({ entryPage: "/x", exitPage: "/x" });
	});

	it("caps the length of a page", async () => {
		const { identify } = setup();
		const long = await identify({
			agent: "A/1",
			url: `https://a.test/${"p".repeat(1500)}`,
		});
		expect(long.session.entryPage).toHaveLength(512);
	});

	it("keeps a gap of 29 minutes and of exactly 30, and ends it at 31", async () => {
		const { identify } = setup();
		let at = T0;
		const first = await identify({ agent: "A/1", at: new Date(at) });
		expect(SESSION_GAP_MS).toBe(30 * MIN);
		at += 29 * MIN;
		const at29 = await identify({ agent: "A/1", at: new Date(at) });
		expect(at29.session.id).toBe(first.session.id);
		at += 30 * MIN;
		const at30 = await identify({ agent: "A/1", at: new Date(at) });
		expect(at30.session.id).toBe(first.session.id);
		expect(at30.session.events).toBe(3);
		at += 31 * MIN;
		const at31 = await identify({ agent: "A/1", at: new Date(at) });
		expect(at31.session.id).not.toBe(first.session.id);
		expect(at31.session.events).toBe(1);
		expect(at31.visitorId.equals(first.visitorId)).toBe(true);
	});

	it("crosses midnight with yesterday's salt, and carries yesterday's visitor id", async () => {
		const { identify } = setup();
		const before = await identify({
			agent: "A/1",
			at: new Date("2026-12-06T23:50:00Z"),
		});
		const after = await identify({
			agent: "A/1",
			url: "https://a.test/next",
			at: new Date("2026-12-07T00:10:00Z"),
		});
		expect(after.session.id).toBe(before.session.id);
		expect(after.visitorId.equals(before.visitorId)).toBe(true);
		expect(after.session.events).toBe(2);
		expect(after.session.exitPage).toBe("/next");
		// And a person who was not there before midnight gets a new id.
		const fresh = await identify({
			agent: "B/1",
			at: new Date("2026-12-07T00:10:00Z"),
		});
		expect(fresh.visitorId.equals(before.visitorId)).toBe(false);
	});

	it("goes on past midnight for as long as the gap stays under 30 minutes", async () => {
		const { identify } = setup();
		const first = await identify({
			agent: "A/1",
			at: new Date("2026-12-06T23:50:00Z"),
		});
		let id = first;
		for (let i = 1; i <= 4; i++) {
			id = await identify({
				agent: "A/1",
				at: new Date(Date.parse("2026-12-06T23:50:00Z") + i * 25 * MIN),
			});
		}
		expect(id.session.id).toBe(first.session.id);
		expect(id.session.events).toBe(5);
	});

	it("does not look at yesterday for an event of a new visitor, and creates no salt for it", async () => {
		const { identify, store } = setup();
		await identify({ agent: "A/1" });
		expect(store.salts.size).toBe(1);
		expect(store.reads.findSalt).toBe(1);
	});

	it("starts a new session across midnight when the gap is over 30 minutes", async () => {
		const { identify } = setup();
		const before = await identify({
			agent: "A/1",
			at: new Date("2026-12-06T23:20:00Z"),
		});
		const after = await identify({
			agent: "A/1",
			at: new Date("2026-12-07T00:10:00Z"),
		});
		expect(after.session.id).not.toBe(before.session.id);
		expect(after.visitorId.equals(before.visitorId)).toBe(false);
	});

	it("finds the session again in the store after the cache is emptied", async () => {
		const { identify, resolver, flush, store } = setup();
		const first = await identify({ agent: "A/1", url: "https://a.test/one" });
		await flush(first);
		resolver.clearSessionCache();
		expect(resolver.openSessions()).toBe(0);
		const next = await identify({
			agent: "A/1",
			url: "https://a.test/two",
			at: new Date(T0 + 10 * MIN),
		});
		expect(store.reads.findOpenSession).toBeGreaterThan(0);
		expect(next.session.id).toBe(first.session.id);
		expect(next.session).toMatchObject({
			events: 2,
			pageviews: 2,
			entryPage: "/one",
			exitPage: "/two",
		});
	});

	it("also finds a session of yesterday's id in the store after the cache is emptied", async () => {
		const { identify, resolver, flush } = setup();
		const first = await identify({
			agent: "A/1",
			at: new Date("2026-12-06T23:50:00Z"),
		});
		await flush(first);
		resolver.clearSessionCache();
		const next = await identify({
			agent: "A/1",
			at: new Date("2026-12-07T00:05:00Z"),
		});
		expect(next.session.id).toBe(first.session.id);
		expect(next.visitorId.equals(first.visitorId)).toBe(true);
	});

	it("does not leak an open session from one site to another", async () => {
		const { identify, resolver, flush } = setup();
		const a = await identify({ agent: "A/1" });
		await flush(a);
		resolver.clearSessionCache();
		const b = await identify({ agent: "A/1", siteId: OTHER_SITE });
		expect(b.session.id).not.toBe(a.session.id);
	});

	it("gives two events at the same moment from one visitor one session", async () => {
		const { identify } = setup();
		const [a, b] = await Promise.all([
			identify({ agent: "A/1" }),
			identify({ agent: "A/1", type: "event", url: null }),
		]);
		expect(a.session.id).toBe(b.session.id);
	});

	it("bounds the cache and drops sessions idle for more than 30 minutes", async () => {
		const { identify, resolver } = setup({ maxOpenSessions: 3 });
		for (let i = 0; i < 6; i++) {
			await identify({ agent: `A/${i}`, at: new Date(T0 + i * MIN) });
		}
		expect(resolver.openSessions()).toBe(3);
		await identify({ agent: "late", at: new Date(T0 + 60 * MIN) });
		expect(resolver.openSessions()).toBe(1);
	});

	it("feeds the address watch with the address and never returns it", async () => {
		const store = fakeStore();
		const lines: unknown[] = [];
		const watch = createAddressWatch({ logger: { log: (e) => lines.push(e) } });
		const resolver = createVisitorResolver({ store, watch });
		for (let i = 0; i < 60; i++) {
			const result = await resolver.identify({
				siteId: SITE,
				socketAddress: "198.51.100.200",
				headers: new Headers({ "user-agent": `UA/${i}` }),
				type: "pageview",
				url: "https://a.test/",
				at: new Date(T0 + i * 1000),
			});
			expect(JSON.stringify(result)).not.toContain("198.51.100.200");
		}
		expect(watch.state()).toEqual({ raised: true, looked: 60 });
	});
});

describe("the source of a session (#43)", () => {
	const label = (over: Partial<SessionSource> = {}): SessionSource => ({
		channel: "direct",
		source: null,
		referrerHost: null,
		utmSource: null,
		utmMedium: null,
		utmCampaign: null,
		utmTerm: null,
		utmContent: null,
		landingPage: "/",
		rulesVersion: 1,
		...over,
	});
	const referral = label({
		channel: "referral",
		source: "blog.example.org",
		referrerHost: "blog.example.org",
		landingPage: "/two",
	});

	it("is taken from the event that starts the session", async () => {
		const { identify } = setup();
		const first = await identify({ agent: "A/1", source: () => label() });
		expect(first.session.source).toEqual(label());
	});

	it("is null when no source is given", async () => {
		const { identify } = setup();
		const first = await identify({ agent: "A/1" });
		expect(first.session.source).toBeNull();
	});

	it("is never changed by a later event, and is not even asked for", async () => {
		const { identify } = setup();
		let asked = 0;
		const ask = (value: SessionSource) => () => {
			asked++;
			return value;
		};
		const first = await identify({ agent: "A/1", source: ask(label()) });
		const next = await identify({
			agent: "A/1",
			url: "https://a.test/two",
			at: new Date(T0 + MIN),
			source: ask(referral),
		});
		expect(next.session.id).toBe(first.session.id);
		expect(next.session.source).toEqual(label());
		expect(asked).toBe(1);
	});

	it("is kept when the session is found again in the table", async () => {
		const { identify, resolver, flush } = setup();
		const first = await identify({ agent: "A/1", source: () => label() });
		await flush(first);
		resolver.clearSessionCache();
		const next = await identify({
			agent: "A/1",
			at: new Date(T0 + 5 * MIN),
			source: () => referral,
		});
		expect(next.session.id).toBe(first.session.id);
		expect(next.session.source).toEqual(label());
	});

	it("is kept across midnight", async () => {
		const { identify, resolver, flush } = setup();
		const first = await identify({
			agent: "A/1",
			at: new Date("2026-12-06T23:50:00Z"),
			source: () => label(),
		});
		await flush(first);
		resolver.clearSessionCache();
		const next = await identify({
			agent: "A/1",
			at: new Date("2026-12-07T00:05:00Z"),
			source: () => referral,
		});
		expect(next.session.id).toBe(first.session.id);
		expect(next.session.source).toEqual(label());
	});

	it("is asked for again by the event that starts a new session", async () => {
		const { identify } = setup();
		const first = await identify({ agent: "A/1", source: () => label() });
		const later = await identify({
			agent: "A/1",
			at: new Date(T0 + 31 * MIN),
			source: () => referral,
		});
		expect(later.session.id).not.toBe(first.session.id);
		expect(later.session.source).toEqual(referral);
	});
});

describe("the end of a session (#79)", () => {
	it("ends the open session on a reset mark, and the marked event starts the next one", async () => {
		const { identify } = setup();
		const first = await identify({ agent: "A/1" });
		const marked = await identify({
			agent: "A/1",
			reset: true,
			at: new Date(T0 + MIN),
		});
		const after = await identify({ agent: "A/1", at: new Date(T0 + 2 * MIN) });
		expect(marked.session.id).not.toBe(first.session.id);
		expect(marked.session).toMatchObject({ events: 1, pageviews: 1 });
		expect(after.session.id).toBe(marked.session.id);
		expect(marked.visitorId.equals(first.visitorId)).toBe(true);
	});

	it("ends a session found in the table on a reset mark too", async () => {
		const { identify, resolver, flush } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		resolver.clearSessionCache();
		const marked = await identify({
			agent: "A/1",
			reset: true,
			at: new Date(T0 + MIN),
		});
		expect(marked.session.id).not.toBe(first.session.id);
	});

	it("starts a session as usual for a reset mark with no open session", async () => {
		const { identify } = setup();
		const marked = await identify({ agent: "A/1", reset: true });
		expect(marked.session).toMatchObject({ events: 1 });
	});

	it("never continues a session from the table that has a link", async () => {
		const { identify, resolver, flush, store } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		store.links.set(first.session.id, "user-a");
		resolver.clearSessionCache();
		const next = await identify({ agent: "A/1", at: new Date(T0 + 5 * MIN) });
		expect(next.session.id).not.toBe(first.session.id);
		// The same session goes on while it is in memory.
		const again = await identify({ agent: "A/1", at: new Date(T0 + 6 * MIN) });
		expect(again.session.id).toBe(next.session.id);
	});

	it("does not continue an ended session from the table when its successor left the cache unwritten", async () => {
		const { identify, flush } = setup({ maxOpenSessions: 2 });
		const first = await identify({ agent: "A/1" });
		await flush(first);
		const marked = await identify({
			agent: "A/1",
			reset: true,
			at: new Date(T0 + MIN),
		});
		// Two other visitors push the unwritten successor out of the cache.
		await identify({ agent: "B/1", at: new Date(T0 + 2 * MIN) });
		await identify({ agent: "C/1", at: new Date(T0 + 3 * MIN) });
		const next = await identify({ agent: "A/1", at: new Date(T0 + 4 * MIN) });
		expect(next.session.id).not.toBe(first.session.id);
		expect(marked.session.id).not.toBe(first.session.id);
	});

	it("continues no session from the table for 30 minutes once it has forgotten an ended one", async () => {
		const { identify, flush } = setup({ maxOpenSessions: 1 });
		const a = await identify({ agent: "A/1" });
		await flush(a);
		await identify({ agent: "A/1", reset: true, at: new Date(T0 + MIN) });
		const b = await identify({ agent: "B/1", at: new Date(T0 + 2 * MIN) });
		await flush(b);
		// A second end, over what memory holds, so the first is forgotten.
		await identify({ agent: "B/1", reset: true, at: new Date(T0 + 3 * MIN) });
		const next = await identify({ agent: "A/1", at: new Date(T0 + 4 * MIN) });
		expect(next.session.id).not.toBe(a.session.id);
		// A session written and pushed out of memory is not continued either.
		await flush(next);
		await identify({ agent: "C/1", at: new Date(T0 + 5 * MIN) });
		const split = await identify({ agent: "A/1", at: new Date(T0 + 6 * MIN) });
		expect(split.session.id).not.toBe(next.session.id);
		// Once 30 minutes have passed since the forgotten session's last event,
		// sessions are found in the table again.
		await flush(split);
		await identify({ agent: "C/1", at: new Date(T0 + 7 * MIN) });
		const late = await identify({
			agent: "A/1",
			at: new Date(T0 + 6 * MIN + 30 * MIN),
		});
		expect(late.session.id).toBe(split.session.id);
	});

	it("splits sessions only on the site whose ended ids it had to forget", async () => {
		const { identify, flush } = setup({ maxOpenSessions: 1 });
		const b = await identify({ agent: "B/1", siteId: OTHER_SITE });
		await flush(b);
		// A flood of resets on one site, more than memory holds.
		await identify({ agent: "A/1", at: new Date(T0 + MIN) });
		await identify({ agent: "A/1", reset: true, at: new Date(T0 + 2 * MIN) });
		await identify({ agent: "A/2", at: new Date(T0 + 3 * MIN) });
		await identify({ agent: "A/2", reset: true, at: new Date(T0 + 4 * MIN) });
		// The other site's session is found in the table and goes on.
		const next = await identify({
			agent: "B/1",
			siteId: OTHER_SITE,
			at: new Date(T0 + 5 * MIN),
		});
		expect(next.session.id).toBe(b.session.id);
	});

	it("does not continue a session from the table whose last event came before the process started", async () => {
		const { identify, flush, store } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		// A new resolver on the same store, as after a restart.
		const restarted = createVisitorResolver({ store });
		const next = await restarted.identify({
			siteId: SITE,
			socketAddress: "198.51.100.1",
			headers: new Headers({ "user-agent": "A/1" }),
			type: "pageview",
			url: "https://a.test/",
			at: new Date(T0 + 5 * MIN),
		});
		expect(next.session.id).not.toBe(first.session.id);
		// A session this process wrote is found in the table again.
		await flush(next);
		restarted.clearSessionCache();
		const again = await restarted.identify({
			siteId: SITE,
			socketAddress: "198.51.100.1",
			headers: new Headers({ "user-agent": "A/1" }),
			type: "pageview",
			url: "https://a.test/",
			at: new Date(T0 + 6 * MIN),
		});
		expect(again.session.id).toBe(next.session.id);
	});

	it("keeps an ended id for 30 minutes after the session's latest event, also when the caller holds an older copy", async () => {
		const { identify, flush, resolver } = setup();
		const first = await identify({ agent: "A/1" });
		const later = await identify({ agent: "A/1", at: new Date(T0 + 10 * MIN) });
		await flush(later);
		// Ended with the copy from 10:00, when memory knows of 10:10.
		resolver.endSession(first.session, new Date(T0 + 11 * MIN));
		// Another end on the site, at 10:35, forgets the ids that ran out.
		await identify({ agent: "B/1", at: new Date(T0 + 34 * MIN) });
		await identify({ agent: "B/1", reset: true, at: new Date(T0 + 35 * MIN) });
		// The table offers the session until 10:40. It is not taken up.
		const next = await identify({ agent: "A/1", at: new Date(T0 + 38 * MIN) });
		expect(next.session.id).not.toBe(first.session.id);
	});
});

describe("the open session of an identify (#83)", () => {
	const request = (agent: string, socketAddress = "198.51.100.1") => ({
		socketAddress,
		headers: new Headers({ "user-agent": agent }),
	});

	it("finds the visitor's open session from the request's address and agent, and counts no event", async () => {
		const { identify, resolver } = setup();
		const first = await identify({ agent: "A/1" });
		const found = await resolver.openSession({
			siteId: SITE,
			at: new Date(T0 + 5 * MIN),
			client: request("A/1"),
		});
		expect(found?.id).toBe(first.session.id);
		expect(found).toMatchObject({ events: 1, pageviews: 1 });
		expect(found?.lastActivityAt).toEqual(new Date(T0));
		expect(resolver.isCurrent(found as never, new Date(T0 + 5 * MIN))).toBe(
			true,
		);
		// The next event goes on in the same session, as the first after it.
		const next = await identify({ agent: "A/1", at: new Date(T0 + 6 * MIN) });
		expect(next.session).toMatchObject({ id: first.session.id, events: 2 });
	});

	it("finds the same session from an address and an agent a site's backend passes on", async () => {
		const { identify, resolver } = setup();
		const first = await identify({ agent: "A/1" });
		for (const address of ["198.51.100.1", "::ffff:198.51.100.1"]) {
			const found = await resolver.openSession({
				siteId: SITE,
				at: new Date(T0 + MIN),
				client: { address, userAgent: "A/1" },
			});
			expect(found?.id, address).toBe(first.session.id);
		}
	});

	it("hashes a translated client as IPv4 across browser events, backend reports and session lookup", async () => {
		const { identify, resolver } = setup({
			trusted: ["10.0.0.1"],
			translations: ["64:ff9b::/96"],
		});
		const agent = "A/1";
		const address = "64:ff9b::203.0.113.9";
		const first = await identify({ agent, socketAddress: "203.0.113.9" });
		const proxy = await identify({
			agent,
			socketAddress: "10.0.0.1",
			forwardedFor: address,
		});
		const backend = await identify({ client: { address, userAgent: agent } });
		expect(proxy.visitorId).toEqual(first.visitorId);
		expect(backend.visitorId).toEqual(first.visitorId);
		const found = await resolver.openSession({
			siteId: SITE,
			at: new Date(T0 + MIN),
			client: { address, userAgent: agent },
		});
		expect(found?.id).toBe(first.session.id);
	});
	it("reads the address behind a trusted proxy as an event does", async () => {
		const { identify, resolver } = setup({ trusted: ["10.0.0.1"] });
		const first = await identify({
			agent: "A/1",
			socketAddress: "10.0.0.1",
			forwardedFor: "203.0.113.9",
		});
		const found = await resolver.openSession({
			siteId: SITE,
			at: new Date(T0 + MIN),
			client: { address: "203.0.113.9", userAgent: "A/1" },
		});
		expect(found?.id).toBe(first.session.id);
	});

	it("finds nothing for another agent, another address, another site, an address that is not one, and no event at all", async () => {
		const { identify, resolver } = setup();
		const none = (
			client: Parameters<typeof resolver.openSession>[0]["client"],
			siteId = SITE,
		) => resolver.openSession({ siteId, at: new Date(T0 + MIN), client });
		expect(await none(request("A/1"))).toBeNull();
		await identify({ agent: "A/1" });
		expect(await none(request("B/1"))).toBeNull();
		expect(await none(request("A/1", "198.51.100.2"))).toBeNull();
		expect(await none(request("A/1"), OTHER_SITE)).toBeNull();
		expect(
			await none({ address: "not an address", userAgent: "A/1" }),
		).toBeNull();
		expect(resolver.openSessions()).toBe(1);
	});

	it("finds nothing once the session has been idle for more than 30 minutes, or was ended", async () => {
		const { identify, resolver } = setup();
		const first = await identify({ agent: "A/1" });
		const at = (ms: number) =>
			resolver.openSession({
				siteId: SITE,
				at: new Date(T0 + ms),
				client: request("A/1"),
			});
		expect((await at(SESSION_GAP_MS))?.id).toBe(first.session.id);
		expect(await at(SESSION_GAP_MS + 1)).toBeNull();
		resolver.endSession(first.session, new Date(T0 + MIN));
		expect(await at(2 * MIN)).toBeNull();
	});

	it("finds a session that began before midnight under yesterday's id", async () => {
		const { identify, resolver } = setup();
		const before = Date.parse("2026-12-06T23:50:00Z");
		const first = await identify({ agent: "A/1", at: new Date(before) });
		const found = await resolver.openSession({
			siteId: SITE,
			at: new Date(before + 15 * MIN),
			client: request("A/1"),
		});
		expect(found?.id).toBe(first.session.id);
	});

	it("finds a session in the table that an event would continue, and makes it the open one", async () => {
		const { identify, resolver, flush, store } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		resolver.clearSessionCache();
		const found = await resolver.openSession({
			siteId: SITE,
			at: new Date(T0 + MIN),
			client: request("A/1"),
		});
		expect(found?.id).toBe(first.session.id);
		expect(resolver.isCurrent(found as never, new Date(T0 + MIN))).toBe(true);
		// One with a link is not continued, so it is not found either.
		store.links.set(first.session.id, "user-a");
		resolver.clearSessionCache();
		expect(
			await resolver.openSession({
				siteId: SITE,
				at: new Date(T0 + 2 * MIN),
				client: request("A/1"),
			}),
		).toBeNull();
	});

	it("does not take a session from the table before this process has handled an event", async () => {
		const { identify, flush, store } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		const restarted = createVisitorResolver({ store });
		expect(
			await restarted.openSession({
				siteId: SITE,
				at: new Date(T0 + MIN),
				client: request("A/1"),
			}),
		).toBeNull();
	});

	it("runs in the visitor's lanes, so an event that comes meanwhile is not undone by a session read from the table (review of #83)", async () => {
		const { identify, resolver, store, flush } = setup();
		const first = await identify({ agent: "A/1" });
		await flush(first);
		// The session is in the table only, as after a full cache.
		resolver.clearSessionCache();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const find = store.findOpenSession.bind(store);
		let calls = 0;
		store.findOpenSession = async (...args) => {
			calls++;
			// The identify's read of the table is slow.
			if (calls === 1) await gate;
			return find(...args);
		};
		const looking = resolver.openSession({
			siteId: SITE,
			at: new Date(T0 + 5 * MIN),
			client: request("A/1"),
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Meanwhile the visitor signs out on another page.
		const after = identify({
			agent: "A/1",
			at: new Date(T0 + 6 * MIN),
			reset: true,
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		release();
		expect((await looking)?.id).toBe(first.session.id);
		const fresh = await after;
		expect(fresh.session.id).not.toBe(first.session.id);
		// The visitor's next event goes on in the session the reset started.
		const next = await identify({ agent: "A/1", at: new Date(T0 + 7 * MIN) });
		expect(next.session.id).toBe(fresh.session.id);
	});
});

describe("a page request reported by the site's server (#89)", () => {
	const SEC = 1000;
	/** A page request as the site's backend passes it on. */
	const reported = (
		identify: ReturnType<typeof setup>["identify"],
		over: Partial<IdentifyInput> = {},
	) =>
		identify({
			client: { address: "198.51.100.1", userAgent: "A/1" },
			headers: new Headers({ "user-agent": "the backend's own agent" }),
			socketAddress: "203.0.113.9",
			origin: "request",
			...over,
		});

	it("makes the visitor id and the session a browser event makes for the same address and agent", async () => {
		const { identify } = setup();
		const browser = await identify({ agent: "A/1" });
		const request = await reported(identify, {
			url: "https://a.test/other",
			at: new Date(T0 + SEC),
		});
		expect(request.visitorId.equals(browser.visitorId)).toBe(true);
		expect(request.session.id).toBe(browser.session.id);
		expect(request.session.pageviews).toBe(2);
		expect(JSON.stringify(request)).not.toContain("198.51.100.1");
	});

	it("reads neither the socket nor the headers when the backend passes the client on", async () => {
		const { identify } = setup();
		const a = await reported(identify);
		const b = await reported(identify, {
			socketAddress: "203.0.113.10",
			headers: new Headers({ "user-agent": "another backend" }),
			at: new Date(T0 + 40 * MIN),
		});
		expect(a.visitorId.equals(b.visitorId)).toBe(true);
	});

	it("counts a page once when the server reports it first and the script sends it after", async () => {
		const { identify } = setup();
		const request = await reported(identify);
		const browser = await identify({
			agent: "A/1",
			at: new Date(T0 + 2 * SEC),
		});
		expect(request.duplicate).toBe(false);
		expect(browser.duplicate).toBe(true);
		expect(browser.session.id).toBe(request.session.id);
		expect(browser.session.pageviews).toBe(1);
		// The script's page view takes the place of the server's, at its time.
		expect(request.replacesRequestAt).toBeNull();
		expect(browser.replacesRequestAt?.getTime()).toBe(T0);
	});

	it("counts a page once when the script sends it first and the server reports it after", async () => {
		const { identify } = setup();
		// The site has reported a page request before, for another visitor.
		await reported(identify, {
			client: { address: "198.51.100.99", userAgent: "Other/1" },
			at: new Date(T0 - SEC),
		});
		const browser = await identify({ agent: "A/1" });
		const request = await reported(identify, { at: new Date(T0 + 2 * SEC) });
		expect(browser.duplicate).toBe(false);
		expect(request.duplicate).toBe(true);
		// The browser's row is stored already and stays. Nothing is replaced.
		expect(request.replacesRequestAt).toBeNull();
		expect(request.session.pageviews).toBe(1);
	});

	it("keeps no mark, and hashes no page, on a site that has never reported a page request", async () => {
		const { identify, resolver } = setup();
		for (let i = 0; i < 5; i++) {
			await identify({ agent: `A/${i}`, at: new Date(T0 + i * SEC) });
		}
		expect(resolver.pageMarks()).toBe(0);
		await reported(identify, { at: new Date(T0 + 10 * SEC) });
		expect(resolver.pageMarks()).toBe(1);
	});

	it("forgets the marks of a session when another session of the visitor takes its place", async () => {
		const { identify, resolver } = setup();
		await reported(identify);
		expect(resolver.pageMarks()).toBe(1);
		// 31 minutes later the same visitor starts a new session.
		const next = await reported(identify, {
			url: "https://a.test/later",
			at: new Date(T0 + 31 * MIN),
		});
		expect(next.duplicate).toBe(false);
		expect(resolver.pageMarks()).toBe(1);
	});

	it("counts two pages for two paths, and for one path 61 seconds apart", async () => {
		const { identify } = setup();
		await reported(identify);
		const other = await identify({
			agent: "A/1",
			url: "https://a.test/pricing",
			at: new Date(T0 + SEC),
		});
		expect(other.duplicate).toBe(false);
		const late = await identify({ agent: "A/1", at: new Date(T0 + 61 * SEC) });
		expect(late.duplicate).toBe(false);
		expect(late.session.pageviews).toBe(3);
	});

	it("matches two quick reloads in the order they came", async () => {
		const { identify } = setup();
		await reported(identify);
		await reported(identify, { at: new Date(T0 + SEC) });
		const first = await identify({ agent: "A/1", at: new Date(T0 + 2 * SEC) });
		const second = await identify({ agent: "A/1", at: new Date(T0 + 3 * SEC) });
		const third = await identify({ agent: "A/1", at: new Date(T0 + 4 * SEC) });
		expect([first.duplicate, second.duplicate, third.duplicate]).toEqual([
			true,
			true,
			false,
		]);
		expect(
			[first, second, third].map((r) => r.replacesRequestAt?.getTime() ?? null),
		).toEqual([T0, T0 + SEC, null]);
		expect(third.session.pageviews).toBe(3);
	});

	it("never matches two page views from the same side", async () => {
		const { identify } = setup();
		// The site has reported a page request before, for another visitor.
		await reported(identify, {
			client: { address: "198.51.100.99", userAgent: "Other/1" },
			at: new Date(T0 - SEC),
		});
		await identify({ agent: "A/1" });
		const again = await identify({ agent: "A/1", at: new Date(T0 + SEC) });
		expect(again.duplicate).toBe(false);
		await reported(identify, { at: new Date(T0 + 2 * SEC) });
		await reported(identify, { at: new Date(T0 + 3 * SEC) });
		const last = await reported(identify, { at: new Date(T0 + 4 * SEC) });
		expect(last.duplicate).toBe(false);
		expect(last.session.pageviews).toBe(3);
	});

	it("leaves a custom event out of the rule", async () => {
		const { identify } = setup();
		await reported(identify);
		const custom = await identify({
			agent: "A/1",
			type: "event",
			at: new Date(T0 + SEC),
		});
		expect(custom.duplicate).toBe(false);
		expect(custom.session.events).toBe(2);
	});

	it("does not match across visitors or sessions", async () => {
		const { identify } = setup();
		await reported(identify);
		const stranger = await identify({ agent: "B/1", at: new Date(T0 + SEC) });
		expect(stranger.duplicate).toBe(false);
		const reset = await identify({
			agent: "A/1",
			reset: true,
			at: new Date(T0 + 2 * SEC),
		});
		expect(reset.duplicate).toBe(false);
	});

	it("feeds the address watch with the address the backend passed on", async () => {
		const store = fakeStore();
		const watch = createAddressWatch({ logger: { log: () => {} } });
		const resolver = createVisitorResolver({ store, watch });
		for (let i = 0; i < 60; i++) {
			await resolver.identify({
				siteId: SITE,
				socketAddress: `203.0.113.${i}`,
				headers: new Headers(),
				client: { address: "198.51.100.7", userAgent: `UA/${i}` },
				origin: "request",
				type: "pageview",
				url: "https://a.test/",
				at: new Date(T0 + i * 1000),
			});
		}
		expect(watch.state()).toEqual({ raised: true, looked: 60 });
	});
});

describe("an event the buffer refused (#343)", () => {
	const SEC = 1000;
	const refuse = () => false;

	it("leaves the session it would have continued as it was", async () => {
		const { identify } = setup();
		await identify({ agent: "A/1", url: "https://a.test/a" });
		const offered: number[] = [];
		const refused = await identify({
			agent: "A/1",
			url: "https://a.test/b",
			at: new Date(T0 + MIN),
			take: (identity) => {
				offered.push(identity.session.pageviews);
				return false;
			},
		});
		// The buffer was shown the session as the event would leave it.
		expect(offered).toEqual([2]);
		expect(refused.refused).toBe(true);
		const next = await identify({
			agent: "A/1",
			type: "event",
			url: null,
			at: new Date(T0 + 2 * MIN),
		});
		expect(next.refused).toBe(false);
		expect(next.session).toMatchObject({
			pageviews: 1,
			events: 2,
			exitPage: "/a",
		});
		expect(next.session.lastActivityAt.getTime()).toBe(T0 + 2 * MIN);
	});

	it("makes no session when it was the first, so the next event starts one with its own page, time and source", async () => {
		const { identify, resolver } = setup();
		const sourceOf = (landingPage: string) => (): SessionSource => ({
			channel: landingPage === "/landing" ? "referral" : "direct",
			source: null,
			referrerHost: null,
			utmSource: null,
			utmMedium: null,
			utmCampaign: null,
			utmTerm: null,
			utmContent: null,
			landingPage,
			rulesVersion: 1,
		});
		const refused = await identify({
			agent: "A/1",
			url: "https://a.test/landing",
			source: sourceOf("/landing"),
			take: refuse,
		});
		expect(refused.refused).toBe(true);
		expect(resolver.openSessions()).toBe(0);
		const next = await identify({
			agent: "A/1",
			url: "https://a.test/second",
			at: new Date(T0 + SEC),
			source: sourceOf("/second"),
		});
		expect(next.session.id).not.toBe(refused.session.id);
		expect(next.session).toMatchObject({
			pageviews: 1,
			events: 1,
			entryPage: "/second",
			exitPage: "/second",
		});
		expect(next.session.startedAt.getTime()).toBe(T0 + SEC);
		expect(next.session.source?.channel).toBe("direct");
	});

	it("keeps no mark of a refused page, so the same page from the other origin is counted, and a retry is matched", async () => {
		const { identify, resolver } = setup();
		const reported = (over: Partial<IdentifyInput> = {}) =>
			identify({
				client: { address: "198.51.100.1", userAgent: "A/1" },
				origin: "request",
				url: "https://a.test/docs",
				...over,
			});
		await reported({ url: "https://a.test/first" });
		expect(resolver.pageMarks()).toBe(1);
		// The report of /docs is refused, and the backend sends it again.
		const refused = await reported({ at: new Date(T0 + SEC), take: refuse });
		expect(refused.refused).toBe(true);
		expect(resolver.pageMarks()).toBe(1);
		const retry = await reported({ at: new Date(T0 + 2 * SEC) });
		expect(retry.duplicate).toBe(false);
		expect(retry.session.pageviews).toBe(2);
		// The script's page view of /docs matches the retry, the row that was
		// taken, and not the refused one.
		const browser = await identify({
			agent: "A/1",
			url: "https://a.test/docs",
			at: new Date(T0 + 3 * SEC),
		});
		expect(browser.duplicate).toBe(true);
		expect(browser.replacesRequestAt?.getTime()).toBe(T0 + 2 * SEC);
		expect(browser.session.pageviews).toBe(2);
	});

	it("keeps no mark of a refused page view of the script, so the site's report of that page is stored and counted", async () => {
		const { identify, resolver } = setup();
		const reported = (over: Partial<IdentifyInput> = {}) =>
			identify({
				client: { address: "198.51.100.1", userAgent: "A/1" },
				origin: "request",
				url: "https://a.test/docs",
				...over,
			});
		await reported({ url: "https://a.test/first" });
		// The script's page view of /docs is refused.
		const refused = await identify({
			agent: "A/1",
			url: "https://a.test/docs",
			at: new Date(T0 + SEC),
			take: refuse,
		});
		// The site's report of /docs arrives after it. It matches nothing, so
		// it is stored, where it used to be a duplicate of a page with no row.
		const report = await reported({ at: new Date(T0 + 2 * SEC) });
		expect(report.duplicate).toBe(false);
		expect(report.refused).toBe(false);
		expect(report.session.pageviews).toBe(2);
		expect(resolver.pageMarks()).toBe(2);
		expect(refused.refused).toBe(true);
	});

	it("decides and changes the session in one step, so two events at once never both count for one free place", async () => {
		const { identify } = setup();
		let room = 1;
		const take = () => room-- > 0;
		const both = await Promise.all([
			identify({ agent: "A/1", url: "https://a.test/one", take }),
			identify({ agent: "A/1", url: "https://a.test/two", take }),
		]);
		expect(both.map((identity) => identity.refused)).toEqual([false, true]);
		room = 1;
		const third = await identify({
			agent: "A/1",
			url: "https://a.test/three",
			at: new Date(T0 + SEC),
			take,
		});
		expect(third.session.id).toBe(both[0].session.id);
		expect(third.session).toMatchObject({
			pageviews: 2,
			entryPage: "/one",
			exitPage: "/three",
		});
	});
});

it("looks up the chosen address once when a new session opens, even if a later request would give a different result", async () => {
	let calls = 0;
	const { identify } = setup({
		country: (address) => {
			calls++;
			return calls === 1 && address === "198.51.100.1" ? "SE" : "NO";
		},
	});
	const input = { agent: "A/1", forwardedFor: "8.8.8.8" };
	expect((await identify(input)).session.country).toBe("SE");
	expect(
		(await identify({ ...input, at: new Date(T0 + MIN) })).session.country,
	).toBe("SE");
	expect(calls).toBe(1);
	expect(
		(await identify({ ...input, at: new Date(T0 + 40 * MIN) })).session.country,
	).toBe("NO");
	expect(calls).toBe(2);
	expect((await setup().identify(input)).session.country).toBeNull();
});
