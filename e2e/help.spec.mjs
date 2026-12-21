import { demoLinkedSites } from "./demo-counts.mjs";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

test("help opens on hover or focus and stays open on request", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(`${stack.origin}/sign-in`, { waitUntil: "networkidle" });
	const button = page.getByRole("button", { name: "About password reset" });
	const help = page.getByRole("tooltip");
	const password = page.getByLabel("Password", { exact: true });
	await expect(button).toBeVisible();
	await expect(page.getByText(/No email is sent/)).toBeHidden();

	await button.hover();
	await expect(help).toContainText("No email is sent.");
	await expect(button).toHaveAccessibleDescription(/No email is sent/);
	await help.hover();
	await expect(help).toBeVisible();
	await password.hover();
	await expect(help).toBeHidden();

	await button.click();
	await password.hover();
	await expect(help).toBeVisible();
	await password.click();
	await expect(help).toBeHidden();

	await page.keyboard.press("Shift+Tab");
	await expect(button).toBeFocused();
	await expect(help).toBeVisible();
	await page.keyboard.press("Tab");
	await expect(password).toBeFocused();
	await expect(help).toBeHidden();
	await page.keyboard.press("Shift+Tab");
	await expect(button).toBeFocused();
	await expect(help).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(help).toBeHidden();
	await expect(button).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(help).toBeVisible();
	await page.keyboard.press("Space");
	await expect(help).toBeHidden();
	await expect(page).toHaveURL(`${stack.origin}/sign-in`);
	watch.expectClean(expect);
});

test("help opens and closes by touch on a narrow screen", async ({
	browser,
	stack,
}) => {
	const page = await browser.newPage({
		hasTouch: true,
		viewport: { width: 320, height: 640 },
	});
	const button = page.getByRole("button", { name: "About password reset" });
	const help = page.getByRole("tooltip");
	await page.goto(`${stack.origin}/sign-in`, { waitUntil: "networkidle" });
	await button.tap();
	await expect(help).toBeInViewport({ ratio: 1 });
	await button.tap();
	await expect(help).toBeHidden();
	await button.tap();
	await expect(help).toBeVisible();
	await page.getByLabel("Password", { exact: true }).tap();
	await expect(help).toBeHidden();
	await page.close();
});

test("keyboard users can scroll clipped revenue help on a short screen", async ({
	page,
	stack,
}) => {
	await stack.signIn(page.context());
	const site = demoLinkedSites().find((s) => s.shared);
	await page.setViewportSize({ width: 390, height: 200 });
	await page.goto(
		`${stack.origin}/s/${site.slug}/revenue?from=2026-09-02&to=2026-11-30`,
		{ waitUntil: "networkidle" },
	);
	const button = page.getByRole("button", {
		name: "About Money that no visit explains",
	});
	await button.evaluate((element) =>
		element.scrollIntoView({ block: "center" }),
	);
	await button.focus();
	const help = page.getByRole("tooltip");
	await expect(help).toBeVisible();
	const top = () => help.evaluate((box) => box.scrollTop);
	const end = await help.evaluate((box) => box.scrollHeight - box.clientHeight);
	expect(end).toBeGreaterThan(0);
	const pageTop = await page.evaluate(() => window.scrollY);
	for (const [down, up] of [
		["ArrowDown", "ArrowUp"],
		["PageDown", "PageUp"],
		["End", "Home"],
	]) {
		await page.keyboard.press(down);
		expect(await top(), down).toBeGreaterThan(0);
		if (down === "End") expect(await top()).toBe(end);
		await page.keyboard.press(up);
		expect(await top(), up).toBe(0);
	}
	expect(await page.evaluate(() => window.scrollY)).toBe(pageTop);
	await expect(button).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(help).toBeHidden();
});
