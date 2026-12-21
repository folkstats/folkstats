import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";

test("Privacy sites show aggregate counts and keep individual drill-downs closed (#405)", async ({
	stack,
	page,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const headers = await stack.headers();
	const post = async (path, body) => {
		const response = await fetch(stack.origin + path, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.ok, path).toBe(true);
		return response.json();
	};
	const suffix = randomUUID().slice(0, 8);
	const created = [];
	const make = async (slug, settings = {}) => {
		const result = await post("/v1/sites", {
			name: "Studio",
			slug,
			hostnames: [`${slug}.test`],
			settings,
		});
		created.push(result.id);
		return result;
	};
	try {
		const site = await make(`studio-${suffix}`);
		const start = `${stack.origin}/s/${site.slug}`;
		const hit = await fetch(`${stack.origin}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": "Example/1" },
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${site.slug}.test/pricing`,
			}),
		});
		expect(hit.status).toBe(202);
		await expect
			.poll(
				async () =>
					(
						await post(`/v1/sites/${site.id}/query/totals`, {
							metrics: ["pageviews"],
							range: { preset: "7d" },
						})
					).metrics.pageviews,
				{ timeout: 30000 },
			)
			.toBe(1);
		await page.goto(start, { waitUntil: "networkidle" });
		await expect(page.getByText("Privacy mode", { exact: true })).toBeVisible();
		await expect(page.getByTestId("headline-pageviews")).toContainText("1");
		const details = page.locator("#report-details");
		await expect(
			details.getByRole("heading", { name: "Channel performance" }),
		).toBeVisible();
		await expect(
			details.getByRole("heading", { name: "Revenue attribution" }),
		).toHaveCount(0);
		const nav = page.getByRole("navigation", { name: "Pages" });
		await expect(
			nav.getByRole("link", { name: /Visitors|Revenue/ }),
		).toHaveCount(0);
		const modeHelp = page.getByRole("button", {
			name: "About Privacy mode",
			exact: true,
		});
		const limits = "Visitor timelines and attributed revenue are unavailable.";
		await expect(page.getByText(limits)).toBeHidden();
		await modeHelp.hover();
		await expect(page.getByRole("tooltip")).toHaveText(limits);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("tooltip")).toBeHidden();
		await screenshots(page, "privacy-mode");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		for (const [path, title] of [
			["acquisition", "Channel performance"],
			["conversion", "Top entry pages"],
			["changes", "Daily results"],
		]) {
			await page.goto(`${start}/${path}?range=7d`);
			const main = page.locator("main");
			await expect(main.getByRole("heading", { name: title })).toBeVisible();
			await expect(main).not.toContainText("Net revenue");
			await expect(main).not.toContainText("Goal rate");
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			).toBe(true);
		}
		for (const path of [
			"visitors",
			"timeline?type=user&actor=private-actor",
			"revenue",
		]) {
			await page.goto(`${start}/${path}`, { waitUntil: "networkidle" });
			await expect(page.getByText(/unavailable in Privacy mode/)).toBeVisible();
			await expect(page.locator("body")).not.toContainText("private-actor");
			await expect(page.getByText("No money yet")).toHaveCount(0);
		}
		const extended = await make(`extended-${suffix}`, {
			analytics_mode: "extended",
		});
		await page.goto(`${stack.origin}/s/${extended.slug}`, {
			waitUntil: "networkidle",
		});
		await expect(
			page.getByText("Extended analytics", { exact: true }),
		).toHaveCount(0);
		await expect(modeHelp).toHaveCount(0);
		await page.getByRole("button", { name: "Open navigation" }).click();
		await expect(nav.getByRole("link", { name: "Visitors" })).toBeVisible();
		await expect(nav.getByRole("link", { name: "Revenue" })).toBeVisible();
	} finally {
		// Keep the Sites sort fixture's only active site without events intact.
		for (const id of created) {
			const archived = await fetch(stack.origin + "/v1/sites/" + id, {
				method: "PATCH",
				headers: { ...headers, "content-type": "application/json" },
				body: JSON.stringify({ archived: true }),
			});
			expect(archived.ok).toBe(true);
		}
	}
});
