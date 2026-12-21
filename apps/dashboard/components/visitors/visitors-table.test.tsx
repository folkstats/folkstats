// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ActorRow } from "@/lib/api/server";
import { VisitorsTable } from "./visitors-table";

const VISITOR = "3f2a91c04b5d6e7f8091a2b3c4d5e6f7";
const NO_PARAMS = new URLSearchParams();

const row = (fields: Partial<ActorRow> = {}): ActorRow => ({
	actor: "user_1a2b3c4d",
	type: "user",
	kind: "person",
	first_seen: "2026-11-10T08:15:00.000Z",
	last_seen: "2026-11-23T17:45:00.000Z",
	sessions: 3,
	first_source: { channel: "search", source: "Google" },
	shared: false,
	...fields,
});

const HOSTILE = [
	"<script>alert(1)</script>",
	'<img src=x onerror="alert(1)">',
	"javascript:alert(document.cookie)",
	"=1+1",
	"invoice‮gpj.exe",
	"u".repeat(256),
];

/** Elements a value could have made, besides the ones the table owns. */
const strangers = (root: HTMLElement) =>
	root.querySelectorAll("script,img,iframe,object,embed,style,form");

/** The cells of one column, by its header's text. */
function column(name: string) {
	const table = screen.getByRole("table", { name: "Visitors" });
	const headers = within(table).getAllByRole("columnheader");
	const at = headers.findIndex((h) => h.firstChild?.textContent === name);
	expect(at, name).toBeGreaterThanOrEqual(0);
	return within(table)
		.getAllByRole("row")
		.slice(1)
		.map((tr) => tr.querySelectorAll("td")[at] as HTMLElement);
}

describe("VisitorsTable", () => {
	it("has the six columns in order, named as a table of visitors", () => {
		render(
			<VisitorsTable
				rows={[row()]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		const headers = screen
			.getAllByRole("columnheader")
			.map((h) => h.textContent);
		expect(headers).toEqual([
			"Who",
			"Kind",
			"First source",
			"First seen",
			"Last seen",
			"Sessions",
		]);
	});

	it("shows a user by the user id and a visitor by the word and a short id", () => {
		render(
			<VisitorsTable
				rows={[row(), row({ actor: VISITOR, type: "visitor" })]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		const who = column("Who").map((cell) => cell.textContent);
		expect(who).toEqual(["user_1a2b3c4d", "Visitor 3f2a91c0"]);
	});

	it("shows the times in the site's zone, the sessions as a number, and the effective kind", () => {
		render(
			<VisitorsTable
				rows={[row({ sessions: 1234 })]}
				timeZone="Europe/Berlin"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		expect(column("First seen")[0]?.textContent).toBe("2026-11-10 09:15");
		expect(column("Last seen")[0]?.textContent).toBe("2026-11-23 18:45");
		expect(column("Sessions")[0]?.textContent).toBe("1,234");
		expect(column("Kind")[0]?.textContent).toBe("person");
	});

	it("labels the channel in words and shows the source as text, or says there was no session", () => {
		render(
			<VisitorsTable
				rows={[
					row(),
					row({ first_source: { channel: "ai_assistant", source: null } }),
					row({ first_source: null, sessions: 0 }),
				]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		const cells = column("First source").map((cell) => cell.textContent);
		expect(cells).toEqual(["Search Google", "AI assistant", "No session"]);
	});

	it("marks a shared visitor id in words, and explains the word once", () => {
		const { container } = render(
			<VisitorsTable
				rows={[
					row({ actor: VISITOR, type: "visitor", shared: true }),
					row({
						actor: "0123456789abcdef0123456789abcdef",
						type: "visitor",
					}),
				]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		const who = column("Who");
		expect(who[0]?.textContent).toBe("Visitor 3f2a91c0Shared");
		expect(who[1]?.textContent).toBe("Visitor 01234567");
		expect(
			screen.getByRole("button", { name: "About shared visitors" }),
		).toBeTruthy();
		expect(container.textContent).toContain(
			"Shared means two users signed in under one visitor id",
		);
	});

	it("does not explain the word when no row is shared", () => {
		const { container } = render(
			<VisitorsTable
				rows={[row()]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		expect(container.textContent).not.toContain("Shared");
	});

	it("drops columns on a narrow width in the stated order, and keeps who, last seen and sessions", () => {
		render(
			<VisitorsTable
				rows={[row()]}
				timeZone="UTC"
				slug="shop"
				params={NO_PARAMS}
			/>,
		);
		const hidden = (name: string) =>
			screen
				.getAllByRole("columnheader")
				.find((h) => h.textContent === name)
				?.className.split(" ")
				.filter((c) => c === "hidden" || c.endsWith(":table-cell"));
		// First seen goes first (below 1024 pixels), then kind (below 768),
		// then the first source (below 640).
		expect(hidden("First seen")).toEqual(["hidden", "lg:table-cell"]);
		expect(hidden("Kind")).toEqual(["hidden", "md:table-cell"]);
		expect(hidden("First source")).toEqual(["hidden", "sm:table-cell"]);
		for (const kept of ["Who", "Last seen", "Sessions"])
			expect(hidden(kept), kept).toEqual([]);
		// Each cell drops with its header.
		expect(column("First seen")[0]?.className).toContain("lg:table-cell");
		expect(column("Kind")[0]?.className).toContain("md:table-cell");
		expect(column("First source")[0]?.className).toContain("sm:table-cell");
	});

	it("makes each row one link to that actor's timeline, with the range and the actor only in the query (#80)", () => {
		const { container } = render(
			<VisitorsTable
				rows={[row(), row({ actor: VISITOR, type: "visitor" })]}
				timeZone="UTC"
				slug="shop"
				params={
					new URLSearchParams(
						"from=2026-11-10&to=2026-11-23&sort=sessions&after=c",
					)
				}
			/>,
		);
		const links = [...container.querySelectorAll("a")];
		expect(links.map((a) => a.getAttribute("href"))).toEqual([
			"/s/shop/timeline?type=user&actor=user_1a2b3c4d&from=2026-11-10&to=2026-11-23",
			`/s/shop/timeline?type=visitor&actor=${VISITOR}&from=2026-11-10&to=2026-11-23`,
		]);
		// Each link holds no text of its own and is named by its row's Who
		// cell, so it reads as the actor.
		expect(links.map((a) => a.textContent)).toEqual(["", ""]);
		expect(screen.getByRole("link", { name: "user_1a2b3c4d" })).toBeTruthy();
		expect(screen.getByRole("link", { name: "Visitor 3f2a91c0" })).toBeTruthy();
		expect(container.querySelectorAll("[onclick]")).toHaveLength(0);
	});

	for (const value of HOSTILE) {
		it(`shows the user id ${JSON.stringify(value).slice(0, 30)} and the source as text`, () => {
			const { container } = render(
				<VisitorsTable
					rows={[
						row({
							actor: value,
							first_source: { channel: "referral", source: value },
						}),
					]}
					timeZone="UTC"
					slug="shop"
					params={NO_PARAMS}
				/>,
			);
			expect(column("Who")[0]?.textContent).toBe(value);
			expect(column("First source")[0]?.textContent).toBe(`Referral ${value}`);
			expect(strangers(container)).toHaveLength(0);
			// The one link is the row's, and the value is only the actor of
			// its query, encoded.
			const links = [...container.querySelectorAll("a")];
			expect(links).toHaveLength(1);
			const href = new URL(
				links[0]?.getAttribute("href") ?? "",
				"http://dashboard.test",
			);
			expect(href.origin).toBe("http://dashboard.test");
			expect(href.pathname).toBe("/s/shop/timeline");
			expect(href.searchParams.get("actor")).toBe(value);
			for (const el of container.querySelectorAll("*")) {
				for (const name of el.getAttributeNames()) {
					expect(name.startsWith("on"), name).toBe(false);
					if (el.tagName === "A" && name === "href") continue;
					expect(el.getAttribute(name) ?? "").not.toContain(value);
				}
			}
		});
	}
});
