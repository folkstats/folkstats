import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

test("reviews and copies separate drafts, saves only an explicit change and drops stale answers (#408)", async ({
	stack,
	page,
	screenshots,
}) => {
	const { origin } = stack;
	await stack.signIn(page.context());
	await page
		.context()
		.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
	const headers = await stack.headers();
	const watch = await watchPolicy(page);
	const call = async (path, body, method = "POST") => {
		const response = await fetch(origin + path, {
			method,
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.ok, path).toBe(true);
		return response.json();
	};
	const created = [];
	const make = async (name, mode) => {
		const slug = `studio-${randomUUID().slice(0, 8)}`;
		const site = await call("/v1/sites", {
			name,
			slug,
			hostnames: [`${slug}.test`],
			settings: { analytics_mode: mode },
		});
		created.push(site.id);
		return site;
	};
	const writes = [];
	page.on("request", (r) => {
		if (r.method() === "PATCH") writes.push(r.postDataJSON());
	});
	const button = (name) => page.getByRole("button", { name, exact: true });
	const consent = page.getByLabel("Consent before collection");
	const gpc = page.getByLabel("Respect Global Privacy Control");
	const cookie = page.getByLabel("Recognise returning browsers");
	const preview = button("Preview changes"),
		save = button("Save changes");
	const drafts = page.getByRole("heading", { name: "Short banner" });
	const open = async () => {
		const menu = button("Open navigation");
		if (await menu.isVisible()) await menu.click();
		await button("Site settings").click();
		await page
			.getByRole("navigation", { name: "Pages" })
			.getByRole("link", { name: "Privacy & consent" })
			.click({ timeout: 8000 });
	};
	const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
	const safe = "<script>alert(1)</script>";
	try {
		const privacy = await make("Linden Studio", "privacy");
		const ext = await make(safe, "extended");
		const base = `/v1/sites/${ext.id}`;
		const notice = `**${base}/privacy-notice`;
		await page.goto(`${origin}/s/${privacy.slug}`, {
			waitUntil: "networkidle",
		});
		await open();
		const heading = page.getByRole("heading", { level: 1 });
		await expect(heading).toContainText(privacy.hostnames[0]);
		const evidence = page
			.locator("summary")
			.filter({ hasText: "Live evidence" });
		const signals = page.getByText("Missing consent signals", { exact: true });
		await expect(
			page.getByRole("heading", { name: "Review before publishing" }),
		).toBeVisible();
		await expect(signals).toBeHidden();
		await evidence.press("Enter");
		await expect(signals).toBeVisible();
		await evidence.press("Space");
		await expect(signals).toBeHidden();
		await expect(consent).toHaveValue("pending");
		await expect(gpc).toBeChecked();
		await expect(cookie).toHaveCount(0);
		await expect(drafts).toBeVisible();
		const modes = button("About analytics modes");
		await expect(modes).toBeVisible();
		await expect(
			page.getByText("Privacy · Fixed", { exact: true }),
		).toBeVisible();
		const comparison = page.getByText(/Extended adds journeys/);
		await expect(comparison).toBeHidden();
		await modes.hover();
		await expect(comparison).toBeVisible();
		await expect(page.getByText(/mode is fixed/i)).toBeVisible();
		await expect(page.getByText(/can show daily sales/i)).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(comparison).toBeHidden();
		await expect(page.locator("main")).not.toContainText("__Host-mm_");
		const expected = await call(`/v1/sites/${privacy.id}/privacy-notice`, {});
		for (const [name, value] of [
			["Copy short banner", expected.live.short],
			["Copy detailed notice", expected.live.long],
		]) {
			const action = button(name);
			await action.focus();
			await action.press("Enter");
			await expect.poll(clipboard).toContain(value);
			expect(await clipboard()).toContain("Review before publishing");
		}
		expect(writes).toEqual([]);
		await screenshots(page, "privacy-controls");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		const integration = page.getByRole("link", {
			name: "Integration instructions",
		});
		const summary = page
			.locator("summary")
			.filter({ hasText: "Integration instructions" });
		const instructions = page
			.locator("#integration")
			.getByText("data-require-consent");
		await expect(summary).toBeVisible();
		await expect(instructions).toBeHidden();
		await integration.click();
		await expect(page).toHaveURL(/#integration$/);
		await expect(instructions).toBeInViewport();
		await summary.click();
		await expect(instructions).toBeHidden();
		await integration.click();
		await expect(instructions).toBeInViewport();
		await summary.press("Enter");
		await expect(instructions).toBeHidden();
		await integration.press("Enter");
		await expect(instructions).toBeInViewport();
		expect(writes).toEqual([]);
		await page.goto(`${origin}/s/${ext.slug}/privacy`);
		await expect(heading).toContainText(ext.hostnames[0]);
		await expect(heading).toContainText(safe);
		await expect(cookie).not.toBeChecked();
		await expect(consent).toHaveValue("pending");
		await expect(page.locator("main")).not.toContainText("__Host-mm_");
		await consent.selectOption("required");
		await cookie.check();
		await gpc.uncheck();
		await expect(drafts).toHaveCount(0);
		await expect(save).toBeDisabled();
		await preview.click();
		await expect(
			page.getByText("Proposed drafts", { exact: true }),
		).toBeVisible();
		await expect(page.locator("main")).toContainText(
			`__Host-mm_${ext.site_key}`,
		);
		await expect(page.locator("main")).toContainText("13 calendar months");
		expect((await call(`${base}/privacy-notice`, {})).live.cookie).toBeNull();
		expect(writes).toEqual([]);
		const reject = async (route) =>
			route.request().method() === "PATCH"
				? route.fulfill({ status: 403, json: {} })
				: route.continue();
		await page.route(`**${base}`, reject);
		await save.click();
		await expect(page.locator("main").getByRole("alert")).toContainText(
			/permission/i,
		);
		await expect(drafts).toHaveCount(0);
		await expect(save).toBeDisabled();
		await page.unroute(`**${base}`, reject);
		await page.reload();
		await expect(consent).toHaveValue("pending");
		await expect(gpc).toBeChecked();
		await expect(cookie).not.toBeChecked();
		await cookie.check();
		await preview.click();
		await save.click();
		await expect(
			page.getByText("Changes saved.", { exact: true }),
		).toBeVisible();
		expect(writes.at(-1)).toEqual({
			settings: { identity_mode: "persistent" },
		});
		await expect(consent).toHaveValue("pending");
		await expect(drafts).toBeVisible();
		await screenshots(page, "privacy-extended");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		// Failed reads must retire the previous draft and disable saves.
		await page.route(
			notice,
			(route) => route.fulfill({ status: 403, json: {} }),
			{ times: 1 },
		);
		await consent.selectOption("required");
		await preview.click();
		await expect(page.locator("main").getByRole("alert")).toContainText(
			/permission/i,
		);
		await expect(drafts).toHaveCount(0);
		await expect(save).toBeDisabled();
		await page.reload();
		await expect(drafts).toBeVisible();
		// The response really has been produced when another site is chosen.
		const delayed = Promise.withResolvers(),
			release = Promise.withResolvers();
		await page.route(
			notice,
			async (route) => {
				const response = await route.fetch();
				delayed.resolve();
				await release.promise;
				await route.fulfill({ response }).catch(() => {});
			},
			{ times: 1 },
		);
		await consent.selectOption("required");
		await preview.click();
		await delayed.promise;
		await page.getByRole("button", { name: /Choose a site/ }).click();
		await page.getByLabel("Search sites").fill(privacy.slug);
		await page.getByRole("link", { name: privacy.name }).click();
		// The switch lands on Overview. Do not follow the link from the outgoing site.
		await expect(page).toHaveURL(`${origin}/s/${privacy.slug}`);
		await expect(page.getByRole("heading", { level: 1 })).toContainText(
			privacy.name,
		);
		await open();
		await expect(page).toHaveURL(`${origin}/s/${privacy.slug}/privacy`);
		await expect(consent).toHaveValue("pending");
		release.resolve();
		await expect(drafts).toBeVisible();
		await expect(page.locator("main")).not.toContainText("__Host-mm_");
		await expect(cookie).toHaveCount(0);
		expect(writes).toHaveLength(2);
		watch.expectClean(expect);
	} finally {
		for (const id of created)
			await call(`/v1/sites/${id}`, { archived: true }, "PATCH");
	}
});

test("marks only live drafts reviewed and asks again after a consent change (#411)", async ({
	stack,
	page,
	screenshots,
}) => {
	const { origin } = stack;
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const slug = `check-${randomUUID().slice(0, 8)}`;
	const made = await fetch(`${origin}/v1/sites`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Linden Studio",
			slug,
			hostnames: [`${slug}.test`],
		}),
	});
	expect(made.ok).toBe(true);
	const { id } = await made.json();
	const change = async (body) =>
		expect(
			(
				await fetch(`${origin}/v1/sites/${id}`, {
					method: "PATCH",
					headers,
					body: JSON.stringify(body),
				})
			).ok,
		).toBe(true);
	try {
		const watch = await watchPolicy(page);
		await page.goto(`${origin}/s/${slug}/privacy`, {
			waitUntil: "networkidle",
		});
		const main = page.locator("main");
		const mark = page.getByRole("button", {
			name: "Mark live drafts reviewed",
		});
		await expect(main).toContainText("Never reviewed");
		await mark.click();
		await expect(main).toContainText("Reviewed against current facts");
		await expect(main).toContainText("The consent choice is undecided");
		await page.getByLabel("Consent before collection").selectOption("required");
		await page.getByRole("button", { name: "Preview changes" }).click();
		await expect(main).toContainText("Proposed changes to review");
		await expect(mark).toHaveCount(0);
		await page.getByRole("button", { name: "Save changes" }).click();
		await expect(main).toContainText("Changed since review");
		await expect(main).toContainText("When visits need consent");
		await screenshots(page, "privacy-review");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await change({ settings: { respect_gpc: false } });
		await mark.click();
		await expect(main).toContainText(/changed.*reload/i);
		await page.reload();
		await expect(main).toContainText("Changed since review");
		await mark.click();
		await expect(main).toContainText("Reviewed against current facts");
		await page.reload();
		await expect(main).toContainText("Reviewed against current facts");
		await expect(main).toContainText("GPC enforcement is off");
		watch.expectClean(expect);
	} finally {
		await change({ archived: true });
	}
});
