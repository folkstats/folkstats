import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { expect, test } from "./fixtures.mjs";
import { connectMcp, setupMcp, verifyMcp } from "./mcp.mjs";
import { screensDir } from "./screens.mjs";

test("an owner creates a site and verifies installation from Sites", async ({
	page,
	stack,
	screenshots,
	browser,
}) => {
	const { origin } = stack;
	await stack.signIn(page.context());
	const auth = await stack.headers();
	const folder = `${screensDir}add-site`;
	mkdirSync(folder, { recursive: true });
	for (const [theme, width] of [
		["dark", 390],
		["light", 1280],
	]) {
		await page
			.context()
			.addCookies([{ name: "mm_theme", value: theme, url: origin }]);
		await page.setViewportSize({ width, height: 844 });
		await page.goto(origin, { waitUntil: "networkidle" });
		const add = page.getByRole("button", { name: "Add site", exact: true });
		await expect(add).toBeVisible();
		await add.click();
		const dialog = page.getByRole("dialog", { name: "Add site" });
		await dialog.getByLabel("Domain", { exact: true }).fill("guide.test");
		await expect(dialog.getByLabel("Slug", { exact: true })).toHaveValue(
			"guide-test",
		);
		await expect(dialog.getByRole("radio", { name: /Privacy/ })).toBeChecked();
		await expect(
			dialog.getByRole("checkbox", { name: /Respect Global Privacy Control/ }),
		).toBeChecked();
		const consent = dialog.getByRole("radio", { name: /Wait for consent/ });
		await expect(consent).not.toBeChecked();
		await consent.check();
		await expect(dialog.getByText("Create site")).toBeVisible();
		expect(
			await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
		).toBe(true);
		await page.screenshot({
			path: `${folder}/${theme}.png`,
			animations: "disabled",
			caret: "hide",
		});
		if (theme === "dark") {
			await dialog.getByRole("button", { name: "Cancel" }).click();
			continue;
		}
		// Only localhost is used for the browser exercise. Release it before the next flow.
		await dialog.getByLabel("Domain", { exact: true }).fill("localhost");
		await dialog.getByText("Name and slug").click();
		await dialog.getByLabel("Slug", { exact: true }).fill("guide-test");
		await dialog.getByRole("button", { name: "Create site" }).click();
	}
	await expect(page).toHaveURL(`${origin}/setup/guide-test`);
	const { sites } = await (
		await fetch(`${origin}/v1/sites?q=guide-test`, { headers: auth })
	).json();
	const site = sites.find((s) => s.slug === "guide-test");
	const endpoint = `${origin}/v1/sites/${site.id}`;
	try {
		await expect(
			page.getByRole("button", { name: "Copy prompt" }),
		).toBeVisible();
		await expect(
			page.getByRole("button", { name: /current one is localhost/ }),
		).toBeVisible();
		const host = page.locator('[data-evidence="host"]');
		await expect(host).toContainText("Waiting for a browser event");
		await expect(page.locator('[data-evidence="funnel"]')).toContainText(
			"No funnel yet",
		);
		const preview = page.locator("pre");
		await expect(preview).toBeHidden();
		await page.getByText("Preview prompt").click();
		await expect(preview).toBeVisible();
		await expect(preview).toContainText("guide-test");
		await page.getByRole("button", { name: "Manual", exact: true }).click();
		await expect(preview).toHaveText(
			`<script defer src="${origin}/script.js" data-site="${site.site_key}" referrerpolicy="no-referrer" data-require-consent></script>`,
		);
		const snippet = await preview.textContent();
		await page.getByRole("button", { name: "CLI", exact: true }).click();
		await expect(preview).toContainText("pull --site guide-test");
		await page.getByRole("button", { name: "Agent", exact: true }).click();
		const task = page.getByLabel("Agent task");
		await task.selectOption({ label: "Review the last 30 days" });
		await expect(preview).toContainText("guide-test");
		const mcp = page.getByRole("button", { name: "MCP", exact: true });
		const mcpFolder = `${screensDir}mcp`;
		mkdirSync(mcpFolder, { recursive: true });
		for (const [theme, width] of [
			["dark", 390],
			["light", 1280],
		]) {
			await page
				.context()
				.addCookies([{ name: "mm_theme", value: theme, url: origin }]);
			await page.setViewportSize({ width, height: 844 });
			await page.reload({ waitUntil: "networkidle" });
			await mcp.click();
			await expect(
				page.getByRole("heading", { name: "Finish setup" }),
			).toBeVisible();
			await expect(
				page.locator("pre").filter({ hasText: "get_site" }),
			).toContainText("check_tracking");
			await page.screenshot({
				path: `${mcpFolder}/${theme}.png`,
				fullPage: true,
				animations: "disabled",
			});
			await page.getByText("MCP configuration", { exact: true }).click();
			await expect(
				page.getByRole("button", { name: "Copy configuration" }),
			).toBeVisible();
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= window.innerWidth,
				),
			).toBe(true);
		}
		const template = await page
			.locator("pre")
			.filter({ hasText: "mcpServers" })
			.textContent();
		expect(/METRICS_API_KEY|mmk_/.test(template)).toBe(false);
		await page.getByRole("button", { name: "Agent", exact: true }).click();
		await task.selectOption({ label: "Review the last 30 days" });
		const button = page.getByRole("button", { name: "Check again" });
		await expect(button).toBeVisible();
		await connectMcp(template, origin, site, auth, true, setupMcp);
		const visitor = await browser.newPage();
		visitor.setDefaultTimeout(15000);
		let sent = 0;
		const events = `${origin}/api/event`;
		visitor.on("request", (r) => {
			if (r.url() === events && r.method() === "POST") sent++;
		});
		const sample = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><html><head>${snippet}</head><body>Pricing</body></html>`,
			);
		});
		await new Promise((resolve) => sample.listen(0, "127.0.0.1", resolve));
		try {
			const script = visitor.waitForResponse(`${origin}/script.js`, {
				timeout: 10000,
			});
			await visitor.goto(`http://localhost:${sample.address().port}/pricing`);
			expect((await script).status()).toBe(200);
			await visitor.evaluate(() => window.folkstats.consent(false));
			expect(sent).toBe(0);
			await Promise.all([
				visitor.waitForResponse(
					(r) => r.url() === events && r.request().method() === "POST",
				),
				visitor.evaluate(() => window.folkstats.consent(true)),
			]);
			await Promise.all([
				visitor.waitForResponse(
					(r) => r.url() === events && r.request().method() === "POST",
				),
				visitor.evaluate(() => window.folkstats.track("signup")),
			]);
		} finally {
			await visitor.close();
			await new Promise((resolve) => sample.close(resolve));
		}
		// No manual refresh. The next check reads actual stored results.
		await expect(host).toContainText("Browser event stored", {
			timeout: 35000,
		});
		await expect(host).not.toContainText(/Stale|\d{4}-\d{2}-\d{2}/);
		await expect(page.locator('[data-evidence="pageviews"] dd')).toHaveText(
			"1",
		);
		await expect(page.locator('[data-evidence="events"] dd')).toHaveText("1");
		await expect(page.locator('[data-evidence="funnel"] dd')).toHaveText("1", {
			timeout: 30000,
		});
		await connectMcp(template, origin, site, auth, false, verifyMcp);
		await expect(task).toHaveValue("Review the last 30 days");
		await button.click();
		await page.goto(origin);
		await page
			.getByRole("link", { name: "Set up localhost", exact: true })
			.click();
		await expect(page).toHaveURL(`${origin}/setup/guide-test`);
		await expect(
			page.getByRole("button", { name: "Copy prompt" }),
		).toBeVisible();
		// Remove the root cookie from the modal checks so it cannot override
		// the screenshot helper's theme cookie for the setup path.
		await page.context().clearCookies({ name: "mm_theme" });
		await screenshots(page, "setup");
		await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
	} finally {
		for (const body of [{ hostnames: ["guide.test"] }, { archived: true }]) {
			const result = await fetch(endpoint, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(result.ok).toBe(true);
		}
	}
});
