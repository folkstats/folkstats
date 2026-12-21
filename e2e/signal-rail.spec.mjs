import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

test("Signal rail makes reports reachable on desktop and mobile (#530)", async ({
	page,
	stack,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const watch = await watchPolicy(page);
	const { sites } = await (
		await fetch(`${stack.origin}/v1/sites?limit=500`, {
			headers: await stack.headers(),
		})
	).json();
	const demo = sites.find(
		(site) => site.demo && site.slug === "demo-willow-signal",
	);
	const address = `${stack.origin}/s/${demo.slug}`;
	await page.goto(`${address}?range=30d`, { waitUntil: "networkidle" });
	const pages = page.getByRole("navigation", { name: "Pages" });
	page.setDefaultTimeout(15000);
	const mark = page
		.getByRole("link", { name: "Folkstats", exact: true })
		.locator("svg");
	await expect(mark).toBeVisible();
	const button = (name) => page.getByRole("button", { name, exact: true });
	await expect(button("Collapse sidebar")).toBeVisible();
	await expect(
		pages.getByRole("link", { name: "Privacy & consent" }),
	).toHaveCount(0);
	await expect(
		pages.getByRole("link", { name: "Live", exact: true }),
	).toContainText("0");
	await button("Edit pinned reports").click();
	await button("Pin Funnels").click();
	await page.keyboard.press("Escape");
	await expect(
		pages.getByRole("link", { name: "Pinned Funnels" }),
	).toHaveAttribute("href", `/s/${demo.slug}/funnels?range=30d`);
	await button("Collapse sidebar").click();
	await expect(button("Expand sidebar")).toBeVisible();
	await expect(mark).toBeVisible();
	await button("Data views").press("Enter");
	await expect(
		pages.getByRole("link", { name: "Events", exact: true }),
	).toHaveCount(0);
	await pages.getByRole("link", { name: "Pinned Funnels" }).click();
	await expect(
		pages.getByRole("link", { name: "Funnels", exact: true }),
	).toHaveAttribute("aria-current", "page");
	await expect(button("Data views")).toHaveAttribute("aria-expanded", "true");
	await button("Expand sidebar").click();
	await pages.getByRole("link", { name: "Pinned Entry pages" }).click();
	await expect(page).toHaveURL(/pages=entry#pages$/);
	await expect(page.locator("#pages")).toBeInViewport();
	await page.getByRole("button", { name: /^Theme follows/ }).click();
	await page.getByRole("button", { name: /^Choose a site/ }).click();
	await page.getByRole("link", { name: "All sites", exact: true }).click();
	await expect(mark).toBeVisible();
	await expect(
		page.getByRole("button", { name: /^Theme is light/ }),
	).toBeVisible();
	await page.goBack({ waitUntil: "networkidle" });
	await page.getByRole("button", { name: /^Theme is light/ }).click();
	await page.getByRole("button", { name: /^Theme is dark/ }).click();
	await expect(
		page.getByRole("button", { name: /^Theme follows/ }),
	).toBeVisible();
	await page.keyboard.press("/");
	const input = page.getByRole("searchbox", { name: "Find a page" });
	await input.fill("privacy");
	await input.press("Enter");
	await expect(page).toHaveURL(/\/privacy(\?|$)/);
	await expect(
		pages.getByRole("link", { name: "Privacy & consent" }),
	).toHaveAttribute("aria-current", "page");
	await page.goto(`${address}?from=2026-11-10&to=2026-11-23`, {
		waitUntil: "networkidle",
	});
	await expect(
		pages.getByRole("link", { name: "Pinned Funnels" }),
	).toBeVisible();
	await screenshots(page, "signal-rail");
	await expect(mark).toBeVisible();
	await button("Open navigation").click();
	await expect(button("Close navigation")).toBeVisible();
	await button("Data views").click();
	await expect(
		pages.getByRole("link", { name: "Events", exact: true }),
	).toHaveCount(0);
	await expect(
		pages.getByRole("link", { name: "Acquisition", exact: true }),
	).toBeVisible();
	await expect(
		pages.getByRole("link", { name: "Pinned Funnels" }),
	).toBeVisible();
	await button("Site settings").click();
	await pages.getByRole("link", { name: "Email", exact: true }).click();
	await expect(page).toHaveURL(/\/email(\?|$)/);
	await expect(button("Open navigation")).toBeVisible();
	await expect(
		page.getByRole("heading", { name: "Email settings" }),
	).toBeVisible();
	watch.expectClean(expect);
});
