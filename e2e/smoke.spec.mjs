// The smoke flow. It opens the shell on the seeded stack, reads the count,
// opens the site switcher and finds demo sites, opens one site's address, and
// takes the four screenshots of it. Page flows after this one are written the
// same way. See "Writing a flow" in CONTRIBUTING.md.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./fixtures.mjs";
import { screensDir } from "./screens.mjs";

/** The page's context signed in as the owner (#47), before each test. */
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
});

test("the shell opens on the seeded data and its screenshots are taken", async ({
	page,
	stack,
	screenshots,
}) => {
	await page.goto(`${stack.origin}/`);
	await expect(
		page.getByRole("heading", { name: "Sites", level: 1, exact: true }),
	).toBeVisible();
	const total = await page.getByTestId("pageviews").textContent();
	expect(Number.isNaN(Number(total.replaceAll(/\D/g, "")))).toBe(false);

	await page.getByRole("button", { name: /^Choose a site/ }).click();
	const demo = page.getByRole("dialog").locator('a[href^="/s/demo-"]');
	await expect(demo.first()).toBeVisible();
	expect(await demo.count()).toBeGreaterThan(5);

	const href = await demo.first().getAttribute("href");
	await demo.first().click();
	await expect(page).toHaveURL(`${stack.origin}${href}`);
	await expect(page.getByRole("heading").first()).toBeVisible();

	await screenshots(page, "smoke");
	expect(readdirSync(join(screensDir, "smoke")).sort()).toHaveLength(4);
});
