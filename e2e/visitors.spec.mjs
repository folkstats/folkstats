// The Visitors page (#78). The table of the actors list (#68) on the seeded
// stack. Every row the page shows is held against the API's own answer to the
// same question, which the flow asks itself, and the identified users, the
// shared visitor id and the hostile user ids are held against the demo
// generator's own links for the seed and end date of the stack (see
// demo-counts.mjs). The flow applies a source filter through a chip, sorts,
// pages, and reloads to see that the address holds the view.
import { demoLinkedSites, demoLinks } from "./demo-counts.mjs";
import { expect, test } from "./fixtures.mjs";
import { advanced, showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

// A stretch of days inside the seeded window, as the Overview flow reads, so
// no row depends on today's date.
const FROM = "2026-11-10";
const TO = "2026-11-23";
// The whole demo window of the e2e seed.
const WINDOW = { from: "2026-09-02", to: "2026-11-30" };
const EMPTY = { from: "2026-01-05", to: "2026-01-18" };

const post = async (origin, id, kind, body) => {
	const res = await fetch(`${origin}/v1/sites/${id}/query/${kind}`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(200);
	return res.json();
};

async function demoSites(origin) {
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	return list.sites.filter((s) => s.demo);
}

/** The demo site with the most visitors in the range, the silent one and the one that never had an event. */
async function pickSites(origin) {
	const sites = await demoSites(origin);
	let busiest = null;
	let never = null;
	let silent = null;
	for (const site of sites) {
		const body = await post(origin, site.id, "totals", {
			range: { from: FROM, to: TO },
			metrics: ["visitors"],
		});
		if (body.freshness.state === "never") never = site;
		else if (
			body.freshness.last_event_at < "2026-11-20" &&
			(silent === null || body.freshness.last_event_at < silent.last)
		) {
			silent = { ...site, last: body.freshness.last_event_at };
		}
		if (busiest === null || (body.metrics.visitors ?? 0) > busiest.visitors) {
			busiest = { ...site, visitors: body.metrics.visitors ?? 0 };
		}
	}
	return { sites, busiest, never, silent };
}

/** The busiest site gets the longest stale limit, as the Overview flow does, so its screenshots show a healthy site. */
async function allowOldData(origin, site) {
	const res = await fetch(`${origin}/v1/sites/${site.id}`, {
		method: "PATCH",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ settings: { stale_after_minutes: 43_200 } }),
	});
	expect(res.status).toBe(200);
}

const visitorsUrl = (stack, site, query) =>
	`${stack.origin}/s/${site.slug}/visitors?${query}`;

/** The text the page shows in the Who cell of a row. */
const who = (row) =>
	row.type === "user" ? row.actor : `Visitor ${row.actor.slice(0, 8)}`;

/** The Who cell of every row of the table, as text. */
async function shownWho(page) {
	return (await page.locator('[data-slot="actor-who"]').allTextContents()).map(
		(text) => text.replace(/\s*Shared$/, "").trim(),
	);
}

async function checkSearchFilter(page) {
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await expect(page.getByRole("list", { name: "Filters" })).toBeHidden();
	await advanced(page).press("Enter");
	await expect(
		page.getByRole("group", { name: "Traffic kinds" }),
	).toBeVisible();
	await expect(page.getByRole("list", { name: "Filters" })).toContainText(
		"search",
	);
	await advanced(page).click();
}

/** The local day of an instant in a time zone, `YYYY-MM-DD`. */
const localDay = (iso, timeZone) =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(iso));

test("the visitors page lists what the API lists, follows a source filter from a chip, sorts, pages and keeps its view in the address", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	await allowOldData(stack.origin, busiest);
	const range = { from: FROM, to: TO };
	const first = await post(stack.origin, busiest.id, "actors", { range });
	expect(first.rows.length).toBe(25);
	expect(first.next_cursor).not.toBeNull();
	// The range holds identified users beside anonymous visitors.
	const users = await post(stack.origin, busiest.id, "actors", {
		range,
		identified: true,
		limit: 100,
	});
	// The users with a session, which the generator linked itself. The
	// others are the actors that only send server events.
	const signedIn = users.rows.filter((row) => row.sessions > 0);
	expect(signedIn.length).toBeGreaterThan(3);
	const planted = demoLinks({ slug: busiest.slug });
	for (const row of signedIn)
		expect(planted.users, row.actor).toContain(row.actor);

	await page.goto(visitorsUrl(stack, busiest, `from=${FROM}&to=${TO}`));
	const title = page.getByRole("heading", { level: 1 });
	await expect(title).toContainText(busiest.hostnames[0]);
	await expect(title.locator(".sr-only")).toContainText(busiest.name);
	await expect(page.getByRole("button", { name: "Date range" })).toContainText(
		`${FROM} to ${TO}`,
	);
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("advanced-count")).toBeHidden();
	await expect(page.getByRole("group", { name: "Traffic kinds" })).toBeHidden();
	await expect(page.locator('[data-freshness="fresh"]')).toHaveCount(0);
	const nav = page.getByRole("navigation", { name: "Pages" });
	await expect(nav.getByRole("link", { name: "Visitors" })).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(page.getByRole("table", { name: "Visitors" })).toBeVisible();
	expect(await shownWho(page)).toEqual(first.rows.map(who));
	await expect(
		page.getByRole("columnheader", { name: "Last seen" }),
	).toHaveAttribute("aria-sort", "descending");
	await expect(page.getByRole("link", { name: "Last seen" })).toHaveAttribute(
		"aria-current",
		"true",
	);
	// Each row is one link to that actor's timeline (#80). The actor is a value
	// of the query and never part of the path, and the range goes with it.
	const rowLinks = page.locator('[data-slot="actor-row"] a[href]');
	await expect(rowLinks).toHaveCount(first.rows.length);
	for (const [i, row] of first.rows.entries()) {
		const href = new URL(
			await rowLinks.nth(i).getAttribute("href"),
			stack.origin,
		);
		expect(href.pathname).toBe(`/s/${busiest.slug}/timeline`);
		expect(href.searchParams.get("type")).toBe(row.type);
		expect(href.searchParams.get("actor")).toBe(row.actor);
		expect(href.searchParams.get("from")).toBe(FROM);
	}
	await screenshots(page, "visitors");

	// At phone widths the table drops first seen, kind and the first source, in
	// that order as the width falls, and fits with no sideways scroll.
	for (const [width, shown] of [
		[
			1280,
			["Who", "Kind", "First source", "First seen", "Last seen", "Sessions"],
		],
		[1000, ["Who", "Kind", "First source", "Last seen", "Sessions"]],
		[700, ["Who", "First source", "Last seen", "Sessions"]],
		[390, ["Who", "Last seen", "Sessions"]],
		[320, ["Who", "Last seen", "Sessions"]],
	]) {
		await page.setViewportSize({ width, height: 844 });
		const headers = page.getByRole("columnheader");
		const visible = [];
		for (const header of await headers.all())
			if (await header.isVisible())
				visible.push(
					await header.evaluate((cell) => cell.firstChild.textContent.trim()),
				);
		expect(visible, String(width)).toEqual(shown);
		const box = page.locator('[data-slot="table-container"]');
		expect(
			await box.evaluate((el) => el.scrollWidth <= el.clientWidth),
			`no sideways scroll at ${width}`,
		).toBe(true);
	}
	await page.setViewportSize({ width: 1280, height: 800 });

	// A source filter, from the Overview's own row, which makes a chip. The
	// site's navigation carries the range and the filter to the Visitors page.
	await page.goto(`${stack.origin}/s/${busiest.slug}?from=${FROM}&to=${TO}`);
	await page
		.locator("#report-details")
		.getByRole("link", { name: /^Search\b/ })
		.click();
	await expect(page).toHaveURL(/filter=channel%3Aeq%3Asearch/);
	await page
		.getByRole("navigation", { name: "Pages" })
		.getByRole("link", { name: "Visitors" })
		.click();
	await expect(page).toHaveURL(/\/visitors\?/);
	// The navigation follows the soft navigation, so Visitors is the current
	// page and Overview is not (#80).
	const pages = page.getByRole("navigation", { name: "Pages" });
	await expect(pages.getByRole("link", { name: "Visitors" })).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(
		pages.getByRole("link", { name: "Overview" }),
	).not.toHaveAttribute("aria-current");
	await expect(page).toHaveURL(/filter=channel%3Aeq%3Asearch/);
	await expect(page).toHaveURL(new RegExp(`from=${FROM}`));
	await checkSearchFilter(page);
	const filters = [{ dimension: "channel", operator: "eq", value: "search" }];
	const filtered = await post(stack.origin, busiest.id, "actors", {
		range,
		filters,
	});
	expect(filtered.rows.map(who)).not.toEqual(first.rows.map(who));
	expect(await shownWho(page)).toEqual(filtered.rows.map(who));

	// Sort by sessions. A link, and the address holds it.
	await page.getByRole("link", { name: "Sessions", exact: true }).click();
	await expect(page).toHaveURL(/sort=sessions/);
	const bySessions = await post(stack.origin, busiest.id, "actors", {
		range,
		filters,
		sort: "sessions",
	});
	await expect(
		page.getByRole("link", { name: "Sessions", exact: true }),
	).toHaveAttribute("aria-current", "true");
	expect(await shownWho(page)).toEqual(bySessions.rows.map(who));
	const counts = (
		await page.locator('[data-slot="actor-sessions"]').allTextContents()
	).map((text) => Number(text.replaceAll(",", "")));
	expect(counts).toEqual(bySessions.rows.map((row) => row.sessions));
	expect(counts[0]).toBeGreaterThan(counts[counts.length - 1]);

	// The next page. The cursor is in the address and the page never reads it.
	expect(bySessions.next_cursor).not.toBeNull();
	const second = await post(stack.origin, busiest.id, "actors", {
		range,
		filters,
		sort: "sessions",
		cursor: bySessions.next_cursor,
	});
	await page.getByRole("link", { name: "Next", exact: true }).click();
	await expect(page).toHaveURL(/after=/);
	expect(await shownWho(page)).toEqual(second.rows.map(who));
	await screenshots(page, "visitors-filtered");

	// A reload gives the same view.
	const address = page.url();
	await page.reload();
	await expect(page).toHaveURL(address);
	expect(await shownWho(page)).toEqual(second.rows.map(who));
	await checkSearchFilter(page);
	await expect(
		page.getByRole("link", { name: "Sessions", exact: true }),
	).toHaveAttribute("aria-current", "true");

	// Back to the first page drops the cursor and keeps the rest.
	await page
		.getByRole("link", { name: "Back to the first page", exact: true })
		.click();
	await expect(page).not.toHaveURL(/after=/);
	await expect(page).toHaveURL(/sort=sessions/);
	expect(await shownWho(page)).toEqual(bySessions.rows.map(who));

	// A changed sort starts at the first page. Go forward, then sort again.
	await page.getByRole("link", { name: "Next", exact: true }).click();
	await expect(page).toHaveURL(/after=/);
	await page.getByRole("link", { name: "Last seen", exact: true }).click();
	await expect(page).not.toHaveURL(/after=/);
	expect(await shownWho(page)).toEqual(filtered.rows.map(who));

	// The chip removes its filter and the rows come back.
	await showAdvanced(page);
	await page.getByRole("link", { name: /^Remove the filter/ }).click();
	await expect(page).not.toHaveURL(/filter=/);
	await expect(page.getByTestId("advanced-count")).toBeHidden();
	expect(await shownWho(page)).toEqual(first.rows.map(who));
	await page.goBack();
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	expect(await shownWho(page)).toEqual(filtered.rows.map(who));
	watch.expectClean(expect);
});

test("a visitor id linked to two users is marked as shared in words", async ({
	page,
	stack,
}) => {
	const { busiest } = await pickSites(stack.origin);
	const planted = demoLinks({ slug: busiest.slug });
	expect(planted.shared).not.toBeNull();
	// Find the shared visitor through the API over the whole window.
	let cursor = null;
	let row = null;
	do {
		const page = await post(stack.origin, busiest.id, "actors", {
			range: WINDOW,
			identified: false,
			limit: 100,
			...(cursor === null ? {} : { cursor }),
		});
		row = page.rows.find((r) => r.shared) ?? null;
		cursor = page.next_cursor;
	} while (row === null && cursor !== null);
	expect(row).not.toBeNull();
	expect(row.actor).toBe(planted.shared);
	const day = localDay(row.last_seen, busiest.time_zone);
	const answer = await post(stack.origin, busiest.id, "actors", {
		range: { from: day, to: day },
		limit: 100,
	});
	const at = answer.rows.findIndex((r) => r.actor === row.actor);
	expect(at).toBeGreaterThanOrEqual(0);
	expect(at).toBeLessThan(25);
	await page.goto(visitorsUrl(stack, busiest, `from=${day}&to=${day}`));
	const cell = page.locator('[data-slot="actor-who"]').nth(at);
	await expect(cell).toContainText(`Visitor ${row.actor.slice(0, 8)}`);
	await expect(cell).toContainText("Shared");
	await page.getByRole("button", { name: "About shared visitors" }).hover();
	await expect(page.getByRole("tooltip")).toContainText(
		"Shared means two users signed in under one visitor id",
	);
	// Only that row says so.
	const shared = answer.rows.slice(0, 25).filter((r) => r.shared).length;
	await expect(
		page.locator('[data-slot="actor-who"]').filter({ hasText: "Shared" }),
	).toHaveCount(shared);
});

test("hostile user ids are on the page as text, with no policy violation and no script run", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	// The site whose users the generator gave hostile ids. The generator runs
	// in the server container first, so no request to the API waits on it.
	const hostileSlug = demoLinkedSites().find((s) => s.hostile)?.slug;
	expect(hostileSlug).toBeTruthy();
	const planted = demoLinks({ slug: hostileSlug });
	const sites = await demoSites(stack.origin);
	const site = sites.find((s) => s.slug === hostileSlug);
	expect(site).toBeTruthy();
	expect(planted.hostile).toContain("<script>alert(1)</script>");
	const users = [];
	let cursor = null;
	do {
		const answer = await post(stack.origin, site.id, "actors", {
			range: WINDOW,
			identified: true,
			limit: 100,
			...(cursor === null ? {} : { cursor }),
		});
		users.push(...answer.rows);
		cursor = answer.next_cursor;
	} while (cursor !== null);
	for (const value of planted.hostile)
		expect(
			users.map((r) => r.actor),
			value.slice(0, 30),
		).toContain(value);
	const script = users.find((r) => r.actor === "<script>alert(1)</script>");
	const day = localDay(script.last_seen, site.time_zone);
	await page.goto(visitorsUrl(stack, site, `from=${day}&to=${day}`));
	await expect(
		page.locator('[data-slot="actor-who"]').filter({ hasText: "<script>" }),
	).toHaveCount(1);
	expect(await page.locator("main img, main iframe, main script").count()).toBe(
		0,
	);
	// Every hostile id the generator planted reaches the page as text, on the
	// day of its last session.
	for (const value of planted.hostile) {
		const row = users.find((r) => r.actor === value);
		const on = localDay(row.last_seen, site.time_zone);
		await page.goto(visitorsUrl(stack, site, `from=${on}&to=${on}`));
		const text = (
			await page.locator("table").evaluate((table) => table.textContent)
		).replaceAll(/\s+/g, " ");
		if (value.trim() !== "") expect(text, value.slice(0, 30)).toContain(value);
	}
	watch.expectClean(expect);
	await page.goto(visitorsUrl(stack, site, `from=${day}&to=${day}`));
	await screenshots(page, "visitors-hostile");
});

test("keeps empty ranges, historical visitors and first-event setup distinct", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest, silent, never } = await pickSites(stack.origin);

	await page.goto(
		visitorsUrl(stack, busiest, `from=${EMPTY.from}&to=${EMPTY.to}`),
	);
	await expect(page.locator('[data-card="visitors"]')).toHaveAttribute(
		"data-state",
		"empty",
	);
	await expect(page.getByText("No visitors in this range.")).toBeVisible();
	await expect(page.getByRole("table")).toHaveCount(0);
	await screenshots(page, "visitors-empty");

	await page.goto(visitorsUrl(stack, silent, "from=2026-11-01&to=2026-11-10"));
	await expect(
		page.getByRole("status").filter({ hasText: "Stale" }),
	).toHaveCount(0);
	await expect(page.getByRole("table", { name: "Visitors" })).toBeVisible();

	await page.goto(`${stack.origin}/s/${never.slug}/visitors`);
	await expect(page.getByText("Waiting for the first event")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Set up" })).toBeVisible();
	await expect(page.getByRole("table")).toHaveCount(0);
	watch.expectClean(expect);
});

test("a filter the list cannot take is left out and named, and a cursor that is not one starts over", async ({
	page,
	stack,
}) => {
	const { busiest } = await pickSites(stack.origin);
	const range = { from: FROM, to: TO };
	const plain = await post(stack.origin, busiest.id, "actors", { range });
	await page.goto(
		visitorsUrl(
			stack,
			busiest,
			`from=${FROM}&to=${TO}&filter=${encodeURIComponent("page_path:eq:/pricing")}`,
		),
	);
	await expect(page.getByTestId("filters-left-out")).toContainText("Page");
	await expect(page.getByTestId("advanced-count")).toBeHidden();
	expect(await shownWho(page)).toEqual(plain.rows.map(who));

	await page.goto(
		visitorsUrl(stack, busiest, `from=${FROM}&to=${TO}&after=not-a-cursor`),
	);
	await expect(page.locator('[data-card="visitors"]')).toHaveAttribute(
		"data-state",
		"error",
	);
	await page
		.getByRole("link", { name: "Back to the first page", exact: true })
		.click();
	await expect(page).not.toHaveURL(/after=/);
	expect(await shownWho(page)).toEqual(plain.rows.map(who));
});
