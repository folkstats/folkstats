import { demoLinkedSites } from "./demo-counts.mjs";
import { expect, test } from "./fixtures.mjs";
import { advanced, showAdvanced } from "./overview-controls.mjs";
import { watchPolicy } from "./policy.mjs";

// A native summary can be labeled by its text or by its icon's accessible label.
function disclosure(card, label) {
	return card.locator(
		`details > summary[aria-label="${label}"], details > summary:has-text("${label}")`,
	);
}

async function openDisclosure(card, label) {
	const toggle = disclosure(card, label);
	await expect(toggle).toBeVisible();
	if (!(await toggle.evaluate((el) => el.parentElement.open)))
		await toggle.click();
	await expect(toggle.locator("..")).toHaveJSProperty("open", true);
}

test("Data views opens Traffic separately and keeps its date and kind controls local", async ({
	page,
	stack,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const policy = await watchPolicy(page);
	const slug = demoLinkedSites().find((s) => s.shared).slug;
	const home = `${stack.origin}/s/${slug}`;
	page.setDefaultTimeout(15000);
	const dates = "?from=2026-11-17&to=2026-12-01";
	await page.goto(home + dates);
	const pages = page.getByRole("navigation", { name: "Pages" });
	const traffic = pages.getByRole("link", { name: "Traffic", exact: true });
	await traffic.click();
	await expect(page).toHaveURL(`${home}/traffic${dates}`);
	await expect(traffic).toHaveAttribute("aria-current", "page");
	await expect(
		pages.getByRole("link", { name: "Overview", exact: true }),
	).not.toHaveAttribute("aria-current", "page");
	const main = page.locator("main");
	await expect(main.getByTestId("overview-plot")).toHaveCount(0);
	const card = main.getByTestId("traffic-card");
	await expect(main.getByRole("button", { name: "Date range" })).toContainText(
		"2026-11-17 to 2026-12-01",
	);
	await expect(card.getByText(/^[\d,]+ stored events$/)).toBeVisible();
	await expect(
		card.getByRole("heading", { name: "Traffic", exact: true }),
	).toBeVisible();
	await expect(
		card
			.getByRole("table", { name: "Daily counts and shares" })
			.locator("tbody tr"),
	).toHaveCount(15);
	const first = card.locator("tbody tr").first();
	const values = await first.getByRole("cell").allTextContents();
	expect(values).toHaveLength(5);
	const [total, ...kinds] = values.map((v) =>
		Number(v.split(" ")[0].replaceAll(",", "")),
	);
	expect(total).toBe(kinds.reduce((a, b) => a + b, 0));
	await expect(
		card.getByRole("heading", { name: "Daily events" }),
	).toBeVisible();
	await card.getByRole("button", { name: "Share", exact: true }).click();
	await expect(
		card.getByRole("button", { name: "Share", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
	await screenshots(page, "traffic-report");
	const table = card.getByRole("table", { name: "Daily counts and shares" });
	expect(
		await table.evaluate(
			(el) => el.scrollWidth <= el.parentElement.clientWidth,
		),
	).toBe(true);
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	).toBe(true);
	await showAdvanced(page);
	await main.getByRole("link", { name: "Bots", exact: true }).click();
	await expect(page).toHaveURL(/\/traffic\?.*kinds=bot/);
	await openDisclosure(card, "Bot sessions");
	await expect(card.getByTestId("bot-session").first()).toBeVisible();
	await card.getByRole("link", { name: "Compare all traffic" }).click();
	await expect(page).toHaveURL(
		/\/traffic\?.*kinds=person%2Cagent%2Cbot%2Ccrawler/,
	);
	await page.goto(`${home}/traffic${dates}&filter=channel:eq:search`);
	await expect(main).toContainText("Filters are saved for other reports");
	await page.setViewportSize({ width: 1280, height: 800 });
	await pages.getByRole("link", { name: "Overview", exact: true }).click();
	await expect(page).toHaveURL(`${home}${dates}&filter=channel%3Aeq%3Asearch`);
	policy.expectClean(expect);
});

test("the Traffic card separates people from bots and lets the owner correct an actor", async ({
	page,
	stack,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const headers = await stack.headers();
	const sites = await (
		await fetch(stack.origin + "/v1/sites?limit=500", { headers })
	).json();
	const slug = demoLinkedSites().find((s) => s.shared).slug;
	const site = sites.sites.find((s) => s.slug === slug);
	expect(site).toBeTruthy();
	const policy = await watchPolicy(page);
	const url = `${stack.origin}/s/${site.slug}?from=2026-11-17&to=2026-12-01`;
	await page.goto(url);
	await showAdvanced(page);
	const kinds = page.getByRole("group", { name: "Traffic kinds" });
	await expect(
		kinds.getByRole("link", { name: "People", exact: true }),
	).toHaveAttribute("aria-current", "true");
	const card = page.getByTestId("traffic-card");
	await expect(card).toBeVisible();
	await card
		.getByRole("button", { name: "About Traffic", exact: true })
		.click();
	await expect(page.getByRole("tooltip")).toContainText("stored events");
	await page.keyboard.press("Escape");
	expect(
		(await page.request.get(stack.origin + "/bot-detection.md")).status(),
	).toBe(200);
	const sessions = page.getByTestId("headline-sessions");
	const people = Number((await sessions.textContent()).replace(/[^0-9]/g, ""));
	const heading = card.getByRole("heading", { name: "Traffic", exact: true });
	await heading.scrollIntoViewIfNeeded();
	await expect(heading).toBeInViewport();
	await card
		.getByRole("link", { name: "Compare all traffic", exact: true })
		.click();
	await expect(page).toHaveURL(/#traffic$/);
	const query = new URL(page.url()).searchParams;
	expect(query.get("kinds")).toBe("person,agent,bot,crawler");
	expect(query.get("from")).toBe("2026-11-17");
	expect(query.get("to")).toBe("2026-12-01");
	await expect(sessions).toHaveText(String(people + 3));
	await page.waitForLoadState("networkidle");
	await expect(heading).toBeInViewport({ ratio: 1 });
	await expect(card).toBeInViewport({ ratio: 1 });
	await expect(card.locator('svg[preserveAspectRatio="none"]')).toBeVisible();
	const first = card.getByTestId("bot-session").first();
	await expect(first).toBeHidden();
	for (const name of [
		"Daily counts and shares",
		"Bot reasons",
		"Bot sessions",
		"Declared crawlers",
	]) {
		const toggle = disclosure(card, name);
		await expect(toggle).toBeVisible();
		await expect(toggle.locator("..")).toHaveJSProperty("open", false);
	}
	const daily = disclosure(card, "Daily counts and shares");
	await expect(daily).toHaveAccessibleName("Daily counts and shares");
	await expect(daily.locator("svg")).toBeVisible();
	await screenshots(page, "traffic-comparison");
	await openDisclosure(card, "Daily counts and shares");
	await expect(
		card.getByRole("rowheader", { name: "2026-11-17" }),
	).toBeVisible();
	await openDisclosure(card, "Bot reasons");
	await expect(
		disclosure(card, "Bot reasons")
			.locator("..")
			.getByText("Simulated bot activity")
			.first(),
	).toBeVisible();
	await openDisclosure(card, "Bot sessions");
	await expect(first).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	await screenshots(page, "traffic");
	expect(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= window.innerWidth,
		),
	).toBe(true);
	await showAdvanced(page);
	await expect(
		kinds.getByRole("link", { name: "All traffic", exact: true }),
	).toHaveAttribute("aria-current", "true");
	await kinds.getByRole("link", { name: "Bots", exact: true }).focus();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/kinds=bot/);
	await openDisclosure(card, "Bot sessions");
	await expect(first).toBeVisible();
	await expect(first).toContainText("Demo bot");
	await expect(first).not.toContainText(
		/[0-9a-f]{32}|No override|synthetic session/,
	);
	await expect(card.locator("form")).toHaveCount(0);
	const why = first.getByRole("button", { name: "About bot classification" });
	await why.focus();
	await expect(page.getByRole("tooltip")).toContainText(/sample|simulated/i);
	await page.keyboard.press("Escape");
	await first.getByRole("link", { name: /Review/ }).click();
	await expect(page).toHaveURL(/timeline\?/);
	await expect(page.getByTestId("override")).toBeVisible();
	await expect(page.getByTestId("override")).toContainText(
		"Automatic classification",
	);
	await expect(
		page
			.locator('[data-item="session"]')
			.filter({ hasText: "Simulated bot activity" })
			.first(),
	).toBeVisible();
	const testURL = new URL(page.url());
	testURL.searchParams.set("mode", "test");
	await page.goto(testURL.href);
	await expect(page.locator('input[name="mode"]')).toHaveValue("test");
	await expect(
		page.getByRole("button", { name: "Mark as person" }),
	).toBeHidden();
	await page.getByTestId("override").locator("summary").click();
	await expect(
		page.getByTestId("override").getByText(/Applies to.*past and future/),
	).toBeVisible();
	await expect(
		page.getByText(/Discarded events cannot be recovered/),
	).toHaveCount(0);
	await page.getByRole("button", { name: "Mark as person" }).click();
	await expect(page.getByTestId("override")).toContainText("owner");
	await expect(page).toHaveURL(/mode=test/);
	await page.getByTestId("override").locator("summary").click();
	await page.getByRole("button", { name: "Use automatic labels" }).click();
	await expect(page.getByTestId("override")).toContainText(
		"Automatic classification",
	);
	await expect(page).toHaveURL(/mode=test/);
	await page.goto(
		stack.origin + "/s/" + site.slug + "/timeline?type=user&actor=demo-agent",
	);
	await expect(
		page.locator('[data-item="server_event"]').first(),
	).toContainText("agent");
	const pages = policy.documents.filter((doc) => doc.status !== 303);
	expect(policy.documents.length - pages.length).toBe(2);
	policy.documents.splice(0, policy.documents.length, ...pages);
	policy.expectClean(expect);
});

test("declared crawlers appear even before the first stored event", async ({
	stack,
	page,
}) => {
	await stack.signIn(page.context());
	const slug = "crawlers-" + crypto.randomUUID().slice(0, 8);
	const host = slug + ".test";
	const created = await fetch(stack.origin + "/v1/sites", {
		method: "POST",
		headers: { ...(await stack.headers()), "content-type": "application/json" },
		body: JSON.stringify({
			name: "Crawler counter",
			slug,
			hostnames: [host],
			time_zone: "UTC",
		}),
	});
	expect(created.ok).toBe(true);
	const site = await created.json();
	const hit = await fetch(stack.origin + "/api/event", {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": "Googlebot/2.1" },
		body: JSON.stringify({
			site: site.site_key,
			type: "pageview",
			url: "https://" + host + "/",
		}),
	});
	expect(hit.status).toBe(202);
	await expect
		.poll(
			async () => {
				const result = await fetch(
					stack.origin + "/v1/sites/" + site.id + "/bots",
					{ headers: await stack.headers() },
				);
				return (await result.json()).bots?.[0]?.count;
			},
			{ timeout: 30000 },
		)
		.toBe(1);
	await page.goto(stack.origin + "/s/" + slug + "?kinds=crawler");
	await expect(advanced(page)).toHaveAttribute("aria-expanded", "false");
	await expect(page.getByTestId("advanced-count")).toBeVisible();
	const card = page.getByTestId("traffic-card");
	await expect(
		card.getByText("No stored events", { exact: false }),
	).toBeVisible();
	const crawler = card.getByText("Googlebot", { exact: true });
	await expect(crawler).toBeHidden();
	await openDisclosure(card, "Declared crawlers");
	await expect(crawler).toBeVisible();
	await page.goto(`${stack.origin}/s/${slug}/traffic`);
	await expect(card).toContainText("No stored events");
	await expect(card.getByText("Bot sessions")).toHaveCount(0);
	await openDisclosure(card, "Declared crawlers");
	await expect(crawler).toBeVisible();
});

test("retained crawler page views appear without establishing tracker health", async ({
	stack,
	page,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const { origin } = stack;
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const slug = `retained-${crypto.randomUUID().slice(0, 8)}`;
	const host = `${slug}.test`;
	const made = await fetch(`${origin}/v1/sites`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Retained crawlers",
			slug,
			hostnames: [host],
			time_zone: "UTC",
			settings: { analytics_mode: "extended", declared_bots: "keep" },
		}),
	});
	expect(made.status).toBe(201);
	const site = await made.json();
	const path = `${origin}/v1/sites/${site.id}`;
	try {
		const hit = await fetch(`${origin}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": "Googlebot/2.1" },
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${host}/docs`,
			}),
		});
		expect(hit.status).toBe(202);
		await expect
			.poll(async () => {
				const totals = await fetch(`${path}/query/totals`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						range: { preset: "7d" },
						metrics: ["pageviews", "visitors", "sessions"],
						filters: [
							{ dimension: "kind", operator: "in", values: ["crawler"] },
						],
					}),
				});
				const { metrics, freshness } = await totals.json();
				return { metrics, state: freshness?.state };
			})
			.toEqual({
				metrics: { pageviews: 1, visitors: 0, sessions: 0 },
				state: "never",
			});
		await page.goto(`${origin}/s/${slug}?range=7d&metric=pageviews`);
		const setup = page.getByRole("heading", { name: "Set up" });
		await expect(setup).toBeVisible();
		await showAdvanced(page);
		await page.getByRole("link", { name: "Crawlers", exact: true }).click();
		await expect(page.getByTestId("headline-pageviews")).toHaveText("1");
		await expect(setup).toHaveCount(0);
		await expect(page.getByTestId("headline-visitors")).toHaveText("0");
		await expect(page.getByTestId("headline-sessions")).toHaveText("0");
		await expect(page.getByTestId("overview-plot")).toBeVisible();
		await screenshots(page, "overview-retained-crawlers");
	} finally {
		await fetch(path, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ archived: true }),
		});
	}
});
