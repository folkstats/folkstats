import { describe, expect, it } from "vitest";
import {
	isUserId,
	MAX_USER_ID_LENGTH,
	parseActor,
	parseTimelineView,
	timelineHref,
} from "@/lib/timeline-view";

const q = (text: string) => new URLSearchParams(text);
const VISITOR = "3f2a91c04b5d6e7f8091a2b3c4d5e6f7";

const HOSTILE = [
	"<script>alert(1)</script>",
	"javascript:alert(document.cookie)",
	"//evil.example/x",
	"../../v1/sites",
	"a/b?c=d#e&type=visitor",
	"=1+1",
	"invoice‮gpj.exe",
	"u".repeat(MAX_USER_ID_LENGTH),
];

describe("the actor in the address", () => {
	it("is a user id or a visitor id with its type", () => {
		expect(parseActor(q("type=user&actor=user_1"))).toEqual({
			type: "user",
			actor: "user_1",
		});
		expect(parseActor(q(`type=visitor&actor=${VISITOR}`))).toEqual({
			type: "visitor",
			actor: VISITOR,
		});
	});

	it("is null when the type or the actor is missing or does not fit", () => {
		for (const text of [
			"",
			"type=user",
			"actor=user_1",
			"type=USER&actor=user_1",
			"type=robot&actor=x",
			"type=user&actor=",
			`type=user&actor=${"u".repeat(MAX_USER_ID_LENGTH + 1)}`,
			"type=user&actor=a%00b",
			"type=user&actor=a%0Ab",
			"type=visitor&actor=not-a-visitor-id",
			`type=visitor&actor=${VISITOR.toUpperCase()}`,
			`type=visitor&actor=${VISITOR}0`,
		])
			expect(parseActor(q(text)), text).toBeNull();
	});

	it("takes any user id the server stores, hostile text included, as text", () => {
		for (const value of HOSTILE) {
			const params = new URLSearchParams({ type: "user", actor: value });
			expect(parseActor(params), value).toEqual({ type: "user", actor: value });
		}
	});

	it("refuses a control character and an unpaired surrogate", () => {
		expect(isUserId("a\u0007b")).toBe(false);
		expect(isUserId("a\u009fb")).toBe(false);
		expect(isUserId("a\ud800b")).toBe(false);
		expect(isUserId("a\udc00")).toBe(false);
		expect(isUserId("a😀b")).toBe(true);
	});

	it("reads the cursor as text, as the Visitors page does", () => {
		expect(
			parseTimelineView(q("type=user&actor=u&after=abc.DEF_-")).after,
		).toBe("abc.DEF_-");
		expect(parseTimelineView(q("type=user&actor=u")).after).toBeNull();
	});
});

describe("the address of a timeline", () => {
	it("puts the actor in the query and nowhere else, with the range and the filters", () => {
		const href = timelineHref(
			"shop",
			{ type: "user", actor: "user_1" },
			q(
				"from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch&sort=sessions&after=x",
			),
		);
		expect(href).toBe(
			"/s/shop/timeline?type=user&actor=user_1&from=2026-11-10&to=2026-11-23&filter=channel%3Aeq%3Asearch",
		);
	});

	it("carries test money from the page it is opened from, and live money not at all (#210)", () => {
		expect(
			timelineHref(
				"shop",
				{ type: "user", actor: "user_1" },
				q("from=2026-11-10&to=2026-11-23&mode=test&touch=last&after=x"),
			),
		).toBe(
			"/s/shop/timeline?type=user&actor=user_1&from=2026-11-10&to=2026-11-23&mode=test",
		);
		expect(
			timelineHref(
				"shop",
				{ type: "user", actor: "user_1" },
				q("range=30d&mode=live"),
			),
		).toBe("/s/shop/timeline?type=user&actor=user_1&range=30d");
		expect(
			timelineHref(
				"shop",
				{ type: "user", actor: "user_1" },
				q("range=30d&mode=bogus"),
			),
		).toBe("/s/shop/timeline?type=user&actor=user_1&range=30d");
	});

	it("reads the mode of the money from the address, live unless it says test", () => {
		expect(parseTimelineView(q("type=user&actor=u&mode=test")).mode).toBe(
			"test",
		);
		expect(parseTimelineView(q("type=user&actor=u")).mode).toBe("live");
		expect(parseTimelineView(q("type=user&actor=u&mode=x")).mode).toBe("live");
	});

	for (const value of HOSTILE) {
		it(`keeps ${JSON.stringify(value).slice(0, 30)} a value of the query`, () => {
			const href = timelineHref(
				"shop",
				{ type: "user", actor: value },
				q("range=30d"),
			);
			const url = new URL(href, "http://dashboard.test");
			expect(url.origin).toBe("http://dashboard.test");
			expect(url.pathname).toBe("/s/shop/timeline");
			expect(url.hash).toBe("");
			expect([...url.searchParams.keys()]).toEqual(["type", "actor", "range"]);
			expect(url.searchParams.get("type")).toBe("user");
			expect(url.searchParams.get("actor")).toBe(value);
			expect(parseActor(url.searchParams)).toEqual({
				type: "user",
				actor: value,
			});
		});
	}

	it("encodes the slug into the path", () => {
		expect(
			timelineHref("a b", { type: "visitor", actor: VISITOR }, q("")),
		).toBe(`/s/a%20b/timeline?type=visitor&actor=${VISITOR}`);
	});
});
