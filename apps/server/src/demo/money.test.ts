import { isUserId } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../store/event-store.js";
import type { NewRevenueEvent } from "../store/revenue-store.js";
import { siteBatches } from "./dataset.js";
import { HOSTILE_CLASSES, hostileUserId } from "./hostile.js";
import { type DemoLink, SHARED_FROM_DAY, siteLinks } from "./links.js";
import { isShowcase, MoneyPicker, RENEW_DAYS, revenueRows } from "./money.js";
import {
	DAY_MS,
	type DatasetOptions,
	type DemoSite,
	planSites,
	windowStart,
} from "./plan.js";

/**
 * The money of the demo data (#14, #227), without a database. What a row says
 * is checked here: who it names, the session its checkout ids name and when it
 * moved. The state each row gets is the store's to decide, and
 * `seed.itest.ts` checks it on a real database.
 */
const END = new Date(Date.UTC(2026, 11, 6));
const OPTIONS: DatasetOptions = { seed: "unit", endDate: END, scale: 1 };
const START = windowStart(END).getTime();

interface SiteMoney {
	site: DemoSite;
	rows: NewRevenueEvent[];
	sessions: Map<string, SessionRecord>;
	/** The links that link, a session's first one. */
	links: DemoLink[];
}

function load(options: DatasetOptions): SiteMoney[] {
	return planSites(options).map((site) => {
		const sessions = new Map<string, SessionRecord>();
		for (const batch of siteBatches(site, options)) {
			for (const event of batch) {
				if (event.session && !sessions.has(event.session.id)) {
					sessions.set(event.session.id, event.session);
				}
			}
		}
		const seen = new Set<string>();
		const links = [...siteLinks(site, options)].filter((link) => {
			if (seen.has(link.sessionId)) return false;
			seen.add(link.sessionId);
			return true;
		});
		return { site, rows: revenueRows(site, options), sessions, links };
	});
}

let cached: SiteMoney[] | undefined;
const data = () => {
	cached ??= load(OPTIONS);
	return cached;
};
const all = () => data().flatMap((s) => s.rows);
const showcase = () => data().find((s) => isShowcase(s.site)) as SiteMoney;
const plain = (value: unknown) => JSON.stringify(value);
const firsts = (rows: NewRevenueEvent[]) =>
	rows.filter((row) => row.type === "payment" && row.livemode);

describe("what the money of the busiest site says", () => {
	it("pays as linked users after one of their linked sessions, and never as a hostile string", () => {
		const { rows, links } = showcase();
		const byUser = new Map<string, DemoLink[]>();
		for (const link of links) {
			byUser.set(link.userId, [...(byUser.get(link.userId) ?? []), link]);
		}
		const accounts = firsts(rows).filter(
			(row) => row.userId !== null && byUser.has(row.userId),
		);
		expect(accounts.length).toBe(3);
		expect(new Set(accounts.map((row) => row.userId)).size).toBe(3);
		for (const row of accounts) {
			const before = (byUser.get(row.userId as string) ?? []).filter(
				(link) => link.at.getTime() <= row.occurredAt.getTime(),
			);
			expect(before.length, row.providerObjectId).toBeGreaterThan(0);
			expect(row.explicitIds ?? null).toBeNull();
		}
		const hostile = new Set(HOSTILE_CLASSES.map(hostileUserId));
		for (const row of all()) {
			if (row.userId === null) continue;
			expect(hostile.has(row.userId)).toBe(false);
			expect(isUserId(row.userId), row.userId).toBe(true);
		}
	});

	it("pays at checkout in a session of the site that no one signed in to, before the shared visitor's days", () => {
		const { site, rows, sessions, links } = showcase();
		const linkedSessions = new Set(links.map((link) => link.sessionId));
		const linkedVisitors = new Set(
			links.map((link) => link.visitorId.toString("hex")),
		);
		const checkouts = firsts(rows).filter((row) => row.explicitIds);
		expect(checkouts).toHaveLength(2);
		for (const row of checkouts) {
			const ids = row.explicitIds as { visitorId: string; sessionId: string };
			expect(ids.visitorId).toMatch(/^[0-9a-f]{32}$/);
			expect(ids.sessionId).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
			);
			const session = sessions.get(ids.sessionId) as SessionRecord;
			expect(session).toBeDefined();
			expect(session.visitorId.toString("hex")).toBe(ids.visitorId);
			expect(session.startedAt.getTime()).toBeLessThanOrEqual(
				row.occurredAt.getTime(),
			);
			expect(session.startedAt.getTime()).toBeLessThan(
				START + SHARED_FROM_DAY * DAY_MS,
			);
			expect(linkedSessions.has(session.id)).toBe(false);
			expect(linkedVisitors.has(ids.visitorId)).toBe(false);
			expect(row.userId).toBeNull();
			expect(row.customerRef).not.toBeNull();
		}
		// One of them is in a second currency.
		expect(new Set(checkouts.map((row) => row.currency))).toEqual(
			new Set([site.baseCurrency, site.baseCurrency === "EUR" ? "USD" : "EUR"]),
		);
	});

	it("has an account no session is linked to, a customer with no account, and one that paid before the window", () => {
		const { rows, links } = showcase();
		const users = new Set(links.map((link) => link.userId));
		const live = firsts(rows).filter((row) => row.explicitIds == null);
		const unlinked = live.filter(
			(row) => row.userId !== null && !users.has(row.userId),
		);
		// The backend customer, and the early one before the window.
		expect(unlinked).toHaveLength(2);
		expect(
			unlinked.filter((row) => row.occurredAt.getTime() < START),
		).toHaveLength(1);
		const early = unlinked.find((row) => row.occurredAt.getTime() < START);
		expect(early?.occurredAt.getTime()).toBeGreaterThan(START - 30 * DAY_MS);
		expect(
			rows.filter(
				(row) =>
					row.type === "renewal" && row.customerRef === early?.customerRef,
			).length,
		).toBeGreaterThan(0);
		const anonymous = live.filter((row) => row.userId === null);
		expect(anonymous).toHaveLength(1);
		expect(anonymous[0]?.customerRef).not.toBeNull();
	});

	it("gives back half of an account's payment, and loses then wins a dispute of a checkout's", () => {
		const { site, rows, links } = showcase();
		const users = new Set(links.map((link) => link.userId));
		const of = (type: string) => rows.filter((row) => row.type === type);
		const [refund] = of("refund");
		const paid = rows.find(
			(row) => row.providerObjectId === refund?.paymentObjectId,
		) as NewRevenueEvent;
		expect(users.has(paid.userId as string)).toBe(true);
		expect(refund?.amountMinor).toBe(Math.floor(paid.amountMinor / 2));
		expect(refund?.occurredAt.getTime()).toBeGreaterThan(
			paid.occurredAt.getTime(),
		);
		const [dispute] = of("dispute");
		const [won] = of("dispute_reversed");
		expect(won?.providerObjectId).toBe(dispute?.providerObjectId);
		expect(won?.paymentObjectId).toBe(dispute?.paymentObjectId);
		const disputed = rows.find(
			(row) => row.providerObjectId === dispute?.paymentObjectId,
		) as NewRevenueEvent;
		expect(disputed.explicitIds).toBeTruthy();
		expect(disputed.currency).toBe(site.baseCurrency);
		expect(dispute?.amountMinor).toBe(disputed.amountMinor);
		expect(won?.amountMinor).toBe(disputed.amountMinor);
		expect(dispute?.occurredAt.getTime()).toBeGreaterThan(
			disputed.occurredAt.getTime(),
		);
		expect(won?.occurredAt.getTime()).toBeGreaterThan(
			dispute?.occurredAt.getTime() ?? 0,
		);
	});
});

describe("the choice of the users who pay", () => {
	it("passes over a hostile user id, a user who already pays and a second identify on a linked session", () => {
		const { site } = showcase();
		const picker = new MoneyPicker(site, OPTIONS);
		const at = new Date(START + 5 * DAY_MS);
		const link = (sessionId: string, userId: string, when = at): DemoLink => ({
			sessionId,
			visitorId: Buffer.alloc(16, sessionId.length),
			userId,
			at: when,
		});
		const id = (n: number) =>
			`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
		picker.takeBatch(
			[],
			[
				link(id(1), hostileUserId(HOSTILE_CLASSES[0] as never)),
				link(id(2), "user_first"),
				// A second user on a linked session links nothing, after the
				// second account's day.
				link(id(2), "user_second", new Date(START + 25 * DAY_MS)),
				// After the second account's day, by a user who already pays.
				link(id(3), "user_first", new Date(START + 25 * DAY_MS)),
			],
		);
		const paid = picker
			.rows()
			.filter((row) => row.type === "payment" && row.livemode)
			.map((row) => row.userId);
		const payers = new Set(paid);
		expect(paid.filter((user) => user === "user_first")).toHaveLength(1);
		expect(payers.has("user_second")).toBe(false);
		for (const cls of HOSTILE_CLASSES) {
			expect(payers.has(hostileUserId(cls))).toBe(false);
		}
	});
});

describe("the money of the dataset", () => {
	it("holds one refund, one dispute won and one payment in test mode, all on the busiest site", () => {
		const rows = all();
		for (const type of ["refund", "dispute", "dispute_reversed"]) {
			const found = rows.filter((row) => row.type === type);
			expect(found, type).toHaveLength(1);
			expect(found[0]?.siteId).toBe(showcase().site.id);
			// Each names a live payment of its own site.
			expect(
				rows.filter(
					(row) =>
						row.siteId === found[0]?.siteId &&
						row.livemode &&
						row.type === "payment" &&
						row.providerObjectId === found[0]?.paymentObjectId,
				),
			).toHaveLength(1);
		}
		expect(rows.filter((row) => !row.livemode)).toHaveLength(1);
		expect(rows.filter((row) => row.type === "payment").length).toBeGreaterThan(
			20,
		);
		expect(rows.filter((row) => row.type === "renewal").length).toBeGreaterThan(
			20,
		);
		// Checkouts on more sites than the busiest one.
		expect(
			new Set(rows.filter((row) => row.explicitIds).map((row) => row.siteId))
				.size,
		).toBeGreaterThan(3);
	});

	it("makes rows the route would take, unique on the money object, inside the window but for money before install", () => {
		const keys = new Set<string>();
		for (const { site, rows } of data()) {
			for (const row of rows) {
				expect(row.provider).toBe("demo");
				expect(Number.isInteger(row.amountMinor)).toBe(true);
				expect(row.amountMinor).toBeGreaterThan(0);
				expect(row.occurredAt.getTime()).toBeLessThan(END.getTime());
				expect(row.receivedAt.getTime()).toBe(row.occurredAt.getTime());
				if (row.occurredAt.getTime() < START) {
					// Only an early customer's first payment, after the site was made.
					expect(row.type).toBe("payment");
					expect(row.userId).not.toBeNull();
					expect(row.occurredAt.getTime()).toBeGreaterThan(
						site.createdAt.getTime(),
					);
				}
				const key = [
					row.siteId,
					row.livemode,
					row.providerObjectId,
					row.type,
				].join(" ");
				expect(keys.has(key), key).toBe(false);
				keys.add(key);
			}
		}
	});

	it("gives a renewal the customer, the subscription and the account of its first payment, every 30 days, and no checkout ids", () => {
		for (const { rows } of data()) {
			for (const renewal of rows.filter((row) => row.type === "renewal")) {
				const first = rows.find(
					(row) =>
						row.type === "payment" &&
						row.subscriptionRef === renewal.subscriptionRef,
				) as NewRevenueEvent;
				expect(first.customerRef).toBe(renewal.customerRef);
				expect(first.userId).toBe(renewal.userId);
				expect(first.currency).toBe(renewal.currency);
				const gap = renewal.occurredAt.getTime() - first.occurredAt.getTime();
				expect(gap % (RENEW_DAYS * DAY_MS)).toBe(0);
				expect(gap).toBeGreaterThan(0);
				expect(renewal.explicitIds ?? null).toBeNull();
			}
		}
	});

	it("has none for the site with no events, is the same for one seed, whatever the batch, and uses the site id it is given", () => {
		const empty = data().find((s) => s.site.kind === "empty") as SiteMoney;
		expect(empty.rows).toEqual([]);
		const { site, rows } = showcase();
		expect(plain(revenueRows(site, OPTIONS))).toBe(plain(rows));
		expect(plain(revenueRows(site, OPTIONS, site.id, 200))).toBe(plain(rows));
		const other = "00000000-0000-4000-8000-0000000000aa";
		for (const row of revenueRows(site, OPTIONS, other)) {
			expect(row.siteId).toBe(other);
		}
		const elsewhere = planSites({ ...OPTIONS, seed: "unit-other" }).find(
			isShowcase,
		) as DemoSite;
		expect(
			plain(revenueRows(elsewhere, { ...OPTIONS, seed: "unit-other" })),
		).not.toBe(plain(rows));
	});
});
