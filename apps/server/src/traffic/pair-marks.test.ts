import { describe, expect, it } from "vitest";
import { fakeStore } from "../test-helpers.js";
import {
	createVisitorResolver,
	internalLimitsOf,
	MAX_INTERNAL_MARKS,
	MAX_INTERNAL_VISITORS,
	PAGE_MATCH_WINDOW_MS,
	type PairInput,
} from "../visitors.js";

/**
 * The marks of the site's own traffic that the resolver keeps to pair a page
 * the script sends and the server reports (#114, recheck). Each holds a keyed
 * hash of a visitor's address and user agent, so none outlives the window of
 * the pairing: every call sweeps the marks older than the window, whatever
 * visitor it is about. The clock is the time each call says.
 */

const SITE = "00000000-0000-4000-8000-0000000000f1";
const T0 = new Date("2026-12-11T10:00:00.000Z");

const ask = (
	address: string,
	path: string,
	at: Date,
	more: Partial<PairInput> = {},
): PairInput => ({
	siteId: SITE,
	socketAddress: address,
	headers: new Headers({ "user-agent": "Mozilla/5.0 Test" }),
	origin: "browser",
	type: "pageview",
	url: `http://a.test${path}`,
	at,
	internal: true,
	...more,
});

describe("the marks of the site's own traffic (#114, recheck)", () => {
	it("are gone after the window with no further traffic from their visitor", async () => {
		const resolver = createVisitorResolver({ store: fakeStore() });
		// The site has reported a page, so its pages are paired.
		await resolver.pairInternal(
			ask("192.0.2.1", "/primer", T0, { origin: "request", internal: false }),
		);
		await resolver.pairInternal(ask("203.0.113.5", "/a", T0));
		await resolver.pairInternal(ask("203.0.113.5", "/b", T0));
		expect(resolver.internalMarks()).toBe(2);
		// Another visitor, a moment past the window. The first one's marks go.
		const later = new Date(T0.getTime() + PAGE_MATCH_WINDOW_MS + 1);
		await resolver.pairInternal(ask("203.0.113.99", "/c", later));
		expect(resolver.internalMarks()).toBe(1);
		// And a call that keeps nothing sweeps too.
		const much = new Date(later.getTime() + PAGE_MATCH_WINDOW_MS + 1);
		await resolver.pairInternal(
			ask("192.0.2.1", "/other", much, { internal: false }),
		);
		expect(resolver.internalMarks()).toBe(0);
	});

	it("keeps a visitor's newer mark when an older one of the same visitor expires", async () => {
		const resolver = createVisitorResolver({ store: fakeStore() });
		await resolver.pairInternal(
			ask("192.0.2.1", "/primer", T0, { origin: "request", internal: false }),
		);
		await resolver.pairInternal(ask("203.0.113.5", "/a", T0));
		const half = new Date(T0.getTime() + PAGE_MATCH_WINDOW_MS / 2);
		await resolver.pairInternal(ask("203.0.113.5", "/b", half));
		const past = new Date(T0.getTime() + PAGE_MATCH_WINDOW_MS + 1);
		await resolver.pairInternal(ask("203.0.113.77", "/x", past));
		// `/a` is gone, `/b` of the same visitor is inside its window still.
		expect(resolver.internalMarks()).toBe(2);
		// So the server's report of `/b` pairs with it.
		expect(
			await resolver.pairInternal(
				ask("203.0.113.5", "/b", past, { origin: "request", internal: true }),
			),
		).toBe("second");
	});
});

describe("the bound on the marks of the site's own traffic (#114, #293)", () => {
	// A small cap, crossed by a few hundred page views, so the test proves the
	// bound with little work whatever the machine's load (#293). The default
	// is pinned to the constant below.
	const CAP = 40;
	const BURST = 400;

	it("holds at most its cap of marks under a burst inside one window, the oldest dropped with their marks", async () => {
		const resolver = createVisitorResolver({
			store: fakeStore(),
			maxInternalMarks: CAP,
		});
		await resolver.pairInternal(
			ask("192.0.2.1", "/primer", T0, { origin: "request", internal: false }),
		);
		// Many visitors, each with a few pages, all inside one window, as a
		// stranger with the public marker could send from many addresses.
		for (let i = 0; i < BURST; i++) {
			const address = `10.0.${(i >> 8) & 255}.${i & 255}`;
			await resolver.pairInternal(
				ask(address, `/p${i % 3}`, new Date(T0.getTime() + i)),
			);
		}
		expect(resolver.internalMarks()).toBeLessThanOrEqual(CAP);
		expect(resolver.queuedMarks()).toBeLessThanOrEqual(CAP);
		// The newest are kept, so a recent page still pairs.
		const last = BURST - 1;
		expect(
			await resolver.pairInternal(
				ask(
					`10.0.${(last >> 8) & 255}.${last & 255}`,
					`/p${last % 3}`,
					new Date(T0.getTime() + BURST),
					{
						origin: "request",
					},
				),
			),
		).toBe("second");
	});

	it("takes MAX_INTERNAL_MARKS and MAX_INTERNAL_VISITORS when no cap is given", () => {
		expect(internalLimitsOf({})).toEqual({
			marks: MAX_INTERNAL_MARKS,
			visitors: MAX_INTERNAL_VISITORS,
		});
		expect(internalLimitsOf({ maxInternalMarks: CAP })).toEqual({
			marks: CAP,
			visitors: MAX_INTERNAL_VISITORS,
		});
	});
});
