import { describe, expect, it } from "vitest";
import {
	type JourneyAnswer,
	type JourneyItem,
	type JourneyRevenue,
	journeyBody,
	oneDay,
	PROOF_WORDS,
	REVENUE_WORDS,
	signedMinor,
} from "@/lib/timeline";

const VISITOR = "3f2a91c04b5d6e7f8091a2b3c4d5e6f7";

const session = (start: string, end: string): JourneyItem => ({
	kind: "session",
	actor_kind: "person",
	device: "unknown",
	browser: "unknown",
	browser_major: null,
	os: "unknown",
	os_major: null,
	bot_rules_version: null,
	bot_reasons: [],
	automation: [],
	session_id: "0b6f6e0a-1f0e-4d3b-9b1a-2a1d2b9f0c11",
	started_at: start,
	ended_at: end,
	pageviews: 1,
	events: 1,
	continued: false,
	channel: "direct",
	source: null,
	referrer_host: null,
	utm_source: null,
	utm_medium: null,
	utm_campaign: null,
	utm_term: null,
	utm_content: null,
	landing_page: "/",
	link: null,
	steps: [],
});

const answer = (
	items: JourneyItem[],
	fields: Partial<JourneyAnswer> = {},
): JourneyAnswer => ({
	site_id: "8a6e0804-2bd0-4672-b79d-d97027f8ab3c",
	type: "visitor",
	actor: VISITOR,
	shared: false,
	as_of: "2026-12-07T12:00:00.000Z",
	mode: "live",
	traits: [],
	items,
	limit: 50,
	next_cursor: null,
	freshness: {} as JourneyAnswer["freshness"],
	...fields,
});

describe("the request", () => {
	it("asks for one page of 50, with the cursor as it came", () => {
		expect(journeyBody({ type: "user", actor: "u/1" }, null)).toEqual({
			type: "user",
			actor: "u/1",
			limit: 50,
			mode: "live",
		});
		expect(journeyBody({ type: "visitor", actor: VISITOR }, "c.d")).toEqual({
			type: "visitor",
			actor: VISITOR,
			limit: 50,
			mode: "live",
			cursor: "c.d",
		});
	});
});

describe("the one-day note", () => {
	const day = [
		session("2026-11-20T08:00:00.000Z", "2026-11-20T08:20:00.000Z"),
		session("2026-11-20T20:00:00.000Z", "2026-11-20T21:00:00.000Z"),
	];

	it("names the day when the whole journey of a visitor is on one day in the site's zone", () => {
		expect(oneDay(answer(day), null, "UTC")).toBe("2026-11-20");
	});

	it("cuts the day in the site's zone", () => {
		// 20:00 UTC is the next day in Tokyo, so two days there.
		expect(oneDay(answer(day), null, "Asia/Tokyo")).toBeNull();
		expect(oneDay(answer(day.slice(0, 1)), null, "Asia/Tokyo")).toBe(
			"2026-11-20",
		);
	});

	it("is the local day for sessions on two UTC days, so it rests on no salt", () => {
		const auckland = [
			session("2026-11-19T22:00:00.000Z", "2026-11-19T22:10:00.000Z"),
			session("2026-11-20T09:00:00.000Z", "2026-11-20T09:30:00.000Z"),
		];
		expect(oneDay(answer(auckland), null, "Pacific/Auckland")).toBe(
			"2026-11-20",
		);
		expect(oneDay(answer(auckland), null, "UTC")).toBeNull();
	});

	it("is not said when the journey is not all on the page", () => {
		expect(oneDay(answer(day, { next_cursor: "x" }), null, "UTC")).toBeNull();
		expect(oneDay(answer(day), "after.cursor", "UTC")).toBeNull();
	});

	it("is not said for a user, an empty journey or a session that runs past midnight", () => {
		expect(
			oneDay(answer(day, { type: "user", actor: "u" }), null, "UTC"),
		).toBeNull();
		expect(oneDay(answer([]), null, "UTC")).toBeNull();
		expect(
			oneDay(
				answer([
					session("2026-11-20T23:50:00.000Z", "2026-11-21T00:10:00.000Z"),
				]),
				null,
				"UTC",
			),
		).toBeNull();
	});
});

describe("the proof of a link", () => {
	it("is put in words for each of the API's two proofs", () => {
		expect(PROOF_WORDS).toEqual({
			backend: "Proven by the site's backend.",
			browser_proof:
				"Proven in the browser with a token the site's backend signed.",
		});
	});
});

describe("money in a journey (#210)", () => {
	const money = (type: JourneyRevenue["type"]): JourneyRevenue => ({
		kind: "revenue",
		revenue_id: "00000000-0000-4000-8000-0000000000a1",
		type,
		at: "2026-11-20T08:00:00.000Z",
		amount_minor: 1234,
		currency: "USD",
		minor_unit_digits: 2,
		attribution_state: "attributed",
	});

	it("reads a refund and a dispute as money taken back, and a reversal as money given back", () => {
		expect(signedMinor(money("payment"))).toBe(1234);
		expect(signedMinor(money("renewal"))).toBe(1234);
		expect(signedMinor(money("refund"))).toBe(-1234);
		expect(signedMinor(money("dispute"))).toBe(-1234);
		expect(signedMinor(money("refund_reversed"))).toBe(1234);
		expect(signedMinor(money("dispute_reversed"))).toBe(1234);
	});

	it("puts each of the API's six types in words", () => {
		expect(REVENUE_WORDS).toEqual({
			payment: "Payment",
			renewal: "Renewal",
			refund: "Refund",
			refund_reversed: "Refund reversed",
			dispute: "Dispute",
			dispute_reversed: "Dispute reversed",
		});
	});
});
