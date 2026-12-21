import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

test("Events shows plan status, actors, safe properties and cap losses (#59)", async ({
	page,
	stack,
	screenshots,
}) => {
	const { origin } = stack;
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const write = async (path, body, method = "POST") =>
		fetch(origin + path, { method, headers, body: JSON.stringify(body) });
	const slug = `events-${Date.now().toString(36)}`;
	const made = await write("/v1/sites", {
		slug,
		settings: { analytics_mode: "extended", max_event_names: 2 },
		name: "Signals",
		hostnames: ["events.example"],
		base_currency: "USD",
	});
	expect(made.status).toBe(201);
	const site = await made.json();
	const path = `/v1/sites/${site.id}`;
	try {
		const hostile = '<img src=x onerror="alert(1)"> sample text';
		for (const name of ["signup", "signup", "singup", "over_limit"]) {
			const res = await fetch(`${origin}/api/event`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": "events-reader",
				},
				body: JSON.stringify({
					site: site.site_key,
					url: "https://events.example/join",
					type: "event",
					name,
					properties: { note: hostile, plan: "Basic" },
				}),
			});
			expect(res.status).toBe(202);
		}
		await expect
			.poll(async () =>
				(
					await (await fetch(`${origin + path}/drops`, { headers })).json()
				).reasons.some((r) => r.reason === "event_name_cap"),
			)
			.toBe(true);
		expect(
			(
				await write(
					`${path}/tracking-plan`,
					{ events: { signup: { description: "Joins" } } },
					"PUT",
				)
			).status,
		).toBe(200);
		const watch = await watchPolicy(page);
		await page.goto(`${origin}/s/${slug}?range=7d`);
		await page
			.getByRole("navigation", { name: "Pages" })
			.getByRole("link", { name: "Events", exact: true })
			.click();
		await expect(page).toHaveURL(/\/events\?range=7d/);
		const main = page.getByRole("main");
		const row = main.locator("[data-event-row]").filter({ hasText: "signup" });
		await expect(row).toContainText("Declared");
		await expect(row.getByTestId("event-count")).toHaveText("2");
		await expect(row.getByTestId("event-actors")).toHaveText("1");
		await expect(
			main.locator("[data-event-row]").filter({ hasText: "singup" }),
		).toContainText("Undeclared");
		await expect(main).toContainText("1 event dropped");
		await expect(main).not.toContainText("over_limit");
		await row.getByText("Properties", { exact: true }).click();
		await expect(row.getByText("plan", { exact: true })).toBeVisible();
		await expect(row.getByText("Basic", { exact: true })).toBeVisible();
		await row.getByRole("button", { name: hostile }).click();
		await expect(page.locator('[data-slot="visitor-text-full"]')).toHaveText(
			hostile,
		);
		await expect(main.locator("img,iframe")).toHaveCount(0);
		await page.keyboard.press("Escape");
		await screenshots(page, "events");
		await row.getByText("Properties", { exact: true }).click();
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await page.goto(
			`${origin}/s/${slug}/events?range=7d&filter=event_name:eq:singup`,
		);
		await expect(main.locator("[data-event-row]")).toHaveCount(1);
		await expect(row).toHaveCount(0);
		await page.getByRole("button", { name: /^Advanced/ }).click();
		await page.getByRole("link", { name: /^Remove the filter/ }).click();
		await expect(row).toBeVisible();
		watch.expectClean(expect);
	} finally {
		await write(path, { archived: true }, "PATCH");
	}
});
