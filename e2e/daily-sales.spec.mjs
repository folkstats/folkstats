import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";

test("Site-supplied sales show missing days beside traffic without visitor or revenue links (#406)", async ({
	stack,
	page,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const request = async (path, body, method = "POST") => {
		const response = await fetch(stack.origin + path, {
			method,
			headers,
			body: JSON.stringify(body),
		});
		expect(response.ok, path).toBe(true);
		return response.json();
	};
	const created = [];
	const make = async (analytics_mode) => {
		const slug = `store-${randomUUID().slice(0, 8)}`;
		const site = await request("/v1/sites", {
			slug,
			name: "Print shop",
			hostnames: [`${slug}.test`],
			settings: { analytics_mode },
			time_zone: "Europe/Oslo",
		});
		created.push(site.id);
		return site;
	};
	try {
		const site = await make("privacy");
		const today = new Intl.DateTimeFormat("en-CA", {
			timeZone: "Europe/Oslo",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
		}).format(new Date());
		const ago = (days) =>
			new Date(Date.parse(today) - days * 86400000).toISOString().slice(0, 10);
		const url = `${stack.origin}/s/${site.slug}?from=${ago(3)}&to=${today}`;
		const card = page.getByTestId("daily-sales");
		await page.goto(url, { waitUntil: "networkidle" });
		await expect(card).toBeVisible();
		await expect(card).toContainText("No days reported");
		await page.getByRole("button", { name: "Date range", exact: true }).click();
		await page
			.getByRole("navigation", { name: "Date range" })
			.getByRole("link", { name: "Today" })
			.click();
		await expect(card).toContainText("This period is still open.");
		await page.goto(url, { waitUntil: "networkidle" });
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
						await request(`/v1/sites/${site.id}/query/totals`, {
							metrics: ["pageviews"],
							range: { preset: "7d" },
						})
					).metrics.pageviews,
				{ timeout: 30000 },
			)
			.toBe(1);
		const send = (patch) =>
			request(
				`/v1/sites/${site.id}/daily-sales`,
				{
					day: ago(2),
					time_zone: "Europe/Oslo",
					revision: 1,
					currency: "USD",
					sales: 0,
					refunds: 0,
					gross_minor: 0,
					refunded_minor: 0,
					...patch,
				},
				"PUT",
			);
		await send({
			day: ago(3),
			sales: 8,
			gross_minor: 54300,
			refunds: 1,
			refunded_minor: 4200,
		});
		await send({});
		await send({ currency: "JPY", refunds: 1, refunded_minor: 3200 });
		await page.reload({ waitUntil: "networkidle" });
		await expect(page.getByTestId("headline-pageviews")).toBeVisible();
		await expect(card).toContainText("Supplied by the site");
		await card.getByRole("button", { name: "About Daily sales" }).click();
		await expect(page.getByRole("tooltip")).toContainText("gross less refunds");
		await page.keyboard.press("Escape");
		await expect(card).toContainText("2 of 4 days");
		await expect(card).toContainText("1 of 4 days");
		await expect(card).toContainText("501.00");
		await expect(card).toContainText("-3,200");
		await expect(card).not.toContainText(
			/customer|conversion|attribut|source/i,
		);
		await expect(card.getByRole("link")).toHaveCount(0);
		const usd = card.locator("details").filter({ hasText: "USD" });
		await usd.locator("summary").click();
		await expect(
			usd.getByRole("row").filter({ hasText: ago(1) }),
		).toContainText("Missing");
		await expect(
			usd.getByRole("row").filter({ hasText: ago(2) }),
		).toContainText("0.00");
		await expect(usd.getByRole("row").filter({ hasText: today })).toContainText(
			"Open",
		);
		await card.scrollIntoViewIfNeeded();
		await screenshots(page, "daily-sales");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		const extended = await make("extended");
		await page.goto(`${stack.origin}/s/${extended.slug}`, {
			waitUntil: "networkidle",
		});
		await expect(card).toHaveCount(0);
		await page.getByRole("button", { name: "Open navigation" }).click();
		await expect(page.getByRole("link", { name: "Revenue" })).toBeVisible();
	} finally {
		for (const id of created)
			await request(`/v1/sites/${id}`, { archived: true }, "PATCH");
	}
});
