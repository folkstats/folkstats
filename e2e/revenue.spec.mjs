// The Revenue page (#70). It reads the three revenue routes (#65, #285) and
// the count of revenue rows in each state, and the flow holds every number it
// shows against the API's own answer to the same question, which the flow
// asks itself, never against a literal that a change of the seed would break.
// The demo site with money in every state (#227) gives the totals, the chart,
// the table, the switch of the touch, the second currency and the test money.
// A site the flow makes itself gives the page with no money at all, the three
// unexplained rows at zero, and a campaign and a source that hold hostile text,
// on money the flow posts through `POST /v1/revenue` with a key of its own.
// The list of recent money (#310) is held row by row against the answer of
// `POST /v1/sites/{id}/query/revenue/rows` to the same question.
import { readFileSync } from "node:fs";
import {
	deliver,
	fakeEvent,
	fakeRefund,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../apps/server/src/testing/fake-stripe.ts";
import { expect, test } from "./fixtures.mjs";
import { advanced, showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";
import { serverLogs } from "./stack.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

// The whole demo window of the e2e seed (end 2026-12-01).
const WINDOW = { from: "2026-09-02", to: "2026-11-30" };
const RANGE_QUERY = `from=${WINDOW.from}&to=${WINDOW.to}`;
const PAGE_ROWS = 10;
const DEFINITIONS = {
	before_install: "first paid before this site started sending events",
	no_web_session: "had no visit before it paid",
	unattributed: "No visit with a known source could be credited",
};
const STATES = Object.keys(DEFINITIONS);

async function checkDefinitions(page) {
	const tooltip = page.getByRole("tooltip");
	await page
		.getByRole("button", { name: "About Money that no visit explains" })
		.click();
	for (const state of STATES) {
		const note = tooltip.locator(
			`[data-slot="unexplained-sentence"][data-state="${state}"]`,
		);
		await expect(note).toBeVisible();
		await expect(note).toContainText(DEFINITIONS[state]);
	}
	await page.keyboard.press("Escape");
	await expect(tooltip).toBeHidden();
}

const openapi = JSON.parse(
	readFileSync(new URL("../apps/server/openapi.json", import.meta.url), "utf8"),
);

const api = async (origin, path, init = {}) => {
	const res = await fetch(`${origin}${path}`, {
		...init,
		headers: {
			...auth,
			"content-type": "application/json",
			...(init.headers ?? {}),
		},
	});
	return res;
};

const revenue = async (origin, id, kind, body) => {
	const res = await api(origin, `/v1/sites/${id}/query/revenue/${kind}`, {
		method: "POST",
		body: JSON.stringify(body),
	});
	expect(res.status, kind).toBe(200);
	return res.json();
};

const states = async (origin, id, mode = "live") => {
	const res = await api(origin, `/v1/sites/${id}/revenue/states?mode=${mode}`);
	expect(res.status).toBe(200);
	return res.json();
};

async function demoSites(origin) {
	const list = await (await api(origin, "/v1/sites?limit=500")).json();
	return list.sites.filter((s) => s.demo);
}

/** The demo site with the most revenue rows, which is the one with every kind of money (#227). */
async function moneySite(origin) {
	let best = null;
	for (const site of await demoSites(origin)) {
		const live = await states(origin, site.id);
		const rows = live.states.reduce((sum, s) => sum + s.rows, 0);
		if (best === null || rows > best.rows) best = { ...site, rows };
	}
	return best;
}

// Render from the API's digits independently of the dashboard formatter.
// A separate hand-written HUF expectation checks the unit end to end.
const clean = (text) => text.replaceAll(/\s+/g, " ").trim();
const count = (n) => n.toLocaleString("en-US");
const money = (minor, { currency, minor_unit_digits: digits }) => {
	if (digits === undefined)
		throw new Error(`The API supplied no digits for ${currency}.`);
	const whole = Math.round(Math.abs(minor));
	const text = String(whole).padStart(digits + 1, "0");
	const major = text
		.slice(0, text.length - digits)
		.replace(/\B(?=(\d{3})+$)/g, ",");
	const fraction = digits === 0 ? "" : `.${text.slice(text.length - digits)}`;
	return `${minor < 0 && whole > 0 ? "-" : ""}${currency} ${major}${fraction}`;
};
const rate = (value) =>
	value > 0 && Math.round(value * 1000) === 0
		? "less than 0.1%"
		: new Intl.NumberFormat("en-US", {
				style: "percent",
				minimumFractionDigits: 1,
				maximumFractionDigits: 1,
			}).format(value);

const revenueUrl = (stack, site, query = "") =>
	`${stack.origin}/s/${site.slug}/revenue${query === "" ? "" : `?${query}`}`;

/** The cells of every row of the table, as text. */
async function shownRows(page) {
	const rows = page.locator('[data-slot="revenue-row"]');
	const out = [];
	for (let i = 0; i < (await rows.count()); i++) {
		const row = rows.nth(i);
		const cell = async (slot) =>
			clean(await row.locator(`[data-slot="${slot}"]`).first().textContent());
		out.push({
			value: await cell("revenue-value"),
			purchases: await cell("revenue-purchases"),
			net: await cell("revenue-net"),
		});
	}
	return out;
}

/** The rows as the page should print them from an answer. */
const CHANNEL_WORDS = {
	direct: "Direct",
	search: "Search",
	social: "Social",
	ai_assistant: "AI assistant",
	email: "Email",
	paid: "Paid",
	referral: "Referral",
};
const expectedRows = (answer, dimension) =>
	answer.rows.map((row) => ({
		value:
			row.value === null
				? "None"
				: dimension === "channel"
					? (CHANNEL_WORDS[row.value] ?? row.value)
					: clean(row.value),
		purchases: count(row.purchases),
		net: row.currencies
			.filter(
				(c) =>
					c.currency === answer.base_currency ||
					[
						c.net_revenue,
						c.gross_revenue,
						c.refunds,
						c.refunds_reversed,
						c.disputes,
						c.disputes_won,
					].some((n) => n !== 0),
			)
			.map((c) => money(c.net_revenue, c))
			.join(" "),
	}));

// The list of recent money (#310).
const ROWS_PAGE = 25;
const TYPE_WORDS = {
	payment: "Payment",
	renewal: "Renewal",
	refund: "Refund",
	refund_reversed: "Refund reversed",
	dispute: "Dispute",
	dispute_reversed: "Dispute reversed",
};
const STATE_WORDS = {
	before_install: "Before install",
	no_web_session: "No web session",
	unattributed: "Unattributed",
};
const TAKES_BACK = new Set(["refund", "dispute"]);

const listRows = async (origin, id, body) => {
	const res = await api(origin, `/v1/sites/${id}/query/revenue/rows`, {
		method: "POST",
		body: JSON.stringify({ limit: ROWS_PAGE, ...body }),
	});
	expect(res.status, "rows").toBe(200);
	return res.json();
};

/**
 * A user id is shown through VisitorText, which describes an id with nothing
 * visible in it instead of printing it. The demo data holds such ids, so a
 * user's cell is held to be shown, and the link to its timeline to carry the
 * exact id.
 */
const USER_SHOWN = "(a user id)";

/** The rows of the list as the page should print them from an answer. */
const expectedMoneyRows = (answer) =>
	answer.rows.map((row) => ({
		type: TYPE_WORDS[row.type],
		amount: money(
			TAKES_BACK.has(row.type) ? -row.amount_minor : row.amount_minor,
			row,
		),
		credit:
			row.credited_to === null
				? STATE_WORDS[row.attribution_state]
				: clean(
						`${CHANNEL_WORDS[row.credited_to.channel]} ${row.credited_to.source ?? ""}`,
					),
		who:
			row.actor === null
				? "No timeline"
				: row.actor.type === "user"
					? USER_SHOWN
					: `Visitor ${row.actor.id.slice(0, 8)}`,
		actor: row.actor,
	}));

/** The rows of the list as the page shows them, with the actor of each link. */
async function shownMoneyRows(page) {
	const rows = page.locator('[data-slot="money-row"]');
	const out = [];
	for (let i = 0; i < (await rows.count()); i++) {
		const row = rows.nth(i);
		const cell = async (slot) =>
			clean(await row.locator(`[data-slot="${slot}"]`).first().textContent());
		const links = row.locator("a[href]");
		let actor = null;
		if ((await links.count()) > 0) {
			expect(await links.count()).toBe(1);
			const href = new URL(
				await links.first().getAttribute("href"),
				"http://x.test",
			);
			expect(href.pathname).toMatch(/^\/s\/[^/]+\/timeline$/);
			actor = {
				type: href.searchParams.get("type"),
				id: href.searchParams.get("actor"),
			};
		}
		let who = await cell("money-who");
		if (actor?.type === "user") {
			expect(who.length, "a user's cell shows something").toBeGreaterThan(0);
			who = USER_SHOWN;
		}
		out.push({
			type: await cell("money-type"),
			amount: await cell("money-value"),
			credit: await cell("money-credit"),
			who,
			actor,
		});
	}
	return out;
}

/** At this width no amount wraps or is cut, and nothing scrolls sideways. */
async function expectWholeAmounts(page, width) {
	await page.setViewportSize({ width, height: 844 });
	const values = page.locator('[data-slot="money-value"]');
	expect(await values.count()).toBeGreaterThan(0);
	for (const value of await values.all()) {
		const fits = await value.evaluate((el) => {
			const line = Number.parseFloat(getComputedStyle(el).lineHeight) || 20;
			// Inside its cell and its card too, which would otherwise clip it
			// with no scroll bar to show it.
			const box = el.getBoundingClientRect();
			const cell = el.closest("td")?.getBoundingClientRect();
			const card = el.closest("[data-card]")?.getBoundingClientRect();
			return (
				el.scrollWidth <= el.clientWidth + 1 &&
				el.offsetHeight < line * 1.5 &&
				cell !== undefined &&
				card !== undefined &&
				box.right <= cell.right + 0.5 &&
				box.left >= cell.left - 0.5 &&
				box.right <= card.right + 0.5
			);
		});
		expect(fits, `an amount wraps or is cut at ${width}`).toBe(true);
	}
	const box = page.locator(
		'[data-card="revenue-rows"] [data-slot="table-container"]',
	);
	expect(
		await box.evaluate((el) => el.scrollWidth <= el.clientWidth),
		`no sideways scroll in the list at ${width}`,
	).toBe(true);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
		`the page fits at ${width}`,
	).toBe(true);
}

test("the list of recent money shows the API's rows, links a payer's timeline, pages with a link and has an empty range", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await moneySite(stack.origin);
	const first = await listRows(stack.origin, site.id, { range: WINDOW });
	expect(first.livemode).toBe(true);
	expect(first.rows.length).toBeGreaterThan(0);
	// The demo money has payers with a timeline and money with none.
	expect(first.rows.some((r) => r.actor !== null)).toBe(true);

	await page.goto(revenueUrl(stack, site, RANGE_QUERY));
	const card = page.locator('[data-card="revenue-rows"]');
	await expect(card).toHaveAttribute("data-state", "ready");
	await expect(card.getByRole("table", { name: "Recent money" })).toBeVisible();
	await card.getByRole("button", { name: "About Recent money" }).click();
	await expect(
		page.getByRole("tooltip").getByTestId("rows-link-note"),
	).toBeVisible();
	await page.keyboard.press("Escape");
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(first));
	await screenshots(page, "revenue-rows");

	await expectWholeAmounts(page, 390);
	await expectWholeAmounts(page, 1280);

	// The next page is a link with the API's cursor, and the way back drops it.
	if (first.next_cursor !== null) {
		const pages = page.getByRole("navigation", { name: "Recent money pages" });
		await pages.getByRole("link", { name: "Next" }).click();
		await expect(page).toHaveURL(/after=/);
		const second = await listRows(stack.origin, site.id, {
			range: WINDOW,
			cursor: first.next_cursor,
		});
		expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(second));
		await screenshots(page, "revenue-rows-next");
		await pages.getByRole("link", { name: "Back to the first page" }).click();
		await expect(page).not.toHaveURL(/after=/);
		expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(first));
		// A change of the question drops the cursor.
		await pages.getByRole("link", { name: "Next" }).click();
		await expect(page).toHaveURL(/after=/);
		await showAdvanced(page);
		await page
			.getByRole("navigation", { name: "Credit money to" })
			.getByRole("link", { name: "Last touch", exact: true })
			.click();
		await expect(page).toHaveURL(/touch=last/);
		await expect(page).not.toHaveURL(/after=/);
		await page.goto(revenueUrl(stack, site, RANGE_QUERY));
	}

	// A row with an actor opens that actor's timeline, with the range, and
	// that timeline holds the row's money (#210).
	const linked = page
		.locator('[data-slot="money-row"]')
		.filter({ has: page.locator("a[href]") })
		.first();
	const rowId = await linked.getAttribute("data-revenue-id");
	expect(rowId).toMatch(/^[0-9a-f-]{36}$/);
	await linked.locator("a[href]").click();
	await expect(page).toHaveURL(new RegExp(`/s/${site.slug}/timeline\\?`));
	await expect(page).toHaveURL(/type=(user|visitor)/);
	await expect(page).toHaveURL(new RegExp(`from=${WINDOW.from}`));
	const opened = new URL(page.url()).searchParams;
	const onJourney = [];
	let journeyCursor = null;
	do {
		const res = await api(stack.origin, `/v1/sites/${site.id}/query/journey`, {
			method: "POST",
			body: JSON.stringify({
				type: opened.get("type"),
				actor: opened.get("actor"),
				limit: 200,
				...(journeyCursor === null ? {} : { cursor: journeyCursor }),
			}),
		});
		expect(res.status).toBe(200);
		const answer = await res.json();
		onJourney.push(
			...answer.items
				.filter((item) => item.kind === "revenue")
				.map((item) => item.revenue_id),
		);
		journeyCursor = answer.next_cursor;
	} while (journeyCursor !== null);
	expect(onJourney).toContain(rowId);

	// A range with no money says so.
	await page.goto(revenueUrl(stack, site, "from=2026-01-01&to=2026-01-31"));
	await expect(card).toHaveAttribute("data-state", "empty");
	await expect(card).toContainText("No money moved in this range.");
	await screenshots(page, "revenue-rows-empty");
	watch.expectClean(expect);
});

test.describe("Revenue totals (#669)", () => {
	test.use({ hasTouch: true });

	test("names the rate when there are purchases but no new customers", async ({
		page,
		stack,
		screenshots,
	}) => {
		const site = (await demoSites(stack.origin)).find(
			(s) => s.slug === "demo-willow-signal",
		);
		const range = { from: "2026-11-02", to: "2026-11-29" };
		const totals = await revenue(stack.origin, site.id, "totals", { range });
		expect(totals.purchases).toBeGreaterThan(0);
		expect(totals.visitors).toBeGreaterThan(0);
		expect(totals.new_customers).toBe(0);
		await page.goto(revenueUrl(stack, site, new URLSearchParams(range)), {
			waitUntil: "networkidle",
		});
		const card = page.locator('[data-card="total-conversion"]');
		const title = "New customer conversion rate";
		await expect(card.getByRole("heading")).toHaveText(title);
		await expect(page.getByTestId("total-purchases")).toHaveText(
			count(totals.purchases),
		);
		await expect(page.getByTestId("total-new-customers")).toHaveText("0");
		await expect(page.getByTestId("total-visitors")).toHaveText(
			count(totals.visitors),
		);
		await expect(page.getByTestId("total-conversion")).toHaveText("0.0%");
		const help = card.getByRole("button", { name: `About ${title}` });
		const tip = page.getByRole("tooltip");
		await expect(tip).toBeHidden();
		await help.focus();
		await expect(tip).toContainText("New customers divided by visitors.");
		await page.keyboard.press("Escape");
		await expect(tip).toBeHidden();
		for (const width of [320, 390]) {
			await page.setViewportSize({ width, height: 844 });
			expect(
				await card.evaluate((el) => el.scrollWidth <= el.clientWidth),
			).toBe(true);
			await help.tap();
			await expect(tip).toBeInViewport({ ratio: 1 });
			await expect(tip).toContainText("New customers divided by visitors.");
			await help.tap();
			await expect(tip).toBeHidden();
		}
		await screenshots(page, "revenue-customer-rate");
	});
});

test("the revenue page shows the API's totals, chart, table and unexplained money, switches the touch and is reached from the shell", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await moneySite(stack.origin);
	expect(site.rows).toBeGreaterThan(20);

	// Reached from the site's navigation, which carries the range.
	await page.goto(`${stack.origin}/s/${site.slug}?${RANGE_QUERY}`);
	const nav = page.getByRole("navigation", { name: "Pages" });
	await nav.getByRole("link", { name: "Revenue" }).click();
	await expect(page).toHaveURL(new RegExp(`/s/${site.slug}/revenue\\?`));
	await expect(page).toHaveURL(new RegExp(`from=${WINDOW.from}`));
	await expect(nav.getByRole("link", { name: "Revenue" })).toHaveAttribute(
		"aria-current",
		"page",
	);
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		site.name,
	);

	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		site.hostnames[0],
	);
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(
		page.getByRole("navigation", {
			name: "Money",
			exact: true,
			includeHidden: true,
		}),
	).toBeHidden();
	await expect(
		page.getByText("Live money · First touch", { exact: true }),
	).toBeVisible();
	await page.getByRole("button", { name: "About reporting dates" }).focus();
	await expect(page.getByRole("tooltip")).toContainText(WINDOW.from);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("tooltip")).toBeHidden();
	// The totals, against the API.
	const body = { range: WINDOW };
	const totals = await revenue(stack.origin, site.id, "totals", body);
	expect(totals.livemode).toBe(true);
	expect(totals.purchases).toBeGreaterThan(0);
	// The busiest demo site has a payment in a second currency.
	expect(totals.currencies.length).toBeGreaterThan(1);
	const net = page.getByTestId("total-net-revenue");
	for (const c of totals.currencies)
		await expect(net.locator(`[data-currency="${c.currency}"]`)).toHaveText(
			money(c.net_revenue, c),
			{ useInnerText: true },
		);
	await expect(page.getByTestId("total-purchases")).toHaveText(
		count(totals.purchases),
	);
	await expect(page.getByTestId("total-new-customers")).toHaveText(
		count(totals.new_customers),
	);
	const visitorNote = page.getByText(
		"One person can have several visitor IDs, and people can share an ID.",
	);
	await expect(visitorNote).toBeHidden();
	await page
		.getByRole("button", { name: "About Visitors", exact: true })
		.hover();
	await expect(visitorNote).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(visitorNote).toBeHidden();
	await expect(page.getByTestId("total-visitors")).toHaveText(
		count(totals.visitors),
	);
	await expect(page.getByTestId("total-conversion")).toHaveText(
		rate(totals.conversion_rate),
	);
	const base = totals.currencies[0];
	expect(base.currency).toBe(totals.base_currency);
	const perVisitor = page.getByTestId("total-revenue-per-visitor");
	await expect(
		perVisitor.locator(`[data-currency="${base.currency}"]`),
	).toHaveText(money(base.revenue_per_visitor, base), {
		useInnerText: true,
	});
	// Live money has no marker.
	await expect(page.getByTestId("test-money")).toHaveCount(0);

	// The chart, one series of net revenue in the base currency, with its table.
	const series = await revenue(stack.origin, site.id, "timeseries", body);
	const chart = page.locator('[data-card="revenue-chart"]');
	await expect(chart).toHaveAttribute("data-state", "ready");
	await expect(
		chart.getByRole("img", { name: /^Net revenue in [A-Z]{3} over time/ }),
	).toBeVisible();
	await chart.getByText("Show as a table").click();
	const cells = chart.locator("tbody tr");
	await expect(cells).toHaveCount(series.points.length);
	for (const [i, point] of series.points.entries()) {
		const entry = point.currencies.find(
			(c) => c.currency === series.base_currency,
		);
		await expect(cells.nth(i).locator("td").nth(1)).toHaveText(
			money(entry.net_revenue, entry),
		);
	}
	// The other currency is named and never added into the chart.
	const other = totals.currencies[1].currency;
	await expect(page.getByTestId("chart-currency-note")).toContainText(other);

	// The table by channel and first touch, against the API.
	const byChannel = await revenue(stack.origin, site.id, "breakdown", {
		...body,
		dimension: "channel",
		limit: PAGE_ROWS,
	});
	expect(byChannel.rows.length).toBeGreaterThan(1);
	await expect(
		page.getByRole("table", { name: "Revenue by channel of the first touch" }),
	).toBeVisible();
	expect(await shownRows(page)).toEqual(expectedRows(byChannel, "channel"));

	// The three kinds of unexplained money, each with its sentence.
	await checkDefinitions(page);
	for (const state of STATES) {
		const row = byChannel.unexplained.find((u) => u.state === state);
		const entry = row.currencies.find(
			(c) => c.currency === byChannel.base_currency,
		);
		const shown = page.locator(
			`[data-slot="unexplained-row"][data-state="${state}"]`,
		);
		await expect(shown).toHaveCount(1);
		await expect(
			shown.locator('[data-slot="unexplained-purchases"]'),
		).toHaveText(count(row.purchases));
		await expect(
			shown.locator(
				`[data-slot="unexplained-net"] [data-currency="${byChannel.base_currency}"]`,
			),
		).toHaveText(money(entry.net_revenue, entry), { useInnerText: true });
	}
	await screenshots(page, "revenue");

	// Below 640 pixels the table drops new customers, and at 390 it fits with
	// no sideways scroll.
	for (const [width, shown] of [
		[1280, ["Channel", "Purchases", "New customers", "Net revenue"]],
		[700, ["Channel", "Purchases", "New customers", "Net revenue"]],
		[390, ["Channel", "Purchases", "Net revenue"]],
	]) {
		await page.setViewportSize({ width, height: 844 });
		const table = page.getByRole("table", {
			name: "Revenue by channel of the first touch",
		});
		const visible = [];
		for (const header of await table.getByRole("columnheader").all())
			if (await header.isVisible())
				visible.push(clean(await header.textContent()));
		expect(visible, String(width)).toEqual(shown);
		const box = page.locator(
			'[data-card="revenue-table"] [data-slot="table-container"]',
		);
		expect(
			await box.evaluate((el) => el.scrollWidth <= el.clientWidth),
			`no sideways scroll at ${width}`,
		).toBe(true);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
			`the page fits at ${width}`,
		).toBe(true);
	}
	await page.setViewportSize({ width: 1280, height: 800 });

	// The switch of the touch changes the table. Find a label whose first and
	// last touch differ in the API, then switch the page to it.
	let tab = null;
	let first = null;
	let last = null;
	for (const [value, dimension] of [
		["channel", "channel"],
		["source", "source"],
		["landing", "landing_page"],
		["campaign", "utm_campaign"],
	]) {
		const ask = (touch) =>
			revenue(stack.origin, site.id, "breakdown", {
				...body,
				dimension,
				touch,
				limit: PAGE_ROWS,
			});
		const a = await ask("first");
		const b = await ask("last");
		if (
			JSON.stringify(expectedRows(a, dimension)) !==
			JSON.stringify(expectedRows(b, dimension))
		) {
			tab = { value, dimension };
			first = a;
			last = b;
			break;
		}
	}
	expect(tab, "a label whose first and last touch differ").not.toBeNull();
	await page
		.getByRole("navigation", { name: "Split by" })
		.getByRole("link", {
			name: {
				channel: "Channel",
				source: "Source",
				landing: "Landing page",
				campaign: "Campaign",
			}[tab.value],
			exact: true,
		})
		.click();
	// The default label is left out of the address.
	if (tab.value === "channel") await expect(page).not.toHaveURL(/by=/);
	else await expect(page).toHaveURL(new RegExp(`by=${tab.value}`));
	await expect(
		page
			.getByRole("navigation", { name: "Split by" })
			.locator('a[aria-current="true"]'),
	).toHaveCount(1);
	expect(await shownRows(page)).toEqual(expectedRows(first, tab.dimension));
	await showAdvanced(page);
	const touches = page.getByRole("navigation", { name: "Credit money to" });
	await touches.getByRole("link", { name: "Last touch", exact: true }).click();
	await expect(page).toHaveURL(/touch=last/);
	await showAdvanced(page);
	await expect(
		touches.getByRole("link", { name: "Last touch", exact: true }),
	).toHaveAttribute("aria-current", "true");
	expect(await shownRows(page)).toEqual(expectedRows(last, tab.dimension));
	expect(await shownRows(page)).not.toEqual(expectedRows(first, tab.dimension));
	// A reload keeps the view.
	await page.reload();
	await expect(page).toHaveURL(/touch=last/);
	expect(await shownRows(page)).toEqual(expectedRows(last, tab.dimension));
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await expect(
		page.getByText("Live money · Last touch", { exact: true }),
	).toBeVisible();
	await showAdvanced(page);
	await touches.getByRole("link", { name: "First touch", exact: true }).click();
	await expect(page).not.toHaveURL(/touch=last/);
	expect(await shownRows(page)).toEqual(expectedRows(first, tab.dimension));
	await expect(page.getByTestId("unexplained-filter-note")).toHaveCount(0);

	// A filter on a label of the touch leaves the unexplained money out, since
	// it has no label, and the card says so in words.
	const filters = [{ dimension: "channel", operator: "eq", value: "search" }];
	const filtered = await revenue(stack.origin, site.id, "breakdown", {
		...body,
		dimension: "channel",
		filters,
		limit: PAGE_ROWS,
	});
	await page.goto(
		revenueUrl(
			stack,
			site,
			`${RANGE_QUERY}&filter=${encodeURIComponent("channel:eq:search")}`,
		),
	);
	await expect(page.getByTestId("unexplained-filter-note")).toBeVisible();
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await showAdvanced(page);
	await page.getByRole("link", { name: /Remove the filter/ }).click();
	await expect(page).not.toHaveURL(/filter=/);
	await expect(page.getByTestId("advanced-count")).toHaveCount(0);
	await page.goBack();
	await expect(page.getByTestId("unexplained-filter-note")).toBeVisible();
	for (const state of STATES) {
		const row = filtered.unexplained.find((u) => u.state === state);
		expect(row.purchases).toBe(0);
		await expect(
			page.locator(
				`[data-slot="unexplained-row"][data-state="${state}"] [data-slot="unexplained-purchases"]`,
			),
		).toHaveText("0");
	}
	watch.expectClean(expect);
});

test("test money carries a marker that cannot be missed, and live money none", async ({
	page,
	stack,
	screenshots,
}) => {
	const site = await moneySite(stack.origin);
	const test = await states(stack.origin, site.id, "test");
	expect(test.livemode).toBe(false);
	expect(test.states.reduce((sum, s) => sum + s.rows, 0)).toBeGreaterThan(0);

	await page.goto(revenueUrl(stack, site, RANGE_QUERY));
	await expect(page.getByTestId("test-money")).toHaveCount(0);
	await showAdvanced(page);
	const modes = page.getByRole("navigation", { name: "Money" });
	await expect(
		modes.getByRole("link", { name: "Live money", exact: true }),
	).toHaveAttribute("aria-current", "true");
	await modes.getByRole("link", { name: "Test money", exact: true }).click();
	await expect(page).toHaveURL(/mode=test/);

	const marker = page.getByTestId("test-money");
	await expect(marker).toBeVisible();
	await expect(marker).toContainText("Test money");
	// It sits above the numbers, so it is seen before any of them.
	const markerBox = await marker.boundingBox();
	const netBox = await page.getByTestId("total-net-revenue").boundingBox();
	expect(markerBox.y).toBeLessThan(netBox.y);

	const totals = await revenue(stack.origin, site.id, "totals", {
		range: WINDOW,
		mode: "test",
	});
	expect(totals.livemode).toBe(false);
	expect(totals.purchases).toBeGreaterThan(0);
	await expect(page.getByTestId("total-purchases")).toHaveText(
		count(totals.purchases),
	);
	const base = totals.currencies[0];
	await expect(
		page
			.getByTestId("total-net-revenue")
			.locator(`[data-currency="${base.currency}"]`),
	).toHaveText(money(base.net_revenue, base), { useInnerText: true });
	// The list holds test money only, under the same band.
	const testRows = await listRows(stack.origin, site.id, {
		range: WINDOW,
		mode: "test",
	});
	expect(testRows.livemode).toBe(false);
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(testRows));
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await showAdvanced(page);
	await advanced(page).click();
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(marker).toBeVisible();
	await screenshots(page, "revenue-test-money");

	await page.getByRole("button", { name: "Date range" }).click();
	await page.getByRole("link", { name: "Last 7 days" }).click();
	await expect(page).toHaveURL(/range=7d/);
	await expect(page).toHaveURL(/mode=test/);
	await expect(marker).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(new RegExp(`from=${WINDOW.from}`));
	await expect(marker).toBeVisible();
	await showAdvanced(page);

	// Back to live money, and the marker is gone.
	await page
		.getByRole("navigation", { name: "Money" })
		.getByRole("link", { name: "Live money", exact: true })
		.click();
	await expect(page).not.toHaveURL(/mode=test/);
	await expect(page.getByTestId("test-money")).toHaveCount(0);
});

/** Makes a site of the flow's own, with a host name of its own. */
async function makeSite(origin) {
	const stamp = Date.now().toString(36);
	const res = await api(origin, "/v1/sites", {
		method: "POST",
		body: JSON.stringify({
			settings: { analytics_mode: "extended" },
			name: `Revenue flow ${stamp}`,
			slug: `revenue-flow-${stamp}`,
			hostnames: [`revenue-${stamp}.example`],
		}),
	});
	expect(res.status).toBe(201);
	return res.json();
}

const HOSTILE_CAMPAIGN = "<script>alert(1)</script>";
const HOSTILE_SOURCE = "javascript:alert(document.cookie)";
const AGENT = "revenue-flow-agent";

test("a site with no money says so, then hostile text in a campaign and a source of real money is only text, and the unexplained rows show zero", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await makeSite(stack.origin);

	// A page view whose address carries a hostile campaign and source.
	const url = new URL(`https://${site.hostnames[0]}/pricing`);
	url.searchParams.set("utm_campaign", HOSTILE_CAMPAIGN);
	url.searchParams.set("utm_source", HOSTILE_SOURCE);
	url.searchParams.set("utm_medium", "email");
	const sent = await fetch(`${stack.origin}/api/event`, {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": AGENT },
		body: JSON.stringify({
			site: site.site_key,
			type: "pageview",
			url: url.toString(),
		}),
	});
	expect(sent.status).toBe(202);

	// No money yet. The page says so and shows no number of money.
	await page.goto(revenueUrl(stack, site, "range=today"));
	await expect(page.locator('[data-card="revenue-none"]')).toBeVisible();
	await expect(page.getByTestId("total-net-revenue")).toHaveCount(0);
	await expect(page.locator('[data-slot="revenue-row"]')).toHaveCount(0);
	await screenshots(page, "revenue-none");

	// The ids of the session, as a checkout hands them over (#54).
	let ids = null;
	await expect
		.poll(
			async () => {
				const res = await fetch(
					`${stack.origin}/api/event?site=${encodeURIComponent(site.site_key)}`,
					{ headers: { "user-agent": AGENT } },
				);
				ids = (await res.json()).ids ?? null;
				return ids !== null;
			},
			{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
		)
		.toBe(true);

	// A revenue key of the flow's own, for this site only. Its secret is built
	// by the server and is never printed.
	const made = await api(stack.origin, "/v1/keys", {
		method: "POST",
		body: JSON.stringify({
			name: "revenue flow",
			scopes: ["revenue"],
			site_id: site.id,
		}),
	});
	expect(made.status).toBe(201);
	const key = (await made.json()).key;
	const paid = await fetch(`${stack.origin}/v1/revenue`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			site: site.site_key,
			provider: "flow",
			provider_object_id: `pay_${site.slug}`,
			type: "payment",
			occurred_at: new Date().toISOString(),
			amount_minor: 4900,
			currency: "USD",
			livemode: true,
			customer_ref: `cus_${site.slug}`,
			visitor_id: ids.visitor_id,
			session_id: ids.session_id,
		}),
	});
	expect([200, 201, 202]).toContain(paid.status);
	// A second payment of the same visit in HUF, whose minor unit ISO 4217
	// gives as 2 and Intl's data as 0. 123456 minor units are HUF 1,234.56.
	const forints = await fetch(`${stack.origin}/v1/revenue`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			site: site.site_key,
			provider: "flow",
			provider_object_id: `pay_huf_${site.slug}`,
			type: "payment",
			occurred_at: new Date().toISOString(),
			amount_minor: 123456,
			currency: "HUF",
			livemode: true,
			customer_ref: `cus_${site.slug}`,
			visitor_id: ids.visitor_id,
			session_id: ids.session_id,
		}),
	});
	expect([200, 201, 202]).toContain(forints.status);

	const today = { range: { preset: "today" } };
	let byCampaign = null;
	await expect
		.poll(
			async () => {
				byCampaign = await revenue(stack.origin, site.id, "breakdown", {
					...today,
					dimension: "utm_campaign",
				});
				return byCampaign.rows.map((r) => r.value);
			},
			{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
		)
		.toEqual([HOSTILE_CAMPAIGN]);

	await page.goto(revenueUrl(stack, site, "range=today&by=campaign"));
	await expect(page.locator('[data-card="revenue-none"]')).toHaveCount(0);
	const table = page.getByRole("table", {
		name: "Revenue by campaign of the first touch",
	});
	const cell = table.locator('[data-slot="revenue-value"]');
	await expect(cell).toHaveCount(1);
	expect(clean(await cell.textContent())).toBe(HOSTILE_CAMPAIGN);
	// The amount in HUF, against a string written by hand.
	await expect(
		page.getByTestId("total-net-revenue").locator('[data-currency="HUF"]'),
	).toHaveText("HUF 1,234.56", { useInnerText: true });
	await expect(
		table.locator('[data-slot="revenue-net"] [data-currency="HUF"]'),
	).toHaveText("HUF 1,234.56", { useInnerText: true });
	// The list shows both payments as text, each linked to the visit's
	// visitor, whose timeline it is. The source is the hostile text, as text.
	const listed = await listRows(stack.origin, site.id, today);
	expect(listed.rows).toHaveLength(2);
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(listed));
	for (const row of listed.rows) {
		expect(row.actor?.type).toBe("visitor");
		expect(row.actor?.id).toBe(ids.visitor_id);
	}
	await expect(
		page.locator('[data-slot="money-value"]', { hasText: "HUF 1,234.56" }),
	).toHaveCount(1);
	// Check the first resize frame, before the chart can remeasure itself.
	await page.setViewportSize({ width: 1500, height: 844 });
	const plot = page.locator('[data-card="revenue-chart"] .recharts-wrapper');
	await expect
		.poll(() => plot.evaluate((el) => el.getBoundingClientRect().width))
		.toBeGreaterThan(1000);
	await plot.evaluate((el) => {
		window.plotFitsOnResize = new Promise((resolve) => {
			window.addEventListener(
				"resize",
				() => resolve(el.getBoundingClientRect().right <= window.innerWidth),
				{ once: true },
			);
		});
	});
	await page.setViewportSize({ width: 1280, height: 844 });
	expect(await page.evaluate(() => window.plotFitsOnResize)).toBe(true);
	// A visitor's id and a long amount fit a narrow screen.
	await expectWholeAmounts(page, 390);
	await expectWholeAmounts(page, 1280);
	expect(
		await page
			.locator('[data-card="revenue-rows"]')
			.locator("script, img, iframe")
			.count(),
	).toBe(0);
	// It is text. No element was made from it, and nothing in the table links.
	expect(await table.locator("script, img, iframe, a[href]").count()).toBe(0);
	expect(await page.locator("main script, main img, main iframe").count()).toBe(
		0,
	);

	// The three unexplained rows are there at zero, each with its sentence.
	await checkDefinitions(page);
	for (const state of STATES) {
		const row = byCampaign.unexplained.find((u) => u.state === state);
		expect(row.purchases).toBe(0);
		const shown = page.locator(
			`[data-slot="unexplained-row"][data-state="${state}"]`,
		);
		await expect(shown).toHaveCount(1);
		await expect(
			shown.locator('[data-slot="unexplained-purchases"]'),
		).toHaveText("0");
	}

	// The source of the same money, whatever the rules made of it, is text too.
	const bySource = await revenue(stack.origin, site.id, "breakdown", {
		...today,
		dimension: "source",
	});
	await page.goto(revenueUrl(stack, site, "range=today&by=source"));
	const sources = page.locator('[data-slot="revenue-value"]');
	await expect(sources).toHaveCount(bySource.rows.length);
	for (const [i, row] of bySource.rows.entries())
		expect(clean(await sources.nth(i).textContent())).toBe(
			row.value === null ? "None" : clean(row.value),
		);
	expect(
		bySource.rows.some((r) => String(r.value).includes("javascript:")),
		"the hostile source reached the money",
	).toBe(true);
	expect(await page.locator('[data-slot="revenue-row"] a[href]').count()).toBe(
		0,
	);
	watch.expectClean(expect);
	await page.goto(revenueUrl(stack, site, "range=today&by=campaign"));
	await screenshots(page, "revenue-hostile");
	// The summary and the affected row both name a mismatch, while the
	// original payment and refund still count in their own currencies.
	await expect(page.getByTestId("payment-warning")).toHaveCount(0);
	const refund = await api(stack.origin, "/v1/revenue", {
		method: "POST",
		body: JSON.stringify({
			site: site.site_key,
			provider: "flow",
			provider_object_id: `refund_${site.slug}`,
			payment_object_id: `pay_${site.slug}`,
			type: "refund",
			amount_minor: 321,
			currency: "JPY",
			occurred_at: new Date().toISOString(),
			livemode: true,
		}),
	});
	expect(refund.status).toBe(200);
	await page.reload();
	const warning = page.getByTestId("payment-warning");
	await expect(warning).toBeVisible();
	await expect(warning).toContainText("Currency differs from payment");
	await expect(page.getByTestId("total-net-revenue")).toContainText("-JPY 321");
	await expect(page.getByTestId("total-net-revenue")).toContainText(
		"USD 49.00",
	);
	const flagged = page.locator('[data-slot="payment-issues"]');
	await expect(flagged).toHaveCount(1);
	await expect(flagged).toContainText("Currency differs from payment");
	await screenshots(page, "revenue-payment-warning");
	watch.expectClean(expect);
});

test("a list longer than one page pages with Next and back, and never repeats a row", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await makeSite(stack.origin);
	const made = await api(stack.origin, "/v1/keys", {
		method: "POST",
		body: JSON.stringify({
			name: "revenue list flow",
			scopes: ["revenue"],
			site_id: site.id,
		}),
	});
	expect(made.status).toBe(201);
	const key = (await made.json()).key;
	// One page view first, so the site is not one that never received an
	// event, which the Sites flow on the same stack counts.
	const viewed = await fetch(`${stack.origin}/api/event`, {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": AGENT },
		body: JSON.stringify({
			site: site.site_key,
			type: "pageview",
			url: `https://${site.hostnames[0]}/`,
		}),
	});
	expect(viewed.status).toBe(202);
	// More payments than one page holds, a second apart, each with an amount
	// of its own. They name no account and no session, so none has a payer.
	const count = ROWS_PAGE + 2;
	// Three before UTC midnight and 24 on the next day (#615).
	const range = { from: "2026-11-29", to: "2026-11-30" };
	const now = Date.parse(`${range.to}T00:00:24Z`);
	for (let i = 0; i < count; i++) {
		const res = await fetch(`${stack.origin}/v1/revenue`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				site: site.site_key,
				provider: "flow",
				provider_object_id: `pay_${i}_${site.slug}`,
				type: "payment",
				occurred_at: new Date(now - (count - i) * 1000).toISOString(),
				amount_minor: 1000 + i,
				// The newest is charged in EUR and settled in the site's base
				// currency, USD, which the totals count in its place.
				...(i === count - 1
					? {
							currency: "EUR",
							settled_amount_minor: 1100,
							settled_currency: "USD",
						}
					: { currency: "USD" }),
				livemode: true,
				customer_ref: `cus_${i}_${site.slug}`,
			}),
		});
		expect([200, 201, 202]).toContain(res.status);
	}
	const query = new URLSearchParams(range).toString();
	const first = await listRows(stack.origin, site.id, { range });
	expect(first.rows).toHaveLength(ROWS_PAGE);
	expect(first.next_cursor).not.toBeNull();
	const second = await listRows(stack.origin, site.id, {
		range,
		cursor: first.next_cursor,
	});
	expect(second.rows).toHaveLength(2);
	expect(second.next_cursor).toBeNull();
	// Every payment once across the two pages, newest first.
	expect([...first.rows, ...second.rows].map((r) => r.amount_minor)).toEqual(
		Array.from({ length: count }, (_, i) => 1000 + count - 1 - i),
	);

	expect(first.rows[0].settled_in_base_currency).toBe(true);
	expect(first.rows[0].currency).toBe("EUR");

	await page.goto(revenueUrl(stack, site, query));
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(first));
	// The first page holds the row the totals count by its settled amount, so
	// it says amounts are as charged, and why its rows have no timeline.
	await expect(page.getByTestId("rows-settled-note")).toBeVisible();
	await page.getByRole("button", { name: "About Recent money" }).click();
	const tooltip = page.getByRole("tooltip");
	await expect(tooltip.getByTestId("rows-no-timeline-note")).toBeVisible();
	await expect(tooltip.getByTestId("rows-link-note")).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(tooltip).toBeHidden();
	await screenshots(page, "revenue-rows-notes");
	const pages = page.getByRole("navigation", { name: "Recent money pages" });
	await expect(
		pages.getByRole("link", { name: "Back to the first page" }),
	).toHaveCount(0);
	await pages.getByRole("link", { name: "Next" }).click();
	await expect(page).toHaveURL(/after=/);
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(second));
	await expect(pages.getByRole("link", { name: "Next" })).toHaveCount(0);
	await expect(page.getByTestId("rows-settled-note")).toHaveCount(0);
	await screenshots(page, "revenue-rows-next");
	await pages.getByRole("link", { name: "Back to the first page" }).click();
	await expect(page).not.toHaveURL(/after=/);
	expect(await shownMoneyRows(page)).toEqual(expectedMoneyRows(first));

	// A cursor the API refuses, such as one edited by hand, belongs to an
	// older view of the list, and the way out is the first page.
	await page.goto(revenueUrl(stack, site, `${query}&after=made.up`));
	const card = page.locator('[data-card="revenue-rows"]');
	await expect(card).toHaveAttribute("data-state", "error");
	await expect(card).toContainText(
		"It may belong to an older view of the list.",
	);
	await screenshots(page, "revenue-rows-old-cursor");
	await page.getByRole("link", { name: "Back to the first page" }).click();
	await expect(page).not.toHaveURL(/after=/);
	await expect(card).toHaveAttribute("data-state", "ready");
	watch.expectClean(expect);
});

test("one load uses documented revenue routes on the server and reads only site markers and the Live total in the browser", async ({
	page,
	stack,
}) => {
	const site = await moneySite(stack.origin);
	const documented = (route) => {
		const path = route.replaceAll(/:(\w+)/g, "{$1}");
		return openapi.paths[path] !== undefined;
	};
	const apiLines = () =>
		serverLogs().filter(
			(l) => l.event === "request" && String(l.route).startsWith("/v1/"),
		);
	const before = apiLines().length;
	const html = await (
		await fetch(revenueUrl(stack, site, `${RANGE_QUERY}&by=source`), {
			headers: { cookie: auth.cookie },
		})
	).text();
	expect(html).toContain("Revenue");
	const routes = apiLines()
		.slice(before)
		.map((l) => l.route);
	expect(routes.filter((r) => !documented(r))).toEqual([]);
	for (const wanted of [
		"/v1/sites/:id/query/revenue/totals",
		"/v1/sites/:id/query/revenue/timeseries",
		"/v1/sites/:id/query/revenue/breakdown",
		"/v1/sites/:id/revenue/states",
		"/v1/sites/:id/query/revenue/rows",
	])
		expect(routes, wanted).toContain(wanted);

	// #450 remounts the marker panel when the touch changes. Neither view
	// should ask a revenue route from the browser. Wait for the sidebar’s
	// Live total (#530) as well as both lists so
	// finishing navigation before hydration cannot hide a request.
	expect(openapi.paths["/v1/sites/{id}/markers"]?.get).toBeDefined();
	expect(openapi.paths["/v1/sites/{id}/query/live"]?.get).toBeDefined();
	const liveUrl = `${stack.origin}/v1/sites/${site.id}/query/live`;
	const listUrl = `${stack.origin}/v1/sites/${site.id}/markers?${RANGE_QUERY}&limit=100`;
	const asked = [];
	page.on("request", (request) => asked.push(request));
	async function withMarkers(navigate) {
		const [response] = await Promise.all([
			page.waitForResponse((res) => res.url() === listUrl, { timeout: 15_000 }),
			navigate(),
		]);
		expect(response.status()).toBe(200);
	}
	const [live] = await Promise.all([
		page.waitForResponse((res) => res.url() === liveUrl, { timeout: 15_000 }),
		withMarkers(() => page.goto(revenueUrl(stack, site, RANGE_QUERY))),
	]);
	expect(live.status()).toBe(200);
	await expect(page.getByTestId("total-purchases")).toBeVisible();
	await showAdvanced(page);
	await withMarkers(() =>
		page.getByRole("link", { name: "Last touch", exact: true }).click(),
	);
	await expect(page).toHaveURL(/touch=last/);
	let lists = 0;
	for (const request of asked) {
		const url = new URL(request.url());
		expect(url.origin === stack.origin, "same origin").toBe(true);
		if (!/^\/(v1|api)(\/|$)/.test(url.pathname)) continue;
		expect(request.method()).toBe("GET");
		const list = request.url() === listUrl;
		expect(
			list || request.url() === liveUrl,
			"only this site's marker list and Live total",
		).toBe(true);
		expect(request.postData() === null, "no request body").toBe(true);
		if (list) lists++;
	}
	expect(lists).toBe(2);
});

test("a held refund waits outside the totals and then shows its estimate in Recent money", async ({
	page,
	stack,
	screenshots,
}) => {
	const site = await makeSite(stack.origin);
	// Leave the number of sites with no events unchanged for the Sites flow.
	const viewed = await fetch(`${stack.origin}/api/event`, {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": AGENT },
		body: JSON.stringify({
			site: site.site_key,
			type: "pageview",
			url: `https://${site.hostnames[0]}/`,
		}),
	});
	expect(viewed.status).toBe(202);
	const path = `/v1/sites/${site.id}/stripe`;
	const connection = await api(stack.origin, path);
	expect(connection.status).toBe(200);
	const secret = newSigningSecret();
	const configured = await api(stack.origin, `${path}/test`, {
		method: "PUT",
		body: JSON.stringify({
			endpoint_id: "we_RefundFlow",
			event_types: (await connection.json()).event_types,
			signing_secret: secret,
		}),
	});
	expect(configured.status).toBe(200);
	// The provider reports a partial refund before the payment arrives.
	const paymentIntent = "pi_RefundFlow";
	const body = serializeEvent(
		fakeEvent({
			type: "refund.created",
			object: fakeRefund({
				paymentIntent,
				amount: 1000,
				created: "2026-11-20T12:00:00Z",
			}),
		}),
	);
	const received = await deliver(
		`${stack.origin}/v1/integrations/stripe/${site.id}`,
		body,
		signatureHeader(body, [secret], { at: new Date(), sandbox: true }),
	);
	expect(received.status).toBe(200);
	expect(await received.json()).toEqual({ result: "held" });
	const held = page.getByTestId("held-money");
	await page.goto(revenueUrl(stack, site, RANGE_QUERY));
	await expect(held).toHaveCount(0);
	await page.goto(revenueUrl(stack, site, `${RANGE_QUERY}&mode=test`));
	await expect(page.getByTestId("test-money")).toBeVisible();
	await expect(held).toContainText(
		/1 on hold sitewide.*Oldest received (just now|\d+ minutes? ago)/,
	);
	await expect(page.getByText("No money yet")).toHaveCount(0);
	await page
		.getByRole("button", { name: "About refunds and disputes on hold" })
		.click();
	await expect(page.getByRole("tooltip")).toContainText("Payment missing (1)");
	await page.keyboard.press("Escape");
	await expect(page.getByTestId("total-net-revenue")).toHaveCount(0);
	await screenshots(page, "revenue-held-refund");

	const paid = await api(stack.origin, "/v1/revenue", {
		method: "POST",
		body: JSON.stringify({
			site: site.site_key,
			provider: "stripe",
			provider_object_id: paymentIntent,
			type: "payment",
			occurred_at: "2026-11-20T11:00:00Z",
			amount_minor: 2000,
			amount_with_tax_minor: 2400,
			currency: "EUR",
			livemode: false,
		}),
	});
	expect(paid.status).toBe(200);
	await page.reload();
	await expect(held).toHaveCount(0);
	const table = page.getByRole("table", { name: "Recent money" });
	await expect(table.getByText("-EUR 8.33")).toBeVisible();
	await expect(
		table.getByRole("cell", { name: /-EUR 8\.33.*Estimated/ }),
	).toBeVisible();
	await expect(table.getByText("Estimated")).toHaveCount(1);
	await expectWholeAmounts(page, 390);
	await expectWholeAmounts(page, 1280);
	await page.getByRole("button", { name: "About Recent money" }).click();
	await expect(page.getByRole("tooltip")).toContainText("before tax");
	await page.keyboard.press("Escape");
	await screenshots(page, "revenue-estimated-refund");
});

test("time to first purchase shows the observed distribution for live buyers only", async ({
	page,
	stack,
	screenshots,
}) => {
	const site = await moneySite(stack.origin);
	await page.goto(revenueUrl(stack, site, RANGE_QUERY));
	const card = page.locator('[data-card="purchase-time"]');
	await expect(
		card.getByRole("heading", { name: "Time to first purchase" }),
	).toBeVisible();
	const response = await api(
		stack.origin,
		`/v1/sites/${site.id}/query/purchase-time`,
		{
			method: "POST",
			body: JSON.stringify({ range: WINDOW }),
		},
	);
	expect(response.status).toBe(200);
	const report = await response.json();
	expect(report.eligible).toBeGreaterThan(0);
	await expect(card).toContainText(
		`${count(report.eligible)} of ${count(report.buyers)}`,
	);
	await expect(card.locator("dd")).toHaveText([
		count(report.buckets.under_hour),
		count(report.buckets.hour_to_day),
		count(report.buckets.day_to_week),
		count(report.buckets.week_or_more),
	]);
	await card
		.getByRole("button", { name: "About Time to first purchase" })
		.click();
	await expect(page.getByRole("tooltip")).toContainText("earliest retained");
	await page.keyboard.press("Escape");
	await expect(page.getByRole("tooltip")).toBeHidden();
	await screenshots(page, "revenue-purchase-time");
	await page.goto(revenueUrl(stack, site, `${RANGE_QUERY}&mode=test`));
	await expect(card).toHaveCount(0);
});
