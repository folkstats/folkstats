import { describe, expect, it } from "vitest";
import {
	computeFreshness,
	DEFAULT_STALE_AFTER_MINUTES,
	MAX_STALE_AFTER_MINUTES,
	MIN_STALE_AFTER_MINUTES,
} from "./freshness.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

const of = (
	lastEventAt: Date | null,
	over: { staleAfterMinutes?: number; lastTestEventAt?: Date | null } = {},
) =>
	computeFreshness({
		now: NOW,
		staleAfterMinutes: over.staleAfterMinutes ?? 60,
		kinds: { browser: lastEventAt, server: null, request: null },
		lastTestEventAt: over.lastTestEventAt ?? null,
	});

describe("the three states of a site", () => {
	it("is fresh when the latest event is younger than the threshold", () => {
		const freshness = of(minutesAgo(2));
		expect(freshness.state).toBe("fresh");
		expect(freshness.kinds.browser).toEqual({
			state: "fresh",
			lastEventAt: minutesAgo(2),
		});
		expect(freshness.lastEventAt).toEqual(minutesAgo(2));
	});

	it("is stale when the latest event is older than the threshold", () => {
		const freshness = of(minutesAgo(61));
		expect(freshness.state).toBe("stale");
		expect(freshness.kinds.browser.state).toBe("stale");
		expect(freshness.lastEventAt).toEqual(minutesAgo(61));
	});

	it("is never, and not stale, when no event has ever come in", () => {
		const freshness = of(null);
		expect(freshness.state).toBe("never");
		expect(freshness.kinds.browser).toEqual({
			state: "never",
			lastEventAt: null,
		});
		expect(freshness.lastEventAt).toBeNull();
	});

	it("is fresh at exactly the threshold and stale one millisecond past it", () => {
		expect(of(minutesAgo(60)).state).toBe("fresh");
		expect(of(new Date(minutesAgo(60).getTime() - 1)).state).toBe("stale");
	});

	it("reads an event time ahead of the clock as fresh and never as an error", () => {
		const freshness = of(new Date(NOW.getTime() + 5 * 60_000));
		expect(freshness.state).toBe("fresh");
	});

	it("takes its threshold from the site and its time from the clock it is given", () => {
		const eighty = minutesAgo(80);
		expect(of(eighty, { staleAfterMinutes: 60 }).state).toBe("stale");
		expect(of(eighty, { staleAfterMinutes: 120 }).state).toBe("fresh");
		const later = computeFreshness({
			now: new Date(NOW.getTime() + 3 * 60 * 60_000),
			staleAfterMinutes: 120,
			kinds: { browser: eighty, server: null, request: null },
			lastTestEventAt: null,
		});
		expect(later.state).toBe("stale");
		expect(later.asOf).toEqual(new Date(NOW.getTime() + 3 * 60 * 60_000));
	});

	it("holds the time of the last test event apart and never lets it make a site fresh", () => {
		const onlyTest = of(null, { lastTestEventAt: minutesAgo(1) });
		expect(onlyTest.state).toBe("never");
		expect(onlyTest.lastEventAt).toBeNull();
		expect(onlyTest.lastTestEventAt).toEqual(minutesAgo(1));
		const staleWithTest = of(minutesAgo(500), {
			lastTestEventAt: minutesAgo(1),
		});
		expect(staleWithTest.state).toBe("stale");
		expect(staleWithTest.lastEventAt).toEqual(minutesAgo(500));
	});

	it("takes the state of the whole site from its kinds, and keeps each kind's own", () => {
		// Two kinds since #73, the browser and a site's own server, and a third
		// since #89, the page requests a site's server reports.
		expect(Object.keys(of(minutesAgo(1)).kinds)).toEqual([
			"browser",
			"server",
			"request",
		]);
		const both = (browser: Date | null, server: Date | null) =>
			computeFreshness({
				now: NOW,
				staleAfterMinutes: 60,
				kinds: { browser, server, request: null },
				lastTestEventAt: null,
			});
		// A server that reports keeps the site fresh while the tracker is quiet,
		// and the browser kind still says it went quiet.
		const quietTracker = both(minutesAgo(500), minutesAgo(1));
		expect(quietTracker.state).toBe("fresh");
		expect(quietTracker.kinds.browser.state).toBe("stale");
		expect(quietTracker.kinds.server.state).toBe("fresh");
		expect(quietTracker.lastEventAt).toEqual(minutesAgo(1));
		// A site with server events only is not never.
		const onlyServer = both(null, minutesAgo(90));
		expect(onlyServer.state).toBe("stale");
		expect(onlyServer.kinds.browser.state).toBe("never");
		expect(both(null, null).state).toBe("never");
	});

	it("keeps the page requests a site's server reports apart from the script (#89)", () => {
		const reported = computeFreshness({
			now: NOW,
			staleAfterMinutes: 60,
			kinds: { browser: minutesAgo(500), server: null, request: minutesAgo(1) },
			lastTestEventAt: null,
		});
		// The server keeps the site fresh, and the script is still seen to have
		// gone quiet.
		expect(reported.state).toBe("fresh");
		expect(reported.kinds.request.state).toBe("fresh");
		expect(reported.kinds.browser.state).toBe("stale");
		expect(reported.lastEventAt).toEqual(minutesAgo(1));
	});
});

describe("the threshold", () => {
	it("has a default that does not flag a site with one visit a day", () => {
		expect(DEFAULT_STALE_AFTER_MINUTES).toBeGreaterThan(24 * 60);
	});
	it("has bounds that are decided numbers", () => {
		expect({
			DEFAULT_STALE_AFTER_MINUTES,
			MIN_STALE_AFTER_MINUTES,
			MAX_STALE_AFTER_MINUTES,
		}).toEqual({
			DEFAULT_STALE_AFTER_MINUTES: 2880,
			MIN_STALE_AFTER_MINUTES: 5,
			MAX_STALE_AFTER_MINUTES: 43200,
		});
	});
});

describe("the same site at two readings of the clock", () => {
	it("is fresh now and stale later, with nothing else changed, and the two answers differ", () => {
		const lastEvent = new Date("2026-12-07T11:58:00Z");
		const at = (now: string) =>
			computeFreshness({
				now: new Date(now),
				staleAfterMinutes: 120,
				kinds: { browser: lastEvent, server: null, request: null },
				lastTestEventAt: null,
			});
		const healthy = at("2026-12-07T12:00:00Z");
		const stale = at("2026-12-07T15:00:00Z");
		console.log(
			`healthy: ${healthy.state} (${healthy.kinds.browser.state})\nstale:   ${stale.state} (${stale.kinds.browser.state})`,
		);
		expect(healthy.state).toBe("fresh");
		expect(stale.state).toBe("stale");
		expect(healthy).not.toEqual(stale);
		expect(healthy.lastEventAt).toEqual(stale.lastEventAt);
	});
});

describe("live Stripe deliveries (#212)", () => {
	const withStripe = (stripe: Date | null, browser: Date | null = null) =>
		computeFreshness({
			now: NOW,
			staleAfterMinutes: 60,
			lastTestEventAt: null,
			kinds: { browser, server: null, request: null, stripe },
		});
	it("distinguishes no live endpoint from one still waiting", () => {
		expect(of(null).kinds).not.toHaveProperty("stripe");
		const waiting = withStripe(null);
		expect(waiting.kinds.stripe).toEqual({ state: "never", lastEventAt: null });
		expect(waiting.state).toBe("never");
	});
	it("uses the same threshold for the delivery and the whole site", () => {
		const fresh = withStripe(minutesAgo(60));
		expect(fresh.kinds.stripe?.state).toBe("fresh");
		expect(fresh.state).toBe("fresh");
		expect(fresh.lastEventAt).toEqual(minutesAgo(60));
		const stale = withStripe(minutesAgo(61));
		expect(stale.kinds.stripe?.state).toBe("stale");
		expect(stale.state).toBe("stale");
		const busy = withStripe(minutesAgo(61), minutesAgo(1));
		expect(busy.state).toBe("fresh");
		expect(busy.lastEventAt).toEqual(minutesAgo(1));
		expect(busy.kinds.stripe?.state).toBe("stale");
	});
});
