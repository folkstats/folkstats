// The Overview (#33). The flow reads the busiest demo site over a fixed
// stretch of days inside the seeded window, so no number depends on today's
// date. Every headline number is held against two other sources. The API's
// totals for the same range, which the flow asks for itself, and the demo
// generator's own count for the seed and end date of the stack, worked out
// without the query engine (see demo-counts.mjs). Sessions, page views,
// visitors, the bounce rate and the mean duration are all countable from the
// generator. Nothing on this page is left to the API alone.
import { demoCounts } from "./demo-counts.mjs";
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

const FROM = "2026-11-10";
const TO = "2026-11-23";
const BEFORE_FROM = "2026-10-27";
const BEFORE_TO = "2026-11-09";
const EMPTY_FROM = "2026-01-05";
const EMPTY_TO = "2026-01-18";

const post = async (origin, id, kind, body) => {
	const res = await fetch(`${origin}/v1/sites/${id}/query/${kind}`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(200);
	return res.json();
};

/** The text the page prints for each number. */
const count = (n) => n.toLocaleString("en-US");
const percent = (rate) => `${Math.round(rate * 100)}%`;
const duration = (seconds) => {
	const whole = Math.round(seconds);
	if (whole < 60) return `${whole}s`;
	const m = Math.floor(whole / 60);
	if (m < 60) return `${m}m ${whole % 60}s`;
	return `${Math.floor(m / 60)}h ${m % 60}m`;
};
const SHOWN = {
	visitors: count,
	sessions: count,
	pageviews: count,
	bounce_rate: percent,
	avg_session_duration: duration,
};

async function demoSites(origin) {
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	return list.sites.filter((s) => s.demo);
}

/** The demo site with the most visitors in the range, and the one that never had an event. */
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
	return { busiest, never, silent };
}

/**
 * The seeded events are days old, so every demo site is stale under the
 * default limit of two days. The main flow gives the busiest site the longest
 * limit, as the freshness flow does, so its screenshots show a healthy site.
 * It is a setting and no event.
 */
async function allowOldData(origin, site) {
	const res = await fetch(`${origin}/v1/sites/${site.id}`, {
		method: "PATCH",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ settings: { stale_after_minutes: 43_200 } }),
	});
	expect(res.status).toBe(200);
}

const overview = (stack, site, extra = "") =>
	`${stack.origin}/s/${site.slug}?from=${FROM}&to=${TO}${extra}`;

test("Overview opens the founder brief directly and keeps every metric in one chart", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = (await demoSites(stack.origin)).find(
		(s) => s.slug === "demo-willow-signal",
	);
	const range = { from: FROM, to: TO };
	const totals = await post(stack.origin, site.id, "totals", {
		range,
		metrics: ["visitors"],
		compare: true,
	});
	const revenue = await post(stack.origin, site.id, "revenue/totals", {
		range,
		mode: "live",
		touch: "first",
		filters: [],
	});
	const base = revenue.currencies.find(
		(entry) => entry.currency === revenue.base_currency,
	);
	const amount = (
		base.net_revenue /
		10 ** base.minor_unit_digits
	).toLocaleString("en-US", {
		minimumFractionDigits: base.minor_unit_digits,
		maximumFractionDigits: base.minor_unit_digits,
	});
	await page.goto(overview(stack, site));
	const brief = page.getByRole("region", { name: "Founder brief" });
	await expect(brief).toBeVisible();
	await expect(brief).not.toContainText(/first touch|payment dates/i);
	await expect(brief.getByRole("heading", { level: 2 }).first()).toHaveCSS(
		"font-family",
		/Montserrat/,
	);
	await expect(page.locator("body")).toHaveCSS("font-family", /Google Sans/);
	const loadedFonts = await page.evaluate(async () => {
		await document.fonts.ready;
		return Array.from(document.fonts)
			.filter((face) => face.status === "loaded")
			.map((face) => face.family.replace(/["']/g, ""));
	});
	expect(loadedFonts).toEqual(
		expect.arrayContaining(["Montserrat", "Google Sans"]),
	);
	await expect(brief.getByText("Founder brief", { exact: true })).toHaveCount(
		0,
	);
	await expect(brief).toContainText("was busiest with");
	await expect(brief).not.toContainText(
		`Compared with ${BEFORE_FROM} to ${BEFORE_TO}`,
	);
	await expect(
		page.getByRole("link", { name: "Overview", exact: true }),
	).toHaveAttribute("aria-current", "page");
	await expect(
		page.getByRole("navigation", { name: "Overview views" }),
	).toHaveCount(0);
	await expect(
		page.getByRole("link", { name: /Daily pulse|Detailed view|Founder brief/ }),
	).toHaveCount(0);
	await expect(
		brief.getByRole("img", { name: "Visitors by country" }),
	).toHaveCount(0);
	await expect(brief).not.toContainText("No countries recorded");
	await expect(brief.getByTestId("headline-visitors")).toHaveText(
		count(totals.metrics.visitors),
	);
	await expect(brief.getByTestId("headline-net")).toContainText(amount);
	await expect(brief).not.toContainText("Net revenue was");
	await expect(brief).toContainText(`Net revenue (${base.currency})`);
	for (const metric of Object.keys(SHOWN))
		await expect(brief.getByTestId(`headline-${metric}`)).toHaveCount(1);
	const table = brief.getByRole("table", { name: "Traffic and value" });
	await expect(table.locator("tbody tr")).toHaveCount(14);
	await expect(table).toContainText("Net revenue");
	const netHelp = brief.getByRole("button", {
		name: "About net revenue",
		exact: true,
	});
	await netHelp.focus();
	await expect(page.getByRole("tooltip")).toHaveText(
		"Payments and renewals, less refunds and disputes, plus reversals.",
	);
	await netHelp.press("Escape");
	await expect(
		brief.getByRole("link", { name: "Explore details" }),
	).toHaveCount(0);
	const details = page.locator("#report-details");
	await expect(
		details.getByRole("heading", { name: "Channel performance" }),
	).toBeVisible();
	await expect(
		page.locator('[data-card="sources"],[data-card="pages"]'),
	).toHaveCount(0);
	await expect(
		details.getByRole("heading", { name: "Revenue attribution" }),
	).toBeVisible();
	await expect(details).toContainText("Credited to visits");
	await expect(details).toContainText("Unexplained");
	await expect(details).not.toContainText(
		/first touch|payment dates?|payments can relate to earlier visits/i,
	);
	const attribution = await post(stack.origin, site.id, "revenue/breakdown", {
		range,
		mode: "live",
		touch: "first",
		filters: [],
		dimension: "channel",
	});
	for (const [label, rows] of [
		["Credited to visits", attribution.rows],
		["Unexplained", attribution.unexplained],
	]) {
		const net = rows.reduce(
			(sum, r) =>
				sum +
				(r.currencies.find((m) => m.currency === base.currency)?.net_revenue ??
					0),
			0,
		);
		const decimal = (net / 10 ** base.minor_unit_digits).toFixed(
			base.minor_unit_digits,
		);
		await expect(
			details
				.getByText(label, { exact: true })
				.first()
				.locator("..")
				.locator("strong"),
		).toHaveText(base.currency + " " + decimal);
	}
	await expect(details.getByTestId("contribution")).toBeVisible();
	await expect(
		brief.getByRole("region", { name: "Country coverage" }),
	).toContainText(
		`No country lookup for ${count(totals.metrics.visitors)} visitors.`,
	);
	const lookup = brief.getByRole("button", { name: "About country lookup" });
	await lookup.focus();
	await expect(page.getByRole("tooltip")).toContainText("Older sessions keep");
	await lookup.press("Escape");
	await expect(page.getByRole("tooltip")).toHaveCount(0);
	await expect(details).not.toContainText("No country codes");
	await expect(details.locator("[aria-controls=report-panel]")).toHaveCount(0);
	await details.scrollIntoViewIfNeeded();
	await expect(details).toBeInViewport();
	await page.goto(overview(stack, site));
	await screenshots(page, "founder-overview");
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	).toBe(true);
	for (const [label, key] of [
		["Sessions", "sessions"],
		["Bounce rate", "bounce_rate"],
		["Session duration", "avg_session_duration"],
		["Visitors", "visitors"],
	]) {
		await brief.getByRole("link", { name: new RegExp(`^${label}\\b`) }).click();
		await expect(page).toHaveURL(new RegExp(`metric=${key}`));
		await expect(table.locator("thead th").nth(1)).toHaveText(label);
		await expect(
			table.locator("tbody tr").first().locator("td").first(),
		).toHaveText(/^\d/);
	}
	await brief.getByRole("button", { name: "Prior period" }).click();
	await expect(table).toContainText("Prior visitors");
	for (const view of ["pulse", "founder"]) {
		await page.goto(
			overview(stack, site, `&view=${view}&filter=page_path%3Aeq%3A%2F`),
		);
		await expect(brief).toBeVisible();
		await expect(table).toContainText("Page views");
		await expect(table).not.toContainText("Net revenue");
		await expect(
			brief.getByRole("link", { name: "Page views" }),
		).not.toHaveAttribute("href", /view=/);
	}
	watch.expectClean(expect);
});

/** The five traffic metrics in the combined report, as text. */
async function headline(page) {
	const out = {};
	for (const key of Object.keys(SHOWN)) {
		out[key] = (await page.getByTestId(`headline-${key}`).textContent()).trim();
	}
	return out;
}

test("Overview shows the domain and one date menu with extra controls under Advanced", async ({
	page,
	stack,
}) => {
	const site = (await demoSites(stack.origin)).find(
		(s) => s.slug === "demo-willow-signal",
	);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(overview(stack, site, "&metric=pageviews"), {
		waitUntil: "networkidle",
	});
	const title = page.getByRole("heading", { level: 1 });
	await expect(title).toContainText(site.hostnames[0]);
	await expect(title.locator(".sr-only")).toContainText(site.name);
	const range = page.getByRole("button", { name: "Date range", exact: true });
	const presets = page.getByRole("navigation", { name: "Date range" });
	await expect(range).toContainText(`${FROM} to ${TO}`);
	// At a regular phone width both choices fit on one line, even with exact dates.
	expect((await range.boundingBox()).y).toBe(
		(await advanced(page).boundingBox()).y,
	);
	await expect(presets).toBeHidden();
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("advanced-count")).toBeHidden();
	await expect(
		page.getByRole("navigation", { name: "Data source" }),
	).toBeHidden();
	await expect(page.getByRole("group", { name: "Traffic kinds" })).toBeHidden();
	await range.press("Enter");
	await expect(presets.getByRole("link")).toHaveCount(5);
	await page.keyboard.press("Escape");
	await expect(presets).toBeHidden();
	await range.click();
	await presets.getByRole("link", { name: "Last 30 days" }).click();
	await expect(page).toHaveURL(/range=30d/);
	await expect(page).toHaveURL(/metric=pageviews/);
	await expect(page).not.toHaveURL(/[?&](from|to)=/);
	await expect(range).toContainText("Last 30 days");
	await expect(presets).toBeHidden();
	await advanced(page).press("Enter");
	await expect(
		page.getByRole("navigation", { name: "Data source" }),
	).toBeVisible();
	await expect(
		page.getByRole("group", { name: "Traffic kinds" }),
	).toBeVisible();
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	).toBe(true);
});

test.describe("Touch inspection of Overview (#664)", () => {
	test.use({ hasTouch: true, isMobile: true });

	test("first and repeated taps select the day under the finger", async ({
		page,
		stack,
	}) => {
		const url = `${stack.origin}/s/demo-willow-signal?from=2026-11-02&to=2026-11-29`;
		const chart = page.locator('[data-card="chart"]');
		const plot = chart.getByRole("slider", { name: "Inspect chart" });
		const tooltip = chart.locator('[data-slot="chart-tooltip"]');
		const rows = chart
			.getByRole("table", { name: "Traffic and value" })
			.locator("tbody tr");
		async function tap(index) {
			await expect(rows).toHaveCount(28);
			const headers = await chart.locator("thead th").allTextContents();
			const cells = await rows.nth(index).locator("th, td").allTextContents();
			const text = cells
				.map((value, i) => (i ? `${headers[i]} ${value}` : value))
				.join(" · ");
			await plot.scrollIntoViewIfNeeded();
			const { width, height } = await plot.boundingBox();
			const x = ((index + 0.5) * width) / 28;
			await plot.tap({ position: { x, y: height / 2 } });
			await expect(plot).toHaveAttribute("aria-valuenow", String(index));
			await expect(plot).toHaveAttribute("aria-valuetext", text);
			await expect(tooltip).toHaveText(text);
			const cursor = plot.locator('[data-slot="chart-cursor"]');
			expect(
				Math.abs(Number(await cursor.getAttribute("x1")) - x),
			).toBeLessThan(1);
		}
		for (const width of [320, 390]) {
			await page.setViewportSize({ width, height: 844 });
			await page.goto(url, { waitUntil: "networkidle" });
			await tap(2);
			await tap(13);
			await tap(23);
			await page.keyboard.press("Escape");
			await expect(tooltip).toBeHidden();
			await page.goto(`${url}&metric=pageviews&filter=channel%3Aeq%3Asearch`, {
				waitUntil: "networkidle",
			});
			await chart.getByRole("button", { name: "Prior period" }).tap();
			await expect(chart.locator("thead th")).toHaveCount(4);
			await tap(13);
			await tap(2);
		}
	});
});

test("Overview comparison can be turned off and on without losing dates or filters", async ({
	page,
	stack,
}) => {
	const { busiest } = await pickSites(stack.origin);
	const filter = "channel:eq:search";
	await page.goto(
		overview(stack, busiest, `&compare=0&filter=${encodeURIComponent(filter)}`),
		{ waitUntil: "networkidle" },
	);
	const change = page.getByTestId("change-visitors");
	const current = page.getByTestId("headline-visitors");
	const range = page.getByTestId("range-label");
	const chart = page.locator('[data-card="chart"]');
	const toggle = page.getByRole("switch", {
		name: "Compare with previous period",
		exact: true,
	});
	const headers = chart.locator("thead th");
	await expect(current).toBeVisible();
	const visitors = await current.textContent();
	const checkView = async () => {
		const params = new URL(page.url()).searchParams;
		expect(params.get("from")).toBe(FROM);
		expect(params.get("to")).toBe(TO);
		expect(params.getAll("filter")).toEqual([filter]);
		await expect(current).toHaveText(visitors);
	};
	await expect(change).toHaveCount(0);
	await expect(range).toContainText(`${FROM} to ${TO}`);
	await expect(range).not.toContainText(BEFORE_FROM);
	await expect(chart).not.toContainText(/period before/i);
	await expect(headers).toHaveCount(3);
	await expect(chart.locator("details")).toHaveCount(0);
	const plot = chart.getByRole("slider", { name: "Inspect chart" });
	await plot.focus();
	await plot.press("Home");
	await expect(plot).toBeFocused();
	const tooltip = chart.locator('[data-slot="chart-tooltip"]');
	await expect(tooltip).toContainText(FROM);
	await page.keyboard.press("ArrowRight");
	await expect(tooltip).toContainText("2026-11-11");
	await page.keyboard.press("End");
	await expect(tooltip).toContainText(TO);
	await page.keyboard.press("ArrowLeft");
	await expect(tooltip).toContainText("2026-11-22");
	await page.keyboard.press("Escape");
	await expect(tooltip).toBeHidden();
	await plot.hover({ position: { x: 4, y: 40 } });
	await expect(tooltip).toContainText(FROM);
	await page.mouse.move(0, 0);
	await expect(tooltip).toBeHidden();
	await page.keyboard.press("Tab");
	await expect(chart.locator(".sr-only:focus-within")).toHaveCount(0);
	const table = chart.getByRole("table", { name: "Traffic and value" });
	await expect(table).toHaveCount(1);
	const wrapper = table.locator("..");
	await expect(wrapper).toHaveCSS("position", "absolute");
	await expect(wrapper).toHaveCSS("overflow", "hidden");
	await expect(wrapper).toHaveCSS("height", "1px");
	await showAdvanced(page);
	await expect(toggle).not.toBeChecked();
	await toggle.press("Enter");
	await expect(page).toHaveURL(/[?&]compare=1(?:&|$)/);
	await expect(change).toBeVisible();
	await expect(range).toContainText(`${BEFORE_FROM} to ${BEFORE_TO}`);
	await chart.getByRole("button", { name: "Prior period" }).click();
	await expect(headers).toHaveCount(4);
	await checkView();
	await page.reload({ waitUntil: "networkidle" });
	await expect(change).toBeVisible();
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await showAdvanced(page);
	await expect(toggle).toBeChecked();
	await toggle.click();
	await expect(page).toHaveURL(/[?&]compare=0/);
	await expect(change).toHaveCount(0);
	await expect(headers).toHaveCount(3);
	await expect(page.getByTestId("advanced-count")).toHaveText("2");
	await checkView();
});

test("the overview shows the numbers the API and the generator say, follows a filter and keeps its view in the address", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	expect(busiest.visitors).toBeGreaterThan(100);
	await allowOldData(stack.origin, busiest);

	// The numbers, from the API and from the generator.
	const api = await post(stack.origin, busiest.id, "totals", {
		range: { from: FROM, to: TO },
		metrics: Object.keys(SHOWN),
		compare: true,
	});
	expect(api.comparison.range.from_date).toBe(BEFORE_FROM);
	expect(api.comparison.range.to_date).toBe(BEFORE_TO);
	const generated = demoCounts({ slug: busiest.slug, from: FROM, to: TO });
	for (const key of ["visitors", "sessions", "pageviews"]) {
		expect(api.metrics[key], `the API and the generator on ${key}`).toBe(
			generated[key],
		);
	}
	expect(api.metrics.bounce_rate).toBeCloseTo(generated.bounce_rate, 9);
	expect(api.metrics.avg_session_duration).toBeCloseTo(
		generated.avg_session_duration,
		6,
	);

	await page.goto(overview(stack, busiest, "&compare=1"));
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		busiest.name,
	);
	const shown = await headline(page);
	for (const [key, format] of Object.entries(SHOWN)) {
		expect(shown[key], key).toBe(format(api.metrics[key]));
		expect(shown[key], `${key} against the generator`).toBe(
			format(generated[key]),
		);
	}
	await expect(page.getByTestId("range-label")).toContainText(
		`${FROM} to ${TO}`,
	);
	await expect(page.getByTestId("range-label")).toContainText(
		`${BEFORE_FROM} to ${BEFORE_TO}`,
	);

	// Each change is against the period before, in words.
	for (const key of Object.keys(SHOWN)) {
		const now = api.metrics[key];
		const was = api.comparison.metrics[key];
		const comparison = page.getByTestId(`change-${key}`);
		const change = (await comparison.locator(".sr-only").textContent()).trim();
		expect(change).toMatch(/ on the period before$/);
		const visible = comparison.locator('span[aria-hidden="true"]');
		await expect(visible.locator("svg")).toBeVisible();
		await expect(visible).toHaveText(
			change.replace(/ on the period before$/, "").replace(/^(Up|Down) /, ""),
		);
		if (now === was) expect(change).toMatch(/No change/);
		else expect(change).toMatch(now > was ? /^Up / : /^Down /);
	}
	const visitorsChange = await page
		.getByTestId("change-visitors")
		.textContent();
	const visitorsMove = Math.round(
		(Math.abs(api.metrics.visitors - api.comparison.metrics.visitors) /
			api.comparison.metrics.visitors) *
			100,
	);
	expect(visitorsChange).toContain(`${visitorsMove}%`);

	await expect(page.getByTestId("live")).toHaveCount(0);
	await expect(page.locator("[data-freshness]")).toHaveCount(0);
	// No devices card exists yet.
	await expect(page.getByRole("heading", { name: /device/i })).toHaveCount(0);

	// The chart, with its table of the same numbers.
	const series = await post(stack.origin, busiest.id, "timeseries", {
		range: { from: FROM, to: TO },
		metrics: ["visitors"],
		compare: true,
	});
	const chart = page.locator('[data-card="chart"]');
	// The chart is drawn in the browser, after the page has loaded.
	await expect(chart.getByTestId("overview-plot")).toBeVisible();
	await expect(
		page
			.getByRole("region", { name: "Founder brief" })
			.getByRole("heading", { level: 2, name: /visitors?/i }),
	).toBeVisible();
	await chart.getByRole("button", { name: "Prior period" }).click();
	await expect(chart.getByRole("table")).toContainText("Prior visitors");
	await expect(chart.locator("summary")).toHaveCount(0);
	await expect(chart.getByRole("table")).toHaveCount(1);
	await expect(chart.getByText("Show as a table")).toHaveCount(0);
	await expect(
		chart.getByRole("table").locator("button, a, [tabindex]"),
	).toHaveCount(0);
	const cells = async () =>
		(await chart.locator("tbody tr").allTextContents()).map((row) =>
			row.trim(),
		);
	let rows = await cells();
	expect(rows).toHaveLength(series.points.length);
	expect(rows[0]).toContain(series.points[0].label);
	expect(rows[0]).toContain(count(series.points[0].metrics.visitors));
	expect(rows[0]).toContain(
		count(series.comparison.points[0].metrics.visitors),
	);
	await screenshots(page, "overview");

	// Switch the metric. A link, and the address holds it.
	await chart.getByRole("link", { name: "Page views" }).click();
	await expect(page).toHaveURL(/metric=pageviews/);
	await expect(page).toHaveURL(new RegExp(`from=${FROM}`));
	const views = await post(stack.origin, busiest.id, "timeseries", {
		range: { from: FROM, to: TO },
		metrics: ["pageviews"],
		compare: true,
	});
	await expect(chart.locator("summary")).toHaveCount(0);
	await expect(chart.getByRole("table")).toHaveCount(1);
	rows = await cells();
	expect(rows[0]).toContain(count(views.points[0].metrics.pageviews));
	await chart.getByRole("link", { name: "Visitors" }).click();
	await expect(page).toHaveURL(/metric=visitors/);

	// Explicit detail links still carry the metric and expose the raw tables.
	await page.getByRole("link", { name: "Source and page details" }).click();
	await expect(page).toHaveURL(/sources=channel/);
	// The tabs of a card are links and the address holds them too.
	const sources = page.locator('[data-card="sources"]');
	const pages = page.locator('[data-card="pages"]');
	await expect(
		sources.getByRole("link", { name: "Channel", exact: true }),
	).toHaveAttribute("aria-current", "true");
	await sources.getByRole("link", { name: "Campaign", exact: true }).click();
	await expect(page).toHaveURL(/sources=campaign/);
	await sources.getByRole("link", { name: "Channel", exact: true }).click();
	await expect(page).toHaveURL(/sources=channel/);
	await pages.getByRole("link", { name: "Entry", exact: true }).click();
	await expect(page).toHaveURL(/pages=entry/);
	await pages.getByRole("link", { name: "Top", exact: true }).click();
	await expect(page).toHaveURL(/pages=top/);

	// A source row adds a filter. The channel `search` is a name from the
	// tool's own rules, which every demo site has.
	const rowsOf = async () =>
		post(stack.origin, busiest.id, "breakdown", {
			range: { from: FROM, to: TO },
			metrics: ["visitors"],
			dimension: "channel",
		});
	const channels = await rowsOf();
	const target = channels.rows.find((row) => row.value === "search");
	expect(target).toBeTruthy();
	await sources.getByRole("link", { name: /^search\b/ }).click();
	await expect(page).toHaveURL(/filter=channel%3Aeq%3Asearch/);
	const chip = page.getByRole("list", { name: "Filters" });
	await expect(page.getByTestId("advanced-count")).toHaveText("1");
	await expect(chip).toBeVisible();
	await expect(chip).toContainText("search");
	await showAdvanced(page);
	await expect(chip).toHaveCount(1);
	const filtered = await post(stack.origin, busiest.id, "totals", {
		range: { from: FROM, to: TO },
		metrics: Object.keys(SHOWN),
		filters: [{ dimension: "channel", operator: "eq", value: "search" }],
		compare: true,
	});
	const generatedFiltered = demoCounts({
		slug: busiest.slug,
		from: FROM,
		to: TO,
		filter: { dimension: "channel", value: "search" },
	});
	for (const key of ["visitors", "sessions", "pageviews"]) {
		expect(filtered.metrics[key]).toBe(generatedFiltered[key]);
	}
	const after = await headline(page);
	for (const [key, format] of Object.entries(SHOWN)) {
		expect(after[key], `${key} under the filter`).toBe(
			format(filtered.metrics[key]),
		);
	}
	expect(after.visitors).not.toBe(shown.visitors);
	// Every card follows the filter. The pages card holds the same rows the
	// API gives for the same filter, and the sources card shows the one channel.
	const pageRows = await post(stack.origin, busiest.id, "breakdown", {
		range: { from: FROM, to: TO },
		metrics: ["visitors"],
		dimension: "page_path",
		filters: [{ dimension: "channel", operator: "eq", value: "search" }],
		limit: 10,
	});
	await expect(pages.locator('[data-slot="breakdown-row"]')).toHaveCount(
		pageRows.rows.length,
	);
	await expect(
		pages.locator('[data-slot="breakdown-row"]').first(),
	).toContainText(count(pageRows.rows[0].metrics.visitors));
	await expect(sources.locator('[data-slot="breakdown-row"]')).toHaveCount(1);
	await screenshots(page, "overview-filtered");

	// A reload gives the same view.
	const address = page.url();
	await page.reload();
	await expect(page).toHaveURL(address);
	expect(await headline(page)).toEqual(after);
	await expect(page.getByTestId("advanced-count")).toBeVisible();
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByRole("list", { name: "Filters" })).toContainText(
		"search",
	);

	// The chip removes its filter, and the numbers come back.
	await page.getByRole("link", { name: /^Remove the filter/ }).press("Enter");
	await expect(page).not.toHaveURL(/filter=/);
	expect(await headline(page)).toEqual(shown);
	watch.expectClean(expect);
});

for (const touch of [false, true]) {
	test.describe(`Overview on a narrow ${touch ? "phone" : "desktop"} (#665)`, () => {
		test.use({ hasTouch: touch, isMobile: touch });
		test("comparison fits the viewport and leaves its button clear", async ({
			page,
			stack,
		}) => {
			const url = `${stack.origin}/s/demo-willow-signal?from=2026-11-02&to=2026-11-29&metric=pageviews`;
			const chart = page.locator('[data-card="chart"]');
			const toggle = chart.getByRole("button", { name: "Prior period" });
			const table = chart.getByRole("table", { name: "Traffic and value" });
			const plot = chart.getByRole("slider");
			const tooltip = chart.locator('[data-slot="chart-tooltip"]');
			for (const width of [320, 390]) {
				await page.setViewportSize({ width, height: 844 });
				await page.goto(url, { waitUntil: "networkidle" });
				for (const [step, prior] of [false, true, false].entries()) {
					if (step > 0) {
						if (touch) await toggle.tap();
						else await toggle.click();
					}
					await expect(toggle).toHaveAttribute("aria-pressed", String(prior));
					await expect(table.locator("tbody tr")).toHaveCount(28);
					await expect(table.getByRole("columnheader")).toHaveCount(
						prior ? 4 : 3,
					);
					await expect(table.getByRole("cell")).toHaveCount(
						28 * (prior ? 3 : 2),
					);
					await expect(chart.locator("path[stroke-dasharray]")).toHaveCount(
						prior ? 1 : 0,
					);
					await plot.press("Home");
					await expect(tooltip).toBeVisible();
					const headers = await table.locator("thead th").allTextContents();
					const values = await table
						.locator("tbody tr")
						.first()
						.locator("th, td")
						.allTextContents();
					const reading = values
						.map((value, i) => (i ? `${headers[i]} ${value}` : value))
						.join(" · ");
					await expect(tooltip).toHaveText(reading);
					await expect(plot).toHaveAttribute("aria-valuetext", reading);
					const tip = await tooltip.boundingBox();
					const button = await toggle.boundingBox();
					expect.soft(tip.y).toBeGreaterThanOrEqual(button.y + button.height);
					await page.mouse.wheel(250, 0);
					const viewport = await page.evaluate(async () => {
						// Wheel input returns before Chromium applies the scroll.
						await new Promise((done) =>
							requestAnimationFrame(() => requestAnimationFrame(done)),
						);
						const root = document.documentElement;
						return [
							root.scrollWidth,
							root.clientWidth,
							visualViewport.width,
							window.scrollX,
							visualViewport.offsetLeft,
						];
					});
					expect.soft(viewport).toEqual([width, width, width, 0, 0]);
					await plot.press("Escape");
				}
			}
		});
	});
}

test("a filter on a page leaves out the numbers it cannot ask for, and says why", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	await page.goto(
		overview(
			stack,
			busiest,
			`&metric=bounce_rate&filter=${encodeURIComponent("page_path:eq:/")}`,
		),
	);
	await expect(page.getByTestId("overview-plot")).toBeVisible();
	await expect(
		page
			.getByRole("table", { name: "Traffic and value" })
			.locator("thead th")
			.nth(1),
	).toHaveText("Visitors");
	// A page filter counts events. Sessions and what follows from them are
	// counted over sessions, which the API refuses to combine with it.
	for (const key of ["sessions", "bounce_rate", "avg_session_duration"]) {
		const cell = page.getByTestId(`headline-${key}`);
		await expect(cell).toHaveText("–");
	}
	const reasonText = page.getByText(/^Not shown with a page filter/);
	await expect(reasonText).toHaveCount(1);
	await expect(reasonText).toBeVisible();
	const api = await post(stack.origin, busiest.id, "totals", {
		range: { from: FROM, to: TO },
		metrics: ["visitors", "pageviews"],
		filters: [{ dimension: "page_path", operator: "eq", value: "/" }],
	});
	await expect(page.getByTestId("headline-visitors")).toHaveText(
		count(api.metrics.visitors),
	);
	await expect(page.getByTestId("headline-pageviews")).toHaveText(
		count(api.metrics.pageviews),
	);
	// Revenue cannot take a page filter. Require its specific explanation
	// and recovery action while still catching failures on any other card.
	const main = page.locator("main");
	const note = main.getByTestId("filters-left-out");
	const reason =
		"Unavailable for Page · Net, customer rate and revenue per visitor";
	await expect(note).toContainText(reason);
	await expect(
		note.getByRole("link", { name: "Remove unsupported filters" }),
	).toBeVisible();
	expect(((await main.textContent()) ?? "").replace(reason, "")).not.toMatch(
		/unavailable|error/i,
	);
	watch.expectClean(expect);
});

test("a range with no data shows the empty state of each card, and not the setup state", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	await page.goto(
		`${stack.origin}/s/${busiest.slug}?from=${EMPTY_FROM}&to=${EMPTY_TO}`,
	);
	await expect(page.getByText("Waiting for the first event")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Set up" })).toHaveCount(0);
	await expect(
		page.locator('[data-card][data-state="empty"]').first(),
	).toBeVisible();
	await expect(page.locator("#report-details")).toHaveCount(0);
	await expect(page.locator('[data-card="chart"]')).toHaveAttribute(
		"data-state",
		"empty",
	);
	await expect(page.getByTestId("headline-visitors")).toHaveCount(0);
	await screenshots(page, "overview-empty");
	watch.expectClean(expect);
});

test("a site that went silent shows its numbers without a status row", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { silent } = await pickSites(stack.origin);
	expect(silent).not.toBeNull();
	await page.goto(
		`${stack.origin}/s/${silent.slug}?from=2026-11-01&to=2026-11-10`,
	);
	await expect(page.locator("[data-freshness]")).toHaveCount(0);
	await expect(page.getByTestId("headline-visitors")).toBeVisible();
	await screenshots(page, "overview-stale");
	watch.expectClean(expect);
});

test("a site that never received an event shows the setup state once, and no card and no zero", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { never } = await pickSites(stack.origin);
	await page.goto(`${stack.origin}/s/${never.slug}`);
	await expect(page.locator("[data-freshness]")).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Set up" })).toBeVisible();
	await expect(page.getByText(/Add the tracker script/)).toBeVisible();
	for (const name of [
		"Visitors",
		"Sessions",
		"Over time",
		"Sources",
		"Pages",
	]) {
		await expect(page.getByRole("heading", { name, exact: true })).toHaveCount(
			0,
		);
	}
	await expect(page.getByTestId("live")).toHaveCount(0);
	await expect(page.locator("main")).not.toContainText(/(^|\s)0(\s|$)/);
	await screenshots(page, "overview-never");
	watch.expectClean(expect);
});

test("text from visitors is on the page as text, with no policy violation and no script run", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const sites = await demoSites(stack.origin);
	const WINDOW = { from: "2026-09-02", to: "2026-11-30" };
	// Where each kind of hostile text sits in the seeded data, found through
	// the API. Each is the script tag class, which no rule would let run.
	const find = async (dimension) => {
		for (const site of sites) {
			const res = await post(stack.origin, site.id, "breakdown", {
				range: WINDOW,
				metrics: ["visitors"],
				dimension,
				filters: [{ dimension, operator: "contains", value: "<script>" }],
				limit: 1,
			});
			if (res.rows.length > 0) return { site, value: res.rows[0].value };
		}
		throw new Error(`No hostile ${dimension} in the seeded data`);
	};
	const cases = [
		["referrer_host", "sources=source", "sources"],
		["utm_campaign", "sources=campaign", "sources"],
		["page_path", "pages=top", "pages"],
	];
	for (const [dimension, tab, card] of cases) {
		const { site, value } = await find(dimension);
		expect(value).toContain("<script>");
		const filter = encodeURIComponent(`${dimension}:eq:${value}`);
		await page.goto(
			`${stack.origin}/s/${site.slug}?from=${WINDOW.from}&to=${WINDOW.to}&${tab}&filter=${filter}`,
		);
		// The value is in the chip and in the card, as text.
		await showAdvanced(page);
		await expect(page.getByRole("list", { name: "Filters" })).toContainText(
			value,
		);
		await expect(
			page.locator(`[data-card="${card}"] [data-slot="breakdown-row"]`).first(),
		).toContainText(value);
		expect(await page.locator("main img, main iframe").count()).toBe(0);
		watch.expectClean(expect);
		if (dimension === "page_path") await screenshots(page, "overview-hostile");
		watch.clear();
	}
});

test("marked conversion events count visitors once and first-touch net can come from another visitor", async ({
	page,
	stack,
	screenshots,
}) => {
	const { origin } = stack;
	const write = async (path, body, method = "POST") =>
		fetch(origin + path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const slug = `overview-sales-${Date.now().toString(36)}`;
	const made = await write("/v1/sites", {
		slug,
		settings: { analytics_mode: "extended" },
		name: "Books",
		hostnames: [`${slug}.example`],
		base_currency: "USD",
	});
	expect(made.status).toBe(201);
	const site = await made.json();
	const path = `/v1/sites/${site.id}`;
	const created = await write("/v1/keys", {
		site_id: site.id,
		name: "overview sales",
		scopes: ["revenue"],
	});
	expect(created.status).toBe(201);
	const key = await created.json();
	try {
		const event = async (agent, name) => {
			const res = await fetch(`${origin}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain", "user-agent": agent },
				body: JSON.stringify({
					site: site.site_key,
					url:
						"https://" +
						slug +
						".example/start?utm_source=books&utm_campaign=summer",
					...(name ? { type: "event", name } : { type: "pageview" }),
				}),
			});
			expect(res.status).toBe(202);
		};
		await event("conversion-reader");
		await event("conversion-reader", "signup");
		await event("conversion-reader", "signup");
		await event("paying-reader");
		await event("paying-reader", "read");
		await expect
			.poll(
				async () =>
					(
						await post(origin, site.id, "totals", {
							range: { preset: "7d" },
							metrics: ["events"],
						})
					).metrics.events,
			)
			.toBe(5);
		await page.goto(`${origin}/s/${slug}?range=7d&sources=source`);
		const sources = page.locator('[data-card="sources"]');
		const pages = page.locator('[data-card="pages"]');
		await expect(sources).toContainText("books");
		await expect(sources).not.toContainText("Conversion");
		const plan = await write(
			`${path}/tracking-plan`,
			{
				events: {
					signup: { description: "Joins", conversion: true },
					read: { description: "Reads" },
				},
			},
			"PUT",
		);
		expect(plan.status).toBe(200);
		await page.reload();
		const row = sources
			.locator('[data-slot="breakdown-row"]')
			.filter({ hasText: "books" });
		await expect(row).toContainText("50.0%");
		await expect(row).toContainText("Unavailable");
		await sources.getByRole("button", { name: "About Sources" }).click();
		await expect(page.getByRole("tooltip")).toContainText(
			"Conversion is the share",
		);
		await expect(page.getByRole("tooltip")).toContainText(
			"Net needs a live connection",
		);
		await page.keyboard.press("Escape");
		const ids = (
			await (
				await fetch(`${origin}/api/event?site=${site.site_key}`, {
					headers: { "user-agent": "paying-reader" },
				})
			).json()
		).ids;
		for (const [currency, amount] of [
			["USD", 1234],
			["JPY", 987],
		]) {
			const paid = await fetch(`${origin}/v1/revenue`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${key.key}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					site: site.site_key,
					provider: "flow",
					provider_object_id: `pay_${currency}`,
					type: "payment",
					amount_minor: amount,
					currency,
					livemode: true,
					occurred_at: new Date().toISOString(),
					visitor_id: ids.visitor_id,
					session_id: ids.session_id,
				}),
			});
			expect([200, 201, 202]).toContain(paid.status);
		}
		await page.reload();
		await expect(row).toContainText("USD 12.34");
		await expect(row).toContainText("JPY 987");
		await expect(pages).toContainText("50.0%");
		await expect(pages).toContainText("Unavailable");
		await pages.getByRole("link", { name: "Entry", exact: true }).click();
		await expect(pages).toContainText("USD 12.34");
		await screenshots(page, "overview-conversions");
		await pages.getByRole("link", { name: "Exit", exact: true }).click();
		await expect(pages).toContainText("Unavailable");
		await expect(pages).not.toContainText("USD");
		await row.getByRole("link").click();
		await expect(page).toHaveURL(/filter/);
		await expect(pages).toContainText("50.0%");
		await page.goto(`${origin}/s/${slug}/live`);
		const day = page.getByRole("region", { name: "Today" });
		await expect(day.getByRole("button", { name: /^Signups/ })).toContainText(
			"1",
		);
		await expect(
			day.getByRole("button", { name: /^Signup rate/ }),
		).toBeVisible();
		await expect(
			day.getByRole("button", { name: /^Net revenue/ }),
		).toContainText("$12.34");
		await expect(day).toContainText("Other currencies");
		const help = day.getByRole("button", { name: "About net revenue" });
		await expect(help).toBeVisible();
		await help.focus();
		await expect(page.getByRole("tooltip")).toHaveText(
			"Payments and renewals, less refunds and disputes, plus reversals.",
		);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("tooltip")).toBeHidden();
		await expect(day).not.toContainText(/first touch|payment dates/i);
		await expect(
			day.getByText("Other currencies are shown separately in Revenue."),
		).toBeVisible();
		await page.goto(`${origin}/s/${slug}/acquisition?range=7d`);
		const main = page.locator("main");
		await expect(main).toContainText("Signup rate");
		await expect(main).toContainText("$12.34");
		await main.getByRole("link", { name: "Signups", exact: true }).click();
		await expect(
			main.getByRole("link", { name: /channel, 2 visitors, 1 signup/ }),
		).toContainText("50%");
		await page.goto(`${origin}/s/${slug}/changes?range=7d`);
		await expect(main.getByRole("button", { name: /^Signups/ })).toContainText(
			"1",
		);
		await expect(
			main.getByRole("button", { name: /^Signup rate/ }),
		).toContainText("50%");
		await expect(
			main.getByRole("button", { name: /^Net revenue/ }),
		).toContainText("$12.34");
		await expect(main).toContainText("Other currencies");
		await expect(main).toContainText("Each period needs at least one visitor");
	} finally {
		await fetch(`${origin}/v1/keys/${key.id}`, {
			method: "DELETE",
			headers: auth,
		});
		await write(path, { archived: true }, "PATCH");
	}
});

test("Live maps only the latest rolling country reading and pauses rotation", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	const route = `${stack.origin}/v1/sites/${busiest.id}/query/live?countries=true`;
	await page.route(route, async (intercept) => {
		const response = await intercept.fetch();
		expect(response.status()).toBe(200);
		const body = await response.json();
		expect(body.countries).toEqual([]);
		await intercept.fulfill({
			response,
			json: {
				...body,
				visitors: 1000,
				country_lookup: {
					status: "current",
					month: body.until.slice(0, 7),
					attribution_url: "https://db-ip.com",
				},
				countries: [
					{ country: "US", visitors: 428, recent: 0 },
					{ country: "GB", visitors: 211, recent: 8 },
					{ country: "IN", visitors: 142, recent: 5 },
					{ country: "DE", visitors: 98, recent: 0 },
					{ country: "BR", visitors: 65, recent: 2 },
					{ country: "AU", visitors: 41, recent: 1 },
					{ country: "SE", visitors: 10, recent: 1 },
					{ country: null, visitors: 5, recent: 0 },
				],
			},
		});
	});
	await page.goto(`${stack.origin}/s/${busiest.slug}/live`);
	const globe = page.getByRole("img", { name: "Recent activity by country" });
	await expect(globe).toBeVisible();
	await expect(page.getByTestId("live-count")).toHaveText("1,000");
	const speed = page.getByRole("combobox", { name: "Globe rotation" });
	await expect(speed).toHaveValue("120");
	const frame = () => globe.evaluate((el) => el.toDataURL());
	const first = await frame();
	await expect.poll(async () => (await frame()) !== first).toBe(true);
	await page.screenshot({
		path: "test-results/screens/live-globe-rotation/default.png",
		fullPage: true,
	});
	await page
		.getByRole("button", { name: /Center United States/ })
		.press("Enter");
	await expect(globe).toHaveAttribute("data-rotating", "false");
	await speed.selectOption("0");
	await page.getByRole("button", { name: "Rotate east" }).click();
	await speed.selectOption("240");
	await page.getByRole("button", { name: "Pause updates" }).click();
	await expect(globe).toHaveAttribute("data-rotating", "false");
	await page.getByRole("button", { name: "Resume updates" }).click();
	await expect(page.getByText("Unknown country")).toBeVisible();
	await expect(speed).toHaveValue("240");
	await page.getByRole("button", { name: "All 7 countries" }).click();
	await page.getByRole("button", { name: /Center Sweden/ }).click();
	await expect(globe).toBeInViewport();
	await page.getByRole("button", { name: "Show fewer" }).click();
	await screenshots(page, "live-globe");
	await expect(globe).toHaveAttribute("data-rotating", "false");
	// A resize must leave an opaque ocean even when all motion has stopped.
	await expect
		.poll(() =>
			globe.evaluate(
				(el) =>
					el.getContext("2d").getImageData(el.width / 2, el.height / 2, 1, 1)
						.data[3],
			),
		)
		.toBe(255);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	).toBe(true);
	watch.expectClean(expect);
});

test.describe("Live day", () => {
	test.use({ hasTouch: true });
	test("leaves every hour after 14:00 blank even when comparing", liveDay);
});

async function liveDay({ page, stack, screenshots }) {
	await page.setViewportSize({ width: 1183, height: 930 });
	const watch = await watchPolicy(page);
	const site = (await demoSites(stack.origin)).find(
		(s) => s.slug === "demo-willow-signal",
	);
	const start = Date.parse("2026-12-16T23:00:00Z");
	const iso = (h) => new Date(start + h * 3600000).toISOString();
	const visits = [48, 33, 12, 16, 24, 51, 89, 101, 96, 142, 178, 132, 108, 153];
	const payments = [58, 27, 0, 17, 0, 43, 89, 55, 109, 66, 119, 84, 48, 127];
	const day = (offset) => ({
		from: iso(offset),
		to: iso(offset + 24),
		time_zone: "Europe/Stockholm",
		from_date: iso(offset + 1).slice(0, 10),
		to_date: iso(offset + 1).slice(0, 10),
	});
	await page.route(
		`${stack.origin}/v1/sites/${site.id}/markers?**`,
		async (route) => {
			await route.fulfill({
				json: {
					site_id: site.id,
					time_zone: "Europe/Stockholm",
					from: day(0).from_date,
					to: day(0).to_date,
					markers: [
						{
							occurred_at: iso(8.5),
							day: day(0).from_date,
							label: "Pricing update",
						},
						{
							occurred_at: iso(21),
							day: day(0).from_date,
							label: "Future change",
						},
					],
					next_cursor: null,
				},
			});
		},
	);
	await page.route(
		`${stack.origin}/v1/sites/${site.id}/query/**`,
		async (route) => {
			const request = route.request();
			if (request.method() !== "POST") return route.continue();
			const response = await route.fetch();
			expect(response.status()).toBe(200);
			const actual = await response.json();
			const money = request.url().includes("revenue/");
			const offset =
				request.postDataJSON().range.from === day(-24).from_date ? -24 : 0;
			const sample = (o) => ({
				range: day(o),
				metrics: {
					visitors: o ? 1400 : 1120,
					sessions: 1480,
					pageviews: 2300,
				},
				conversions: { visitors: o ? 75 : 52, rate: o ? 0.0536 : 0.0464 },
				...(actual.points && {
					interval: "hour",
					points: Array.from({ length: 24 }, (_, i) => ({
						start: iso(o + i),
						end: iso(o + i + 1),
						label: `${day(o).from_date}T${String(i).padStart(2, "0")}:00`,
						metrics: {
							visitors: o ? 100 + i : (visits[i] ?? 99999),
							pageviews: 211,
						},
						conversions: { visitors: i, rate: 0.05 },
						...(money && {
							currencies: [
								{
									currency: "USD",
									minor_unit_digits: 2,
									net_revenue: (o ? 45 : (payments[i] ?? 99999)) * 100,
								},
							],
						}),
					})),
				}),
			});
			await route.fulfill({
				response,
				json: {
					...actual,
					...sample(offset),
					freshness: { ...actual.freshness, as_of: iso(14) },
					...(money ? { base_currency: "USD" } : { comparison: sample(-24) }),
				},
			});
		},
	);
	await page.goto(`${stack.origin}/s/${site.slug}/live`);
	const today = page.getByRole("region", { name: "Today" });
	await expect(today).toContainText("14:00");
	await expect(today).toContainText("00:00");
	await expect(today).toContainText("23:59");
	await expect(today).toContainText("1,120");
	await expect(today).toContainText("Net revenue");
	await expect(today).toContainText("$1,080.00");
	await expect(today).toContainText("$842.00");
	await expect(today).toContainText("Pricing update");
	await expect(today).not.toContainText("Future change");
	const table = today.getByRole("table", { name: "Traffic and value" });
	await expect(table.locator("tbody tr")).toHaveCount(14);
	await expect(table).not.toContainText("99,999");
	// The chart and globe resize as the page hydrates. Measure the settled end
	// of the report, including any scrollable space outside the site shell.
	const rail = page.getByRole("complementary", { name: "Site navigation" });
	await expect
		.poll(() =>
			rail.evaluate(async (el) => {
				await document.fonts.ready;
				const root = document.documentElement;
				window.scrollTo(0, root.scrollHeight);
				await new Promise((resolve) => requestAnimationFrame(resolve));
				const rect = el.getBoundingClientRect();
				return Math.max(
					Math.abs(root.scrollHeight - scrollY - innerHeight),
					Math.abs(rect.top),
					Math.abs(rect.bottom - innerHeight),
				);
			}),
		)
		.toBeLessThan(1);
	await page.evaluate(() => window.scrollTo(0, 0));
	await screenshots(page, "live-day");
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	).toBe(true);
	await today.getByRole("button", { name: "Prior period" }).click();
	await expect(table.locator("tbody tr")).toHaveCount(14);
	const plot = today.getByTestId("day-plot");
	const right = await plot.evaluate(
		(el) =>
			Math.max(
				...Array.from(
					el.querySelectorAll("path,rect"),
					(s) => s.getBoundingClientRect().right,
				),
			) - el.getBoundingClientRect().left,
	);
	expect(right / (await plot.boundingBox()).width).toBeCloseTo(14 / 24, 2);
	const inspect = today.getByRole("slider");
	const { width, height } = await inspect.boundingBox();
	await inspect.tap({ position: { x: (width * 3.5) / 24, y: height / 2 } });
	await expect(inspect).toHaveAttribute("aria-valuetext", /^03:00/);
	await inspect.tap({ position: { x: (width * 18) / 24, y: height / 2 } });
	await expect(today.locator('[data-slot="chart-tooltip"]')).toBeHidden();
	await inspect.press("Home");
	await expect(inspect).toHaveAttribute("aria-valuetext", /^00:00/);
	await inspect.press("End");
	await expect(inspect).toHaveAttribute("aria-valuetext", /^13:00/);
	await today.getByRole("button", { name: /^Net revenue/ }).click();
	await expect(
		today.getByRole("button", { name: "About net revenue" }),
	).toBeVisible();
	await expect(table.locator("thead th").nth(1)).toHaveText("Net revenue");
	await expect(table.locator("thead th").nth(2)).toHaveText("Visitors");
	watch.expectClean(expect);
}

test("Live shows a rolling count separately from the selected report", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { busiest } = await pickSites(stack.origin);
	const url = `${stack.origin}/s/${busiest.slug}`;
	await page.goto(`${url}?from=${FROM}&to=${TO}&compare=1`);
	const link = page.getByRole("link", { name: "Live", exact: true });
	await expect(link).toHaveAttribute("href", `/s/${busiest.slug}/live`);
	const read = page.waitForResponse(
		(r) =>
			r.url() ===
			`${stack.origin}/v1/sites/${busiest.id}/query/live?countries=true`,
	);
	await link.click();
	expect((await read).status()).toBe(200);
	await expect(link).toHaveAttribute("aria-current", "page");
	await expect(page.getByTestId("live-count")).toHaveText("0");
	await expect(page.locator("[data-freshness]")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Date range" })).toHaveCount(0);
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		busiest.hostnames[0],
	);
	await expect(page.getByText("Last 5 minutes", { exact: true })).toBeVisible();
	await expect(
		page.getByText("No visitors in the last five minutes."),
	).toHaveCount(0);
	await expect(page.getByRole("region", { name: "Today" })).toContainText(
		"23:59",
	);
	await screenshots(page, "live");
	await page.getByRole("button", { name: "Pause updates" }).press("Enter");
	await expect(page.getByText("Paused", { exact: true })).toBeVisible();
	await expect(page.getByText("Last 5 minutes", { exact: true })).toBeVisible();
	await expect(page.getByTestId("live-count")).toHaveText("0");
	await expect(
		page.getByRole("button", { name: "Resume updates" }),
	).toBeVisible();
	await page.getByRole("button", { name: "Open navigation" }).click();
	await page.getByRole("link", { name: "Overview", exact: true }).click();
	await expect(page.getByRole("button", { name: "Date range" })).toBeVisible();
	watch.expectClean(expect);
});

test("Mobile + Search keeps the question through Funnels and Revenue (#529)", async ({
	page,
	stack,
	screenshots,
}) => {
	const { origin } = stack;
	const write = async (path, body, method = "POST") =>
		fetch(origin + path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const slug = `audience-${Date.now().toString(36)}`;
	const made = await write("/v1/sites", {
		slug,
		settings: { analytics_mode: "extended" },
		name: "Reader",
		hostnames: [`${slug}.example`],
		base_currency: "USD",
	});
	expect(made.status).toBe(201);
	const site = await made.json();
	const path = `/v1/sites/${site.id}`;
	try {
		expect(
			(
				await write(
					`${path}/tracking-plan`,
					{ events: { signup: { description: "Joins", conversion: true } } },
					"PUT",
				)
			).status,
		).toBe(200);
		const mobile =
			"Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36";
		for (const [agent, name] of [
			[mobile, null],
			[mobile, "signup"],
			[mobile, "signup"],
			["desktop-reader", null],
		]) {
			const res = await fetch(`${origin}/api/event`, {
				method: "POST",
				headers: { "content-type": "text/plain", "user-agent": agent },
				body: JSON.stringify({
					site: site.site_key,
					url: `https://${slug}.example/start`,
					referrer: "https://www.google.com/",
					...(name ? { type: "event", name } : { type: "pageview" }),
				}),
			});
			expect(res.status).toBe(202);
		}
		const from = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
		const to = new Date().toISOString().slice(0, 10);
		await expect
			.poll(
				async () =>
					(
						await post(origin, site.id, "totals", {
							range: { from, to },
							metrics: ["events"],
						})
					).metrics.events,
			)
			.toBe(4);
		await page.goto(`${origin}/s/${slug}?from=${from}&to=${to}&compare=0`, {
			waitUntil: "networkidle",
		});
		const details = page.locator("#report-details");
		await expect(details.getByTestId("contribution")).toHaveCount(0);
		await details.getByRole("link", { name: /^Search\b/ }).click();
		await expect(page).toHaveURL(/channel%3Aeq%3Asearch/);
		await expect(page.getByTestId("headline-visitors")).toHaveText("2");
		await showAdvanced(page);
		const device = page.getByRole("combobox", { name: "Device", exact: true });
		await expect(device).toBeVisible();
		await device.selectOption("mobile");
		await page
			.getByRole("link", { name: "Apply filters", exact: true })
			.click();
		await expect(page).toHaveURL(/device%3Aeq%3Amobile/);
		await showAdvanced(page);
		await page
			.getByRole("switch", { name: "Compare with previous period" })
			.click();
		await expect(page).toHaveURL(/compare=1/);
		await page.reload({ waitUntil: "networkidle" });
		await expect(page.getByTestId("headline-visitors")).toHaveText("1");
		const rate = page.getByRole("link", { name: /^Signup rate\b/ });
		await expect(rate).toContainText("100%");
		await rate.click();
		await expect(page).toHaveURL(/metric=goals/);
		await expect(
			page
				.getByRole("table", { name: "Traffic and value" })
				.locator("thead th")
				.nth(1),
		).toHaveText("Signup rate");
		await expect(
			page.getByTestId("overview-plot").locator("circle").first(),
		).toBeVisible();
		await screenshots(page, "mobile-search");
		await page.setViewportSize({ width: 1280, height: 800 });
		await showAdvanced(page);
		await expect(device).toHaveValue("mobile");
		const pages = page.getByRole("navigation", { name: "Pages" });
		function check(filters) {
			const q = new URL(page.url()).searchParams;
			expect(q.getAll("filter")).toEqual(filters);
			expect(q.get("from")).toBe(from);
			expect(q.get("to")).toBe(to);
			expect(q.get("compare")).toBe("1");
		}
		for (const [name, route] of [
			["Funnels", /\/funnels\?/],
			["Revenue", /\/revenue\?/],
		]) {
			await pages.getByRole("link", { name, exact: true }).click();
			await expect(page).toHaveURL(route);
			check(["channel:eq:search", "device:eq:mobile"]);
		}
		const note = page.getByTestId("filters-left-out");
		await expect(note).toContainText("Device");
		await expect(page.getByTestId("revenue-totals")).toHaveCount(0);
		await screenshots(page, "unsupported-device");
		await page.setViewportSize({ width: 1280, height: 800 });
		await note
			.getByRole("link", { name: "Remove unsupported filters" })
			.click();
		await expect(page).not.toHaveURL(/device/);
		check(["channel:eq:search"]);
		await expect(note).toHaveCount(0);
		await pages.getByRole("link", { name: "Search", exact: true }).click();
		await expect(page).toHaveURL(/\/search$/);
		await page.getByRole("button", { name: "About Search scope" }).click();
		await expect(page.getByRole("tooltip")).toContainText(
			"Pacific dates and ignores traffic filters",
		);
		const oversized = new URL(`/s/${slug}?kinds=person`, origin);
		for (let i = 0; i < 10; i++)
			oversized.searchParams.append("filter", `source:neq:${i}`);
		await page.goto(oversized.href, { waitUntil: "networkidle" });
		await expect(
			page.getByRole("alert").filter({ hasText: "Too many filters" }),
		).toBeVisible();
		await page.getByRole("link", { name: "Remove the filter" }).first().click();
		await expect(page.getByTestId("headline-visitors")).toBeVisible();
		oversized.pathname += "/events";
		await page.goto(oversized.href, { waitUntil: "networkidle" });
		await expect(
			page.getByRole("alert").filter({ hasText: "Too many filters" }),
		).toBeVisible();
		await page.getByRole("link", { name: "Remove the filter" }).first().click();
		await expect(
			page.locator("[data-event-row]").filter({ hasText: "signup" }),
		).toBeVisible();
	} finally {
		await write(path, { archived: true }, "PATCH");
	}
});
