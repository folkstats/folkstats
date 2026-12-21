import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

test("Acquisition compares channels and follows the selected audience into Conversion", async ({
	stack,
	page,
	screenshots,
}) => {
	test.setTimeout(180000);
	page.setDefaultTimeout(10000);
	await stack.signIn(page.context());
	const watch = await watchPolicy(page);
	const faults = [];
	page.on("pageerror", (error) => faults.push(error.name));
	const url = `${stack.origin}/s/demo-willow-signal/acquisition?from=2026-11-02&to=2026-11-29`;
	await page.goto(url);
	const main = page.locator("main");
	await expect(
		main.getByRole("heading", { name: "Channel opportunities" }),
	).toBeVisible();
	await expect(
		main.getByRole("heading", { name: "New customers" }),
	).toBeVisible();
	// A streamed page can be idle before the responsive SVG has replaced
	// its server width. Confirm the hit target is on the measured plot.
	const search = main.getByRole("link", { name: /^Select Search,/ });
	await expect
		.poll(() =>
			search.evaluate((link) => {
				const svg = link.closest("svg");
				return (
					svg && Math.abs(svg.viewBox.baseVal.width - svg.clientWidth) <= 1
				);
			}),
		)
		.toBe(true);
	expect(faults).toEqual([]);
	await Promise.all([
		page.waitForURL((next) => next.searchParams.get("channel") === "search"),
		search.click(),
	]);
	await expect(
		main.getByRole("heading", { name: "Search sources" }),
	).toBeVisible();
	await expect(
		main.getByRole("heading", { name: "Entry pages" }),
	).toBeVisible();
	const momentum = main.getByRole("region", { name: "Channel momentum" });
	await expect(momentum.locator("svg path[data-channel=search]")).toHaveCount(
		1,
	);
	await expect(momentum.locator("svg path[data-channel]")).toHaveCount(7);
	const inspect = momentum.getByRole("slider", { name: "Inspect day" });
	await inspect.press("Home");
	await expect(inspect).toHaveAttribute("aria-valuetext", "2026-11-02");
	await momentum.getByRole("button", { name: "Page views" }).click();
	await expect(
		momentum.getByRole("button", { name: "Page views" }),
	).toHaveAttribute("aria-pressed", "true");
	await main
		.getByRole("group", { name: "Rank channels by" })
		.getByRole("link", { name: "Visitors" })
		.click();
	await expect(page).toHaveURL(/rank=Visitors/);
	await expect(
		main.getByRole("link", { name: /^Search channel/ }),
	).toHaveAttribute("aria-current", "true");
	await screenshots(page, "acquisition");
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(main.locator("svg text[data-channel]")).toHaveCount(7);
	await page.goto(`${url}&filter=device:neq:mobile&funnel=signup`, {
		waitUntil: "networkidle",
	});
	await expect(
		main.getByRole("heading", { name: "New customers" }),
	).toHaveCount(0);
	await main.getByRole("link", { name: /^Email channel/ }).click();
	await expect(
		main.getByRole("heading", { name: "Email campaigns" }),
	).toBeVisible();
	const link = main.getByRole("link", { name: "Inspect in Conversion" });
	await expect(link).toHaveAttribute("href", /filter=device%3Aneq%3Amobile/);
	await expect(link).toHaveAttribute("href", /filter=channel%3Aeq%3Aemail/);
	await expect(link).toHaveAttribute("href", /funnel=signup/);
	await expect(
		main.getByRole("link", { name: "Open Conversion for the Email channel" }),
	).toHaveAttribute("href", await link.getAttribute("href"));
	expect(faults).toEqual([]);
	watch.expectClean(expect);
});

test.describe("Channel selection (#670)", () => {
	test.use({ hasTouch: true });

	test("opens Conversion from the selected ranking row and returns to it", async ({
		page,
		stack,
	}) => {
		await stack.signIn(page.context());
		const url = `${stack.origin}/s/demo-willow-signal/acquisition?from=2026-11-02&to=2026-11-29&filter=device:neq:mobile`;
		const main = page.locator("main");
		const search = main.getByRole("link", { name: /^Search channel/ });
		const shortcut = main.getByRole("link", {
			name: "Open Conversion for the Search channel",
		});
		const detail = main.getByRole("link", { name: "Inspect in Conversion" });
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 844 });
			await page.goto(url, { waitUntil: "networkidle" });
			await expect(
				main.getByRole("link", { name: /^Open Conversion/ }),
			).toHaveCount(0);
			if (width === 390) await search.tap();
			else await search.press("Enter");
			await expect(page).toHaveURL(/channel=search/);
			await expect(search).toHaveAttribute("aria-current", "true");
			await expect(shortcut).toBeVisible();
			await expect(shortcut).toHaveAttribute(
				"href",
				await detail.getAttribute("href"),
			);
			const row = await search.boundingBox();
			const action = await shortcut.boundingBox();
			expect(action.y).toBeGreaterThanOrEqual(row.y + row.height);
			expect(action.y - row.y - row.height).toBeLessThan(24);
			if (width === 390) await shortcut.tap();
			else {
				await expect(search).toBeFocused();
				await page.keyboard.press("Tab");
				await expect(shortcut).toBeFocused();
				await page.keyboard.press("Enter");
			}
			await expect(page).toHaveURL(/\/conversion\?/);
			await page.reload({ waitUntil: "networkidle" });
			const params = new URL(page.url()).searchParams;
			expect(params.get("from")).toBe("2026-11-02");
			expect(params.get("to")).toBe("2026-11-29");
			expect(params.getAll("filter")).toEqual(
				expect.arrayContaining(["device:neq:mobile", "channel:eq:search"]),
			);
			expect(params.get("focus")).toBe("search");
			await page.goBack();
			await expect(search).toHaveAttribute("aria-current", "true");
			await expect(shortcut).toBeVisible();
			if (width === 390) {
				await detail.tap();
				await expect(page).toHaveURL(/\/conversion\?/);
				expect(new URL(page.url()).searchParams.toString()).toBe(
					params.toString(),
				);
			}
		}
	});
});
