import { isUserId } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../store/event-store.js";
import { siteBatches } from "./dataset.js";
import { HOSTILE_CLASSES, hostileUserId } from "./hostile.js";
import {
	type DemoLink,
	LINK_RATE,
	MAX_LINKS,
	SHARED_FROM_DAY,
	siteLinks,
} from "./links.js";
import {
	DAY_MS,
	type DatasetOptions,
	type DemoSite,
	planSites,
	windowStart,
} from "./plan.js";

/**
 * The identified users of the demo data (#78). Some browser sessions of two
 * sites are linked to users, through the same store function an identify
 * takes (#79). One site has hostile user ids, and one visitor id is linked to
 * two users and so marked as shared. The links come from a fork of the seed of
 * their own, so they change no site, session or event.
 */
const END = new Date(Date.UTC(2026, 11, 6));
const OPTIONS: DatasetOptions = { seed: "unit", endDate: END, scale: 1 };

function sessionsOf(site: DemoSite, options: DatasetOptions) {
	const sessions = new Map<string, SessionRecord>();
	for (const batch of siteBatches(site, options)) {
		for (const event of batch) {
			if (event.session) sessions.set(event.session.id, event.session);
		}
	}
	return sessions;
}

const linked = (options: DatasetOptions) =>
	planSites(options).map((site) => ({
		site,
		links: [...siteLinks(site, options)],
	}));

const hex = (link: DemoLink) => link.visitorId.toString("hex");

describe("the links of the demo data", () => {
	const all = linked(OPTIONS);

	it("links sessions on two sites, the busiest one and the next, and on no other", () => {
		const withLinks = all.filter((s) => s.links.length > 0);
		expect(withLinks).toHaveLength(2);
		const bySize = all
			.map((s) => s.site)
			.filter((site) => site.kind === "active")
			.sort((a, b) => b.sessionsPerDay - a.sessionsPerDay);
		expect(withLinks.map((s) => s.site.slug).sort()).toEqual(
			[bySize[0]?.slug, bySize[1]?.slug].sort(),
		);
		for (const { site, links } of withLinks) {
			const sessions = sessionsOf(site, OPTIONS).size;
			// Some sessions and not most, and never more than the cap.
			expect(links.length, site.slug).toBeGreaterThan(sessions * 0.05);
			expect(links.length, site.slug).toBeLessThan(sessions * LINK_RATE * 2);
			expect(links.length, site.slug).toBeLessThanOrEqual(MAX_LINKS);
		}
	});

	it("names stored sessions of its own site with the session's visitor id, inside the session, and one session twice", () => {
		const twice: DemoLink[][] = [];
		for (const { site, links } of all) {
			const sessions = sessionsOf(site, OPTIONS);
			const bySession = new Map<string, DemoLink[]>();
			for (const link of links) {
				const session = sessions.get(link.sessionId);
				expect(session, link.sessionId).toBeDefined();
				bySession.set(link.sessionId, [
					...(bySession.get(link.sessionId) ?? []),
					link,
				]);
				expect(link.visitorId.equals(session?.visitorId as Buffer)).toBe(true);
				expect(link.at.getTime()).toBeGreaterThanOrEqual(
					session?.startedAt.getTime() as number,
				);
				expect(link.at.getTime()).toBeLessThanOrEqual(
					session?.lastActivityAt.getTime() as number,
				);
			}
			for (const list of bySession.values()) {
				if (list.length > 1) twice.push(list);
			}
		}
		// The planted second user comes on a session that has a link, and
		// links nothing. Every other session has one identify.
		expect(twice).toHaveLength(1);
		const [pair] = twice;
		expect(pair).toHaveLength(2);
		expect(pair?.[0]?.userId).not.toBe(pair?.[1]?.userId);
	});

	it("gives every user id the store would take, and users with more than one session", () => {
		for (const { links } of all) {
			for (const link of links) expect(isUserId(link.userId)).toBe(true);
		}
		const busiest = all.find((s) => s.site.identities?.shared)?.links ?? [];
		const perUser = new Map<string, number>();
		for (const link of busiest)
			perUser.set(link.userId, (perUser.get(link.userId) ?? 0) + 1);
		expect([...perUser.values()].some((n) => n > 2)).toBe(true);
		expect(perUser.size).toBeGreaterThan(10);
	});

	it("has a hostile user id of every class on one site", () => {
		const hostile = all.filter((s) => s.site.identities?.hostile);
		expect(hostile).toHaveLength(1);
		const ids = hostile[0]?.links.map((l) => l.userId) ?? [];
		for (const cls of HOSTILE_CLASSES) {
			const value = hostileUserId(cls);
			expect(isUserId(value), cls).toBe(true);
			expect(ids, cls).toContain(value);
		}
		// The site with the shared visitor id has none, so its rows stay plain.
		const shared = all.find((s) => s.site.identities?.shared);
		const values = new Set(HOSTILE_CLASSES.map(hostileUserId));
		expect(shared?.links.filter((l) => values.has(l.userId))).toEqual([]);
	});

	it("links exactly one visitor id to two users, late in the window, and no other to more than one", () => {
		const start = windowStart(END).getTime();
		const twoUsers: { slug: string; visitor: string; at: Date[] }[] = [];
		for (const { site, links } of all) {
			const byVisitor = new Map<string, DemoLink[]>();
			for (const link of links) {
				const list = byVisitor.get(hex(link)) ?? [];
				list.push(link);
				byVisitor.set(hex(link), list);
			}
			for (const [visitor, list] of byVisitor) {
				const users = new Set(list.map((l) => l.userId));
				if (users.size > 1) {
					expect(users.size).toBe(2);
					twoUsers.push({
						slug: site.slug,
						visitor,
						at: list.map((l) => l.at),
					});
				}
			}
		}
		expect(twoUsers).toHaveLength(1);
		const shared = twoUsers[0] as (typeof twoUsers)[number];
		const [first, second] = shared.at as [Date, Date];
		expect(
			all.find((s) => s.site.slug === shared.slug)?.site.identities,
		).toMatchObject({ shared: true });
		const day = Math.floor((first.getTime() - start) / DAY_MS);
		expect(day).toBeGreaterThanOrEqual(SHARED_FROM_DAY);
		// The first user's link comes no later than the second user's identify.
		expect(first.getTime()).toBeLessThanOrEqual(second.getTime());
	});

	it("leaves a later session of the shared visitor id anonymous, so the visitor id has a row", () => {
		const site = all.find((s) => s.site.identities?.shared);
		const links = site?.links ?? [];
		const users = new Map<string, Set<string>>();
		for (const link of links) {
			const set = users.get(hex(link)) ?? new Set<string>();
			set.add(link.userId);
			users.set(hex(link), set);
		}
		const visitor = [...users].find(([, set]) => set.size === 2)?.[0];
		const linkedSessions = new Set(links.map((l) => l.sessionId));
		const ofVisitor = [...sessionsOf(site?.site as DemoSite, OPTIONS).values()]
			.filter((s) => s.visitorId.toString("hex") === visitor)
			.map((s) => linkedSessions.has(s.id));
		expect(ofVisitor).toEqual([true, false]);
	});
});

describe("determinism of the links", () => {
	it("gives the same links for the same seed and other links for another seed", () => {
		const text = (options: DatasetOptions) =>
			JSON.stringify(
				linked(options).map((s) =>
					s.links.map((l) => [l.sessionId, hex(l), l.userId, l.at]),
				),
			);
		expect(text(OPTIONS)).toBe(text(OPTIONS));
		expect(text({ ...OPTIONS, seed: "another" })).not.toBe(text(OPTIONS));
	});

	it("writes the links for the site id it is given", () => {
		const site = planSites(OPTIONS).find((s) => s.identities !== null);
		const other = "00000000-0000-4000-8000-000000000001";
		const sessions = new Set<string>();
		for (const batch of siteBatches(site as DemoSite, OPTIONS, other)) {
			for (const event of batch) {
				if (event.session) {
					expect(event.session.siteId).toBe(other);
					sessions.add(event.session.id);
				}
			}
		}
		const links = [...siteLinks(site as DemoSite, OPTIONS, other)];
		expect(links.length).toBeGreaterThan(0);
		for (const link of links) expect(sessions.has(link.sessionId)).toBe(true);
	});

	it("keeps them at a tiny scale, with the hostile ids and the shared visitor id", () => {
		const small = { ...OPTIONS, scale: 0.1 };
		const sites = linked(small);
		const hostile = sites.find((s) => s.site.identities?.hostile)?.links ?? [];
		for (const cls of HOSTILE_CLASSES)
			expect(
				hostile.map((l) => l.userId),
				cls,
			).toContain(hostileUserId(cls));
		const shared = sites.find((s) => s.site.identities?.shared)?.links ?? [];
		const users = new Map<string, Set<string>>();
		for (const link of shared) {
			const set = users.get(hex(link)) ?? new Set<string>();
			set.add(link.userId);
			users.set(hex(link), set);
		}
		expect([...users.values()].filter((set) => set.size === 2)).toHaveLength(1);
	});
});
