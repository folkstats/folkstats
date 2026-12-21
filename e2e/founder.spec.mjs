import { demoCounts } from "./demo-counts.mjs";
import { expect, test } from "./fixtures.mjs";
import { showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";
import { screensDir, THEMES, WIDTHS } from "./screens.mjs";

test.describe("Founder dates", () => {
	test.use({ hasTouch: true, timezoneId: "America/Los_Angeles" });

	test("complete days never mark the rolling preset as current", async ({
		stack,
		page,
	}) => {
		await stack.signIn(page.context());
		const home = `${stack.origin}/s/demo-willow-signal`;
		const filter = "filter=channel%3Aeq%3Asearch";
		const picker = page.getByRole("button", {
			name: "Date range",
			exact: true,
		});
		const menu = page.getByRole("navigation", { name: "Date range" });
		const rolling = menu.getByRole("link", { name: "Last 7 days" });
		const help = page.getByRole("button", { name: "About reporting dates" });
		await page.goto(`${home}?${filter}`);
		await expect(picker).toHaveText("Last 7 days");
		await page
			.getByRole("navigation", { name: "Pages" })
			.getByRole("link", { name: "Acquisition", exact: true })
			.click();
		await expect(page).toHaveURL(`${home}/acquisition?${filter}`);
		await expect(page.getByTestId("range-label")).toContainText("Asia/Tokyo");
		await expect(picker).toHaveText(/^\d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d$/);
		const complete = await picker.textContent();
		const [from, to] = complete.split(" to ");
		const day = (offset) =>
			new Date(Date.parse(to) + offset * 86400000).toISOString().slice(0, 10);
		expect(from).toBe(day(-6));
		await expect(help).toHaveAccessibleDescription(
			`${complete} compared with ${day(-13)} to ${day(-7)}.`,
		);
		for (const theme of THEMES) {
			await page
				.context()
				.addCookies([{ name: "mm_theme", value: theme, url: home }]);
			await page.reload({ waitUntil: "networkidle" });
			for (const [label, size] of Object.entries(WIDTHS)) {
				await page.setViewportSize(size);
				if (label === "desktop") await picker.press("Enter");
				else await picker.tap();
				await expect(rolling).toBeVisible();
				await page.screenshot({
					path: `${screensDir}/founder-dates/${theme}-${label}.png`,
					animations: "disabled",
				});
				await expect(rolling).not.toHaveAttribute("aria-current", "true");
				await expect(menu.locator('[aria-current="true"]')).toHaveText(
					"Last 7 complete days",
				);
				await page.keyboard.press("Escape");
				await expect(menu).toBeHidden();
			}
		}
		await picker.tap();
		await rolling.tap();
		await expect(page).toHaveURL(`${home}/acquisition?${filter}&range=7d`);
		const includingToday = `${day(-5)} to ${day(1)} compared with ${day(-12)} to ${day(-6)}. The selected period is incomplete.`;
		await expect(help).toHaveAccessibleDescription(includingToday);
		await page.reload({ waitUntil: "networkidle" });
		await picker.press("Enter");
		await expect(rolling).toHaveAttribute("aria-current", "true");
		await rolling.press("Enter");
		await expect(menu).toBeHidden();
		await expect(help).toHaveAccessibleDescription(includingToday);
		await page.goBack();
		await expect(picker).toHaveText(complete);
		await page.goto(
			`${home}/acquisition?${filter}&from=2026-11-02&to=2026-11-29`,
			{ waitUntil: "networkidle" },
		);
		await picker.tap();
		await expect(menu.locator('[aria-current="true"]')).toHaveText(
			"2026-11-02 to 2026-11-29",
		);
	});
});

async function mobileAudience(page) {
	await page.setViewportSize({ width: 1280, height: 900 });
	await showAdvanced(page);
	await page
		.getByRole("combobox", { name: "Device", exact: true })
		.selectOption("mobile");
	await page.getByRole("link", { name: "Apply filters", exact: true }).click();
	await expect(page).toHaveURL(/device%3Aeq%3Amobile/);
}

test("Conversion keeps entry pages visible and explains funnels on tap (#672)", async ({
	stack,
	browser,
}) => {
	const context = await browser.newContext({
		hasTouch: true,
		viewport: { width: 320, height: 844 },
	});
	try {
		await stack.signIn(context);
		const page = await context.newPage();
		await page.goto(
			`${stack.origin}/s/demo-willow-signal/conversion?from=2026-11-02&to=2026-11-29`,
			{ waitUntil: "networkidle" },
		);
		const main = page.locator("main");
		const title = main.getByRole("heading", { name: "Top entry pages" });
		await expect(title).toBeVisible();
		await expect(main.getByRole("link", { name: "New funnel" })).toBeVisible();
		const help = main.getByRole("button", { name: "About new funnel" });
		await expect(help).toBeVisible();
		await expect(page.getByRole("tooltip")).toHaveCount(0);
		await help.tap();
		await expect(page.getByRole("tooltip")).toContainText(
			"where people drop off",
		);
		await page.screenshot({
			path: "test-results/screens/entry-pages-help/touch-320.png",
			mask: [main.getByTestId("inspect-entry")],
		});
		await main.getByRole("heading", { level: 1 }).tap();
		await expect(page.getByRole("tooltip")).toHaveCount(0);

		const links = main.getByTestId("inspect-entry");
		const rows = main.getByRole("row").filter({
			has: page.getByTestId("inspect-entry"),
		});
		const checkSelection = async (index) => {
			const link = links.nth(index);
			await expect(link).toHaveAttribute("aria-current", "true");
			await expect(links.locator("svg")).toHaveCount(1);
			await expect(link.locator('svg[aria-hidden="true"]')).toBeVisible();
			await expect(rows.nth(index)).not.toHaveCSS(
				"background-color",
				"rgba(0, 0, 0, 0)",
			);
			await expect(
				main.getByRole("heading", { name: /^Visitors by channel for / }),
			).toHaveAccessibleName(
				`Visitors by channel for ${await link.textContent()}`,
			);
		};
		await checkSelection(0);
		const second = rows.nth(1);
		const box = await second.boundingBox();
		await second.tap({ position: { x: box.width - 10, y: box.height / 2 } });
		await expect(page).toHaveURL(/entry=/);
		await checkSelection(1);
		await page.reload();
		await checkSelection(1);
		await page.goBack();
		await checkSelection(0);
	} finally {
		await context.close();
	}
});

test("Founder reports join the selected site evidence and keep basic reports in Data views", async ({
	stack,
	page,
	screenshots,
}) => {
	test.setTimeout(180000);
	page.setDefaultTimeout(10000);
	await stack.signIn(page.context());
	const auth = await stack.headers();
	async function request(path, method = "GET", body) {
		const res = await fetch(stack.origin + path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(res.ok, path).toBe(true);
		return res.status === 204 ? null : res.json();
	}
	const site = (await request("/v1/sites?limit=500")).sites.find(
		(s) => s.demo && s.slug === "demo-willow-signal",
	);
	const api = `/v1/sites/${site.id}`,
		home = `${stack.origin}/s/${site.slug}`;
	const dates = "?from=2026-11-02&to=2026-11-29";
	const watch = await watchPolicy(page);
	const nav = page.getByRole("navigation", { name: "Pages" }),
		main = page.locator("main");
	const visibleRange = main
		.getByText("2026-11-02 to 2026-11-29")
		.filter({ visible: true });
	const view = async (name) => {
		await page.setViewportSize({ width: 1280, height: 900 });
		await nav.getByRole("link", { name, exact: true }).click();
		await expect(page).toHaveURL(
			new RegExp(`/${name.toLowerCase()}[?]from=2026-11-02&to=2026-11-29`),
		);
	};
	await page.goto(home + dates);
	const group = nav.getByRole("button", { name: "Data views" });
	await expect(group).toBeVisible();
	await group.click();
	await expect(
		nav.getByRole("link", { name: "Funnels", exact: true }),
	).toHaveCount(0);
	await view("Acquisition");
	await expect(
		main.getByRole("heading", { name: "Channel performance" }),
	).toBeVisible();
	await expect(main).not.toContainText("Where should I spend my next hour?");
	const result = await request(`${api}/query/breakdown`, "POST", {
		dimension: "channel",
		metrics: ["visitors"],
		range: { from: "2026-11-02", to: "2026-11-29" },
	});
	const search = result.rows.find((r) => r.value === "search");
	const select = main.getByRole("link", { name: /^Search channel/ });
	await expect(select).toContainText(
		search.metrics.visitors.toLocaleString("en-US"),
	);
	await select.click();
	await expect(page).toHaveURL(/channel=search/);
	await expect(main).toContainText("Entry pages");
	await expect(visibleRange).toHaveCount(1);
	await screenshots(page, "founder-acquisition");
	await main.getByRole("link", { name: "Inspect in Conversion" }).click();
	await expect(page).toHaveURL(/conversion.*filter=channel%3Aeq%3Asearch/);
	await expect(
		main.getByRole("heading", { name: "First purchase paths" }),
	).toHaveCount(0);
	await expect(
		main.getByRole("heading", { name: "Top entry pages" }),
	).toBeVisible();
	await page.goto(home + dates);
	await view("Conversion");
	await expect(
		main.getByRole("heading", { name: "Top entry pages" }),
	).toBeVisible();
	await expect(main).not.toContainText("Entry page performance");
	await expect(main).not.toContainText("Where do visits begin?");
	await expect(visibleRange).toHaveCount(1);
	await expect(main.getByText("Dashed · Prior")).toBeVisible();
	await expect(main.getByText("Solid · Current")).toBeVisible();
	await main.getByRole("button", { name: "About entry pages" }).click();
	await expect(page.getByRole("tooltip")).toContainText(
		"2026-10-05 to 2026-11-01",
	);
	await page.keyboard.press("Escape");
	const help = main.getByRole("button", { name: "About new funnel" });
	await help.hover();
	await expect(page.getByRole("tooltip")).toContainText(
		"where people drop off",
	);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("tooltip")).toHaveCount(0);
	await main.getByRole("link", { name: "New funnel" }).press("Tab");
	await expect(help).toBeFocused();
	await expect(page.getByRole("tooltip")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("tooltip")).toHaveCount(0);
	for (const [name, first] of [
		["Page views per visitor", "Device"],
		["Visitors by exit page", "Exit page"],
	]) {
		const table = main.getByRole("table", { name, exact: true });
		await expect(table.getByRole("columnheader")).toHaveText([
			first,
			"Prior",
			"Current",
		]);
		await expect(table.getByRole("rowheader").first()).toBeVisible();
		await expect(table).not.toContainText("→");
	}
	await expect(
		main.getByRole("button", { name: /Views per visitor/ }),
	).toBeVisible();
	const channelHeading = main.getByRole("heading", {
		name: /^Visitors by channel for /,
	});
	const checkEntry = async (index) => {
		const selected = main.getByTestId("inspect-entry").nth(index);
		await expect(selected).toHaveAttribute("aria-current", "true");
		await expect(channelHeading).toHaveAccessibleName(
			`Visitors by channel for ${await selected.textContent()}`,
		);
	};
	await checkEntry(0);
	const channelTable = main.getByRole("table", {
		name: /^Visitors by channel for /,
	});
	await expect(channelTable.getByRole("columnheader")).toHaveText([
		"Channel",
		"Views per visitor",
		"Visitors",
	]);
	await expect(channelTable.getByRole("rowheader").first()).toBeVisible();
	await expect(
		main.getByRole("link", { name: "Inspect in Acquisition" }),
	).toBeVisible();
	await expect(main.getByText("Visitors by channel")).toHaveCount(1);
	await main.getByTestId("inspect-entry").first().press("Tab");
	await expect(main.getByTestId("inspect-entry").nth(1)).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/entry=/);
	await checkEntry(1);
	const buyers = await request(`${api}/query/buyer-paths`, "POST", {
		range: { from: "2026-11-02", to: "2026-11-29" },
		limit: 5,
	});
	if (buyers.buyers)
		await expect(main).toContainText(`${buyers.buyers} first buyers`);
	await screenshots(page, "founder-no-funnel");
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(
		main.getByRole("heading", { name: "Page views per visitor" }),
	).toBeVisible();
	const slug = "founder-signup";
	await request(`${api}/funnels`, "POST", {
		name: "Signup",
		managed_by: "dashboard",
		slug,
		steps: [
			{ path: "/" },
			{ path: "/pricing" },
			{ event: "signup_started" },
			{ event: "signup_completed" },
		],
	});
	try {
		await page.reload();
		await expect(main.getByTestId("conversion-step")).toHaveCount(4);
		await expect(visibleRange).toHaveCount(1);
		await expect(main).toContainText("Accounts or unlinked visitor IDs");
		await expect(main).toContainText("Expected vs actual");
		await expect(main).toContainText("Time to next step");
		await main.getByRole("link", { name: "Browser", exact: true }).click();
		await expect(page).toHaveURL(/by=browser/);
		await expect(main.getByTestId("conversion-step")).toHaveCount(4);
		await main.getByRole("link", { name: "Channel", exact: true }).click();
		await expect(page).toHaveURL(/by=channel/);
		await main.getByTestId("conversion-step").nth(1).click();
		await expect(page).toHaveURL(/step=2/);
		await expect(main.getByTestId("conversion-step").nth(1)).toHaveAttribute(
			"aria-current",
			"true",
		);
		await screenshots(page, "founder-conversion");
		const { marker } = await request(`${api}/markers`, "POST", {
			label: "Pricing update",
			category: "pricing",
			occurred_at: "2026-11-15T00:00:00Z",
		});
		try {
			await page.goto(home + dates);
			const details = page.getByRole("region", { name: "Report details" });
			const funnel = details
				.locator("section")
				.filter({ has: page.getByRole("heading", { name: "Signup funnel" }) });
			const markerReport = details.getByRole("region", {
				name: "Before and after",
			});
			await expect(markerReport).toContainText("Pricing update");
			await expect(markerReport).toContainText("2026-11-08");
			await expect(markerReport).toContainText("Live money");
			await expect(
				details.locator("fieldset, [aria-controls=report-panel]"),
			).toHaveCount(0);
			await expect(funnel.getByRole("listitem")).toHaveCount(4);
			const counts = await request(`${api}/query/funnel`, "POST", {
				slug,
				range: { from: "2026-11-02", to: "2026-11-29" },
			});
			for (const [i, step] of counts.steps.entries()) {
				await expect(
					funnel.getByRole("listitem").nth(i).locator("strong"),
				).toHaveText(step.actors.toLocaleString("en-US"));
			}
			await expect(funnel).toContainText("completed");
			await expect(details.getByTestId("contribution")).toContainText(
				"Views / visitor",
			);
			await expect(
				page.getByRole("region", { name: "Country coverage" }),
			).toContainText("No country lookup");
			await expect(details).not.toContainText("No country codes");
			await expect(details).toContainText("Credited to visits");
			await expect(details).toContainText("GBP");
			const searchRow = details.getByRole("link", { name: /^Search\b/ });
			await expect(searchRow).toContainText(
				search.metrics.visitors.toLocaleString("en-US"),
			);
			await screenshots(page, "overview-details");
			for (const width of [1280, 390]) {
				await page.setViewportSize({ width, height: 844 });
				await expect(markerReport).toBeVisible();
				const headings = details.getByRole("heading", { level: 2 });
				// Country coverage sits in the brief, outside these five sections.
				await expect(headings).toHaveCount(5);
				for (const heading of await headings.all())
					await expect(heading).toBeVisible();
				const [first, second] = await headings.evaluateAll((nodes) =>
					nodes.map((el) => el.closest("section").getBoundingClientRect().top),
				);
				if (width === 1280) expect(first).toEqual(second);
				else expect(second).toBeGreaterThan(first);
				expect(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				).toBe(true);
			}
			await expect(page).toHaveURL(home + dates);
			await searchRow.click();
			await expect(page).toHaveURL(/filter=channel%3Aeq%3Asearch/);
			await expect(page).not.toHaveURL(/[?&]detail=/);
			await expect(details).toContainText("Channel performance");
			await expect(funnel).toBeVisible();
			await details
				.getByRole("link", { name: "Source and page details" })
				.click();
			await expect(details.locator("#pages")).toBeVisible();
			await details
				.getByRole("link", { name: "Back to channel performance" })
				.click();
			await expect(details).toContainText("Channel performance");
			await expect(details.locator("#pages")).toHaveCount(0);
			await page.goto(home + dates);
		} finally {
			await request(
				`${api}/markers/${marker.id}?revision=${marker.revision}`,
				"DELETE",
			);
		}
	} finally {
		await request(`${api}/funnels/${slug}`, "DELETE");
	}
	const { marker } = await request(`${api}/markers`, "POST", {
		label: "Pricing update",
		category: "launch",
		occurred_at: "2026-11-15T00:00:00Z",
	});
	try {
		await view("Changes");
		await expect(
			main.getByRole("heading", { name: "Daily results" }),
		).toBeVisible();
		await expect(main.getByText("Dashed · Prior")).toBeVisible();
		await expect(main.getByText("Solid · Current")).toBeVisible();
		const change = main.getByRole("link", { name: /Pricing update/ });
		await expect(change).toBeVisible();
		await change.click();
		await expect(change).toHaveAttribute("aria-current", "true");
		await expect(main).toContainText("2026-11-08");
		await expect(main).toContainText("2026-11-22");
		await expect(
			main.getByText("Dashed · 2026-11-08 to 2026-11-14"),
		).toBeVisible();
		await expect(
			main.getByText("Solid · 2026-11-16 to 2026-11-22"),
		).toBeVisible();
		await expect(main).toContainText("Before 2026-11-08 to 2026-11-14");
		await expect(main).toContainText("After 2026-11-16 to 2026-11-22");
		await expect(main).toContainText("The change day is excluded");
		await expect(main).toContainText(
			"Differences alone cannot establish cause",
		);
		await expect(main).not.toContainText("What moved after the change");
		await expect(main.getByTestId("change-plot")).toBeVisible();
		await expect(main).toContainText("Audience mix");
		await expect(main).toContainText("Share of visitors by channel");
		await expect(main).toContainText("Gains and losses");
		await expect(main).toContainText("Business outcomes");
		await main.getByRole("link", { name: "Entry page", exact: true }).click();
		await expect(page).toHaveURL(/movement=landing_page/);
		await expect(change).toHaveAttribute("aria-current", "true");
		await expect(main.getByTestId("contribution")).toContainText(
			"Views / visitor",
		);
		await main.getByText("Daily values", { exact: true }).click();
		await expect(main.locator("tbody tr")).toHaveCount(14);
		await expect(main.locator("tbody")).not.toContainText("2026-11-15");
		await main.getByRole("button", { name: /Page views/ }).click();
		await expect(
			main.getByRole("button", { name: /Page views/ }),
		).toHaveAttribute("aria-pressed", "true");
		await screenshots(page, "founder-changes");
		await mobileAudience(page);
		await expect(change).toHaveAttribute("aria-current", "true");
		await expect(page).toHaveURL(/movement=landing_page/);
		await main
			.getByRole("link", { name: "Remove unsupported filters" })
			.click();
		await expect(page).not.toHaveURL(/device%3Aeq%3Amobile/);
		await expect(change).toHaveAttribute("aria-current", "true");
	} finally {
		await request(
			`${api}/markers/${marker.id}?revision=${marker.revision}`,
			"DELETE",
		);
	}
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto(`${home}/acquisition${dates}&filter=device:eq:mobile`);
	await expect(main.getByTestId("filters-left-out")).toBeVisible();
	await expect(
		main.getByRole("link", { name: "Net revenue", exact: true }),
	).toHaveCount(0);
	await page.goto(`${home}/changes?from=2026-01-01&to=2026-01-07`);
	await expect(main).toContainText("No visitors");
	await expect(main).toContainText("No site changes recorded");
	const { marker: pending } = await request(`${api}/markers`, "POST", {
		label: "Recent launch",
		category: "launch",
		occurred_at: new Date(Date.now() - 60000).toISOString(),
	});
	try {
		await page.goto(`${home}/changes?range=7d&marker=${pending.id}`);
		await expect(main).toContainText("Comparison pending");
		await expect(main).toContainText("Available on");
		await expect(main).toContainText("The change day is excluded");
		await expect(main.getByTestId("change-plot")).toHaveCount(0);
	} finally {
		await request(
			`${api}/markers/${pending.id}?revision=${pending.revision}`,
			"DELETE",
		);
	}
	watch.expectClean(expect);
});

test.describe("Changes without a recorded release", () => {
	test.use({ hasTouch: true });

	test("leads with the comparison and links to Add change in Overview", async ({
		stack,
		page,
	}) => {
		await stack.signIn(page.context());
		const home = `${stack.origin}/s/demo-willow-signal`;
		const dates = "?from=2026-11-02&to=2026-11-29";
		const main = page.locator("main");
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 844 });
			await page.goto(`${home}/changes${dates}`);
			const first = main.getByRole("heading", { level: 2 }).first();
			await expect(first).toContainText("visitors");
			const summary = first.locator("..");
			await expect(summary).toContainText("No site changes recorded");
			await expect(summary).not.toContainText("2026-11-02 to 2026-11-29");
			await expect(summary).not.toContainText("Both periods cover");
			await expect(summary).not.toContainText("What changed");
			const help = main.getByRole("button", { name: "About reporting dates" });
			if (width === 390) await help.tap();
			else await help.focus();
			await expect(page.getByRole("tooltip")).toContainText(
				"2026-11-02 to 2026-11-29",
			);
			await help.press("Escape");
			const net = main.getByRole("button", { name: "About net revenue" });
			if (width === 390) await net.tap();
			else await net.focus();
			await expect(page.getByRole("tooltip")).toHaveText(
				"Payments and renewals, less refunds and disputes, plus reversals.",
			);
			await net.press("Escape");
			const add = summary.getByRole("link", { name: "Add change in Overview" });
			if (width === 390) await add.tap();
			else await add.press("Enter");
			await expect(page).toHaveURL(`${home}${dates}#site-changes`);
			await expect(
				main.getByRole("button", { name: "Add change", exact: true }),
			).toBeInViewport();
			await page.goBack();
			await expect(first).toContainText("visitors");
		}
	});
});

test("Purpose and default path come from the owner, even when another funnel ends in signup", async ({
	stack,
	page,
	screenshots,
}) => {
	test.setTimeout(180000);
	await stack.signIn(page.context());
	const headers = await stack.headers();
	async function request(path, method = "GET", body) {
		const r = await fetch(stack.origin + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(r.ok, path).toBe(true);
		return r.status === 204 ? null : r.json();
	}
	const site = (await request("/v1/sites?limit=500")).sites.find(
		(s) => s.demo && s.slug === "demo-willow-signal",
	);
	const api = `/v1/sites/${site.id}`,
		home = `${stack.origin}/s/${site.slug}`,
		dates = "?from=2026-11-02&to=2026-11-29";
	const main = page.locator("main");
	const setPrimary = (primary_funnel) =>
		request(api, "PATCH", { settings: { primary_funnel } });
	const created = [];
	try {
		for (const f of [
			{
				slug: "alpha",
				name: "Pricing journey",
				steps: [{ path: "/pricing" }, { event: "signup_completed" }],
			},
			{
				slug: "work",
				name: "First project",
				purpose: "activation",
				steps: [{ path: "/" }, { path: "/pricing" }],
			},
		]) {
			await request(`${api}/funnels`, "POST", {
				...f,
				managed_by: "dashboard",
			});
			created.push(f.slug);
		}
		await page.goto(`${home}/conversion${dates}`);
		await expect(main).toContainText("Choose a funnel");
		await expect(main.getByTestId("conversion-step")).toHaveCount(0);
		await setPrimary("work");
		await page.goto(home + dates);
		await expect(
			main.getByRole("heading", { name: "First project funnel" }),
		).toBeVisible();
		await expect(main).toContainText("Activation · Primary");
		await main
			.getByRole("link", { name: "Inspect conversion", exact: true })
			.first()
			.click();
		await expect(page).toHaveURL(/conversion.*funnel=work/);
		await page.goto(`${home}/conversion${dates}`);
		const rows = main.getByTestId("funnel-choice");
		await expect(rows).toHaveCount(2);
		await expect(rows.nth(1)).toHaveAttribute("aria-current", "true");
		await expect(rows.first()).toContainText("General");
		await expect(main).toContainText(
			"Where do people drop off before activation?",
		);
		await expect(main.getByRole("heading").first()).not.toContainText(
			"Unknown",
		);
		await screenshots(page, "founder-funnels");
		await page.setViewportSize({ width: 1280, height: 900 });
		await rows.first().focus();
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(/funnel=alpha/);
		await expect(
			main.getByRole("heading", { name: "Pricing journey", exact: true }),
		).toBeVisible();
		await mobileAudience(page);
		await expect(page).toHaveURL(/funnel=alpha/);
		await expect(rows.first()).toHaveAttribute("aria-current", "true");
		await page.goto(`${home}/changes${dates}`);
		const section = main.getByRole("region", { name: "Funnel changes" });
		await expect(section).toContainText("Activation · Primary");
		await screenshots(page, "founder-outcomes");
		await page.setViewportSize({ width: 1280, height: 900 });
		await section
			.getByRole("link", { name: "Pricing journey", exact: true })
			.click();
		await expect(page).toHaveURL(/funnel=alpha/);
		await expect(section).toContainText("signup_completed");
		await page.goto(`${home}/conversion${dates}&funnel=missing`);
		await expect(main).toContainText("This funnel was not found");
		await expect(main.getByTestId("conversion-step")).toHaveCount(0);
	} finally {
		if (created.length === 2)
			await setPrimary(site.settings.primary_funnel ?? null);
		for (const slug of created)
			await request(`${api}/funnels/${slug}`, "DELETE");
	}
});

test.describe("Shared audience", () => {
	test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

	test("shared reports identify the audience before opening Advanced", async ({
		stack,
		page,
	}) => {
		await stack.signIn(page.context());
		const home = `${stack.origin}/s/demo-willow-signal`;
		const dates = "?from=2026-11-02&to=2026-11-29";
		const search = `${dates}&filter=channel%3Aeq%3Asearch`;
		const chips = page.getByRole("list", { name: "Filters" });
		const remove = chips.getByRole("link", {
			name: /Remove the filter Channel is search/,
		});
		for (const path of ["/acquisition", "/conversion", "/changes", ""]) {
			await page.goto(home + path + search, { waitUntil: "networkidle" });
			await expect(
				page.getByRole("button", { name: /^Advanced/ }),
			).toHaveAttribute("aria-expanded", "false");
			await expect(remove).toBeInViewport();
			await expect(chips.getByRole("listitem")).toHaveCount(1);
		}
		const count = page.getByTestId("headline-visitors");
		const selection = {
			slug: "demo-willow-signal",
			from: "2026-11-02",
			to: "2026-11-29",
		};
		const all = demoCounts(selection).visitors;
		const filtered = demoCounts({
			...selection,
			filter: { dimension: "channel", value: "search" },
		}).visitors;
		expect(filtered).toBeLessThan(all);
		await expect(count).toHaveText(filtered.toLocaleString("en-US"));
		await remove.tap();
		await expect(page).toHaveURL(home + dates);
		await expect(count).toHaveText(all.toLocaleString("en-US"));
		await page.goBack();
		await expect(remove).toBeVisible();
		await expect(count).toHaveText(filtered.toLocaleString("en-US"));
		await page.goto(`${home}${search}&filter=device%3Aeq%3Amobile&compare=0`, {
			waitUntil: "networkidle",
		});
		await expect(chips.getByRole("listitem")).toHaveCount(2);
		await chips
			.getByRole("link", { name: /Remove the filter Device is mobile/ })
			.tap();
		await expect(page).toHaveURL(`${home}${search}&compare=0`);
		await expect(remove).toBeVisible();
		await remove.press("Enter");
		await expect(page).toHaveURL(`${home}${dates}&compare=0`);
		await expect(chips).toHaveCount(0);
		await expect(page.getByTestId("advanced-count")).toHaveText("1");
		// Even an empty report must offer a way out of a long filter.
		const value = "unmatched-".repeat(50);
		await page.setViewportSize({ width: 320, height: 844 });
		await page.goto(
			`${home}/acquisition${search}&filter=source%3Aeq%3A${value}`,
			{ waitUntil: "networkidle" },
		);
		await expect(page.locator("main")).toContainText(
			"No traffic in this period",
		);
		const long = chips.getByRole("button");
		await long.tap();
		await expect(page.locator('[data-slot="visitor-text-full"]')).toHaveText(
			value,
		);
		await page.keyboard.press("Escape");
		await expect(long).toBeFocused();
		expect(
			await page.evaluate(
				() =>
					document.documentElement.scrollWidth <=
					document.documentElement.clientWidth,
			),
		).toBe(true);
		await chips
			.getByRole("link", { name: /Remove the filter Source is/ })
			.tap();
		await expect(page).toHaveURL(`${home}/acquisition${search}`);
		await expect(remove).toBeVisible();
	});
});
