import { describe, expect, it } from "vitest";
import {
	directionWords,
	isDefaultView,
	parseSitesView,
	type SitesView,
	sitesParams,
	withArchived,
	withSort,
} from "./sites-view";

const parse = (query: string) => parseSitesView(new URLSearchParams(query));
const DEFAULT: SitesView = {
	q: "",
	sort: "visitors",
	direction: "desc",
	archived: false,
};

describe("the view of the Sites page, read from the address", () => {
	it("is the default for an empty address", () => {
		expect(parse("")).toEqual(DEFAULT);
		expect(isDefaultView(parse(""))).toBe(true);
	});

	it("reads each key from its fixed list", () => {
		expect(parse("sort=name")).toEqual({
			...DEFAULT,
			sort: "name",
			direction: "asc",
		});
		expect(parse("sort=name&direction=desc")).toMatchObject({
			sort: "name",
			direction: "desc",
		});
		expect(parse("sort=last_event&direction=asc")).toMatchObject({
			sort: "last_event",
			direction: "asc",
		});
		expect(parse("archived=1").archived).toBe(true);
		expect(parse("q=shop").q).toBe("shop");
	});

	it("drops what is not on a list, and never fails", () => {
		expect(parse("sort=revenue&direction=sideways&archived=yes")).toEqual(
			DEFAULT,
		);
		expect(parse("sort=name&direction=up")).toMatchObject({
			sort: "name",
			direction: "asc",
		});
		expect(parse("archived=0").archived).toBe(false);
		expect(parse("unknown=1&q=a&q=b").q).toBe("a");
	});

	it("keeps the search as plain text, trimmed and cut to the API's limit, and drops control characters", () => {
		expect(parse("q=%20%20shop%20").q).toBe("shop");
		expect(parse(`q=${"a".repeat(300)}`).q).toHaveLength(100);
		expect(parse("q=a%00b%0Ac").q).toBe("abc");
		expect(parse("q=%20%20").q).toBe("");
	});

	it("writes only what differs from the default", () => {
		expect(sitesParams(DEFAULT).toString()).toBe("");
		expect(
			sitesParams({
				q: "a b",
				sort: "name",
				direction: "asc",
				archived: true,
			}).toString(),
		).toBe("q=a+b&sort=name&archived=1");
		expect(
			sitesParams({ ...DEFAULT, sort: "name", direction: "desc" }).toString(),
		).toBe("sort=name&direction=desc");
		expect(sitesParams({ ...DEFAULT, direction: "asc" }).toString()).toBe(
			"direction=asc",
		);
	});

	it("round-trips", () => {
		const view: SitesView = {
			q: "x&y=z",
			sort: "last_event",
			direction: "asc",
			archived: true,
		};
		expect(parseSitesView(sitesParams(view))).toEqual(view);
	});

	it("choosing a sort sets its own direction, and choosing it again reverses it", () => {
		const byName = withSort(DEFAULT, "name");
		expect(byName).toMatchObject({ sort: "name", direction: "asc" });
		expect(withSort(byName, "name")).toMatchObject({
			sort: "name",
			direction: "desc",
		});
		expect(withSort(DEFAULT, "visitors")).toMatchObject({
			sort: "visitors",
			direction: "asc",
		});
		expect(withSort(byName, "last_event")).toMatchObject({
			sort: "last_event",
			direction: "desc",
		});
		// The search and the toggle stay.
		expect(
			withSort({ ...DEFAULT, q: "a", archived: true }, "name"),
		).toMatchObject({ q: "a", archived: true });
	});

	it("shows and hides archived sites without touching the rest", () => {
		expect(withArchived({ ...DEFAULT, q: "a" }, true)).toMatchObject({
			q: "a",
			archived: true,
		});
		expect(withArchived({ ...DEFAULT, archived: true }, false).archived).toBe(
			false,
		);
	});

	it("says each direction in words", () => {
		expect(directionWords("visitors", "desc")).toBe("most first");
		expect(directionWords("visitors", "asc")).toBe("fewest first");
		expect(directionWords("name", "asc")).toBe("A to Z");
		expect(directionWords("name", "desc")).toBe("Z to A");
		expect(directionWords("last_event", "desc")).toBe("newest first");
		expect(directionWords("last_event", "asc")).toBe("oldest first");
	});
});
