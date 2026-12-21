import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";

test("reads only this site's email choices and leaves setup alone (#39)", async ({
	stack,
	page,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const created = [];
	async function make(slug, settings) {
		const response = await fetch(`${stack.origin}/v1/sites`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				name: "Linden Studio",
				slug,
				hostnames: [`${slug}.test`],
				settings,
			}),
		});
		expect(response.ok).toBe(true);
		created.push((await response.json()).id);
		return `${stack.origin}/s/${slug}`;
	}
	const suffix = randomUUID().slice(0, 8);
	const recipient = randomUUID();
	const provider = "Molted Email";
	const calls = [];
	page.on("request", (request) => {
		if (
			request.method() !== "GET" ||
			new URL(request.url()).pathname.startsWith("/v1/email/")
		)
			calls.push(request.method());
	});
	try {
		const active = await make(`studio-${suffix}-reports`, {
			analytics_mode: "extended",
			email: { digest: true, sales: "first", recipients: [recipient] },
		});
		const off = await make(`studio-${suffix}`, {});
		await page.goto(off, { waitUntil: "networkidle" });
		const nav = page.getByRole("navigation", { name: "Pages" });
		const main = page.locator("main");
		await expect(main).not.toContainText(provider);
		await nav.getByRole("button", { name: "Site settings" }).click();
		await nav
			.getByRole("link", { name: "Email", exact: true })
			.click({ timeout: 8000 });
		await expect(
			page.getByRole("heading", { name: "Email settings" }),
		).toBeVisible();
		const panel = page.getByRole("region", { name: "Email settings" });
		const heading = page.getByRole("heading", { level: 1 });
		await expect(heading).toContainText(`studio-${suffix}.test`);
		await expect(panel.getByText("No recipients selected")).toBeVisible();
		await expect(panel.getByText("Reports and alerts off")).toHaveCount(0);
		await expect(panel.getByText("Off", { exact: true })).toHaveCount(2);
		await expect(panel).not.toContainText("Sales");
		await expect(
			panel.getByText(
				"Email from this tool is sent through Molted Email. Analytics work without it.",
				{ exact: true },
			),
		).toBeVisible();
		const help = panel.getByRole("button", { name: "About email delivery" });
		await expect(help).toBeVisible();
		await expect(panel.locator("a, button, input, select, form")).toHaveCount(
			1,
		);
		const explanation = page.getByText(
			/Review changes in the site configuration/,
		);
		await expect(explanation).toBeHidden();
		await help.hover();
		await expect(explanation).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(explanation).toBeHidden();
		await screenshots(page, "email-off");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await page.goto(`${active}/email`, { waitUntil: "networkidle" });
		await expect(heading).toContainText(`studio-${suffix}-reports.test`);
		await expect(panel.getByText("1 recipient selected")).toBeVisible();
		await expect(panel.getByText("Delivery unverified")).toBeVisible();
		await expect(panel).toContainText("First sale");
		await expect(panel).toContainText("Monday");
		await expect(panel).not.toContainText("@");
		expect((await page.content()).includes(recipient)).toBe(false);
		await screenshots(page, "email-settings");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		expect(calls).toEqual([]);
		await page.getByRole("button", { name: "Open navigation" }).click();
		await nav.getByRole("link", { name: "Privacy & consent" }).click();
		await expect(
			page.getByRole("heading", { name: "Short banner" }),
		).toBeVisible();
		await expect(main).not.toContainText(provider);
	} finally {
		for (const id of created) {
			const archived = await fetch(`${stack.origin}/v1/sites/${id}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ archived: true }),
			});
			expect(archived.ok).toBe(true);
		}
	}
});
