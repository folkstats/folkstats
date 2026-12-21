import { startApp } from "../examples/page-report/app.mjs";
import { fixture, hostile } from "../scripts/page-report-fixture.mjs";
import { expect, test } from "./fixtures.mjs";

test("application owners see only their page and no Metrics credential reaches a browser", async ({
	browser,
	screenshots,
}) => {
	const { options, calls } = fixture();
	const app = await startApp(options);
	try {
		for (const [username, password] of options.passwords) {
			const fern = username === "fern";
			const context = await browser.newContext({
				httpCredentials: { username, password, origin: app.origin },
			});
			const page = await context.newPage();
			const checks = [];
			const safe = (value) =>
				![options.key, options.siteId, "private-"].some((secret) =>
					String(value).includes(secret),
				);
			page.on("request", (request) =>
				checks.push(
					(async () =>
						new URL(request.url()).origin === app.origin &&
						safe(request.url()) &&
						safe(JSON.stringify(await request.allHeaders())) &&
						safe(request.postData()))(),
				),
			);
			page.on("response", (response) =>
				checks.push(
					(async () =>
						safe(JSON.stringify(await response.allHeaders())) &&
						(response.status() === 401 || safe(await response.text())))(),
				),
			);
			const path = fern ? "/reports/p_01" : "/reports/p_02";
			await page.goto(app.origin + path);
			await expect(page.getByRole("heading", { level: 1 })).toHaveText(
				fern ? "Fern" : "Moss",
			);
			await expect(
				page.getByText(fern ? "Main profile" : "Moss journal", { exact: true }),
			).toBeVisible();
			await expect(page.getByRole("link", { name: /DB-IP/ })).toHaveAttribute(
				"href",
				"https://db-ip.com/",
			);
			await expect(page.getByText(/People only/)).toBeVisible();
			await expect(
				page.getByText(/where the session began on this site/),
			).toBeVisible();
			if (fern) {
				await expect(page.getByText(hostile, { exact: true })).toBeVisible();
				await expect(page.locator("img,script,iframe")).toHaveCount(0);
				await expect(page.getByText("Moss private")).toHaveCount(0);
				await screenshots(page, "embedded-report");
				expect(
					await page.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				).toBe(true);
				await page.getByRole("link", { name: "Next sources" }).click();
				await expect(page.getByText("Reader", { exact: true })).toBeVisible();
				await page.getByRole("link", { name: "30 days" }).click();
				await expect(page).toHaveURL(/range=30d/);
				await page.getByLabel("From").fill("2026-10-01");
				await page.getByLabel("To", { exact: true }).fill("2026-10-10");
				await page.getByRole("button", { name: "Apply dates" }).click();
				await expect(page).toHaveURL(/from=2026-10-01&to=2026-10-10/);
			}
			const before = calls.length;
			const denied = await page.goto(
				app.origin + (fern ? "/reports/p_02" : "/reports/p_01"),
			);
			expect(denied.status()).toBe(404);
			expect(calls.length).toBe(before);
			expect((await Promise.all(checks)).every(Boolean)).toBe(true);
			await context.close();
		}
	} finally {
		await app.close();
	}
});
