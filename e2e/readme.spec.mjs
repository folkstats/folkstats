import { expect, test } from "./fixtures.mjs";

// Capture both README views of the same demo site with the same dates
// and freshness threshold. Do not edit the checked-in images on test runs.
test("README shows the seeded Overview and signup funnel together (#106)", async ({
	stack,
	page,
	screenshots,
}) => {
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const collection = `${stack.origin}/v1/sites`;
	const { sites } = await (
		await fetch(`${collection}?limit=500`, { headers })
	).json();
	const demo = sites.find(
		(site) => site.demo && site.slug === "demo-willow-signal",
	);
	expect(demo).toBeDefined();
	const site = `${collection}/${demo.id}`;
	const home = `${stack.origin}/s/${demo.slug}`;
	const period = "from=2026-11-02&to=2026-11-29";
	const threshold = async (minutes) => {
		const response = await fetch(site, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ settings: { stale_after_minutes: minutes } }),
		});
		expect(response.ok).toBe(true);
	};
	const funnel = {
		slug: "readme-signup",
		name: "Signup",
		steps: [
			{ path: "/" },
			{ path: "/pricing" },
			{ event: "signup_started" },
			{ event: "signup_completed" },
		],
	};
	await threshold(43_200);
	try {
		const created = await fetch(`${site}/funnels`, {
			method: "POST",
			headers,
			body: JSON.stringify(funnel),
		});
		expect(created.ok).toBe(true);
		try {
			await page.goto(`${home}?${period}`);
			await expect(page.getByTestId("headline-visitors")).toHaveText(/[1-9]/);
			await expect(page.getByTestId("overview-plot")).toBeVisible();
			await screenshots(page, "readme-overview");
			await page.goto(`${home}/funnels?${period}&funnel=${funnel.slug}`);
			const progress = page.getByTestId("funnel-progress");
			await expect(progress.getByTestId("funnel-step")).toHaveCount(4);
			await expect(progress).toContainText(/[1-9]\d* of \d+ finished/);
			await expect(
				progress.locator("svg.recharts-surface").first(),
			).toBeVisible();
			await expect(progress.locator("figure summary")).toHaveCount(0);
			await expect(
				progress.getByRole("table", { name: "Progress by step" }),
			).toHaveCount(1);
			await screenshots(page, "readme-signup");
		} finally {
			const removed = await fetch(`${site}/funnels/${funnel.slug}`, {
				method: "DELETE",
				headers,
			});
			expect(removed.ok).toBe(true);
		}
	} finally {
		await threshold(demo.settings.stale_after_minutes);
	}
});
