// The screenshot helper. One call takes four images of the page a flow is on,
// light and dark at a desktop width and at a narrow width, into
// test-results/screens/<flow>/. They are for a person or an agent to open and
// look at. Nothing compares them with anything.
//
// The theme is the dashboard's own. It keeps the choice in the `mm_theme`
// cookie that the server reads, so the helper sets that cookie and loads the
// page again, and the first paint has the theme (see apps/dashboard/lib/theme.ts).
// It also sets the browser's colour scheme to match. The helper loads the
// page's address again for each theme, so a state that lives only in the page
// (an open menu, a typed word) is gone. Put what a screenshot must show in the
// address, or take it with page.screenshot() directly.
//
// Two runs look the same to a person. The device scale factor is 1, animations
// and transitions are finished before each shot, the caret is hidden, and the
// page is the full height at the width.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export const screensDir = new URL("../test-results/screens/", import.meta.url)
	.pathname;

export const THEMES = ["light", "dark"];
export const WIDTHS = {
	desktop: { width: 1280, height: 800 },
	narrow: { width: 390, height: 844 },
};

/**
 * @param {import("@playwright/test").Page} page already on the page to capture
 * @param {string} flow a folder name, lower case letters, digits and dashes
 * @returns {Promise<string[]>} the four file paths
 */
export async function takeScreenshots(page, flow) {
	if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(flow)) {
		throw new Error(
			"The flow name is a folder name. Use lower case letters, digits and dashes.",
		);
	}
	const folder = join(screensDir, flow);
	rmSync(folder, { recursive: true, force: true });
	mkdirSync(folder, { recursive: true });

	const address = page.url();
	const context = page.context();
	const files = [];
	try {
		for (const theme of THEMES) {
			await context.addCookies([
				{ name: "mm_theme", value: theme, url: address },
			]);
			await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
			for (const [label, size] of Object.entries(WIDTHS)) {
				await page.setViewportSize(size);
				await page.goto(address, { waitUntil: "networkidle" });
				await page.evaluate(() => document.fonts.ready);
				const file = join(folder, `${theme}-${label}-${size.width}.png`);
				await page.screenshot({
					path: file,
					fullPage: true,
					animations: "disabled",
					caret: "hide",
					scale: "css",
				});
				files.push(file);
			}
		}
	} finally {
		// Leave the page as the flow had it.
		await context.clearCookies({ name: "mm_theme" });
		await page.emulateMedia({ colorScheme: null, reducedMotion: null });
	}
	return files;
}
