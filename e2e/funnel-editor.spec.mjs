import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

async function setup(stack, page, analytics_mode) {
	await stack.signIn(page.context());
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const api = async (path, method, body) => {
		const res = await fetch(stack.origin + path, {
			method,
			headers,
			body: JSON.stringify(body),
		});
		expect(res.ok, path).toBe(true);
		return res.json();
	};
	const slug = `editor-${randomUUID().slice(0, 8)}`;
	const site = await api("/v1/sites", "POST", {
		name: "Studio",
		slug,
		hostnames: [`${slug}.test`],
		settings: { analytics_mode },
	});
	const sitePath = `/v1/sites/${site.id}`;
	const path = `${sitePath}/funnels`;
	const watch = await watchPolicy(page);
	const main = page.locator("main");
	const button = (name) => main.getByRole("button", { name, exact: true });
	const field = (name) => main.getByLabel(name, { exact: true });
	return {
		slug,
		api,
		sitePath,
		path,
		watch,
		main,
		button,
		field,
		archive: () => api(sitePath, "PATCH", { archived: true }),
	};
}

test("the owner creates and revises a funnel and selects a primary (#561)", async ({
	stack,
	page,
	screenshots,
}) => {
	const { slug, api, path, watch, main, button, field, archive } = await setup(
		stack,
		page,
		"extended",
	);
	try {
		await page.goto(`${stack.origin}/s/${slug}/funnels?range=7d`);
		await main.getByRole("link", { name: "New funnel" }).click();
		await expect(page).toHaveURL(/new=1/);
		// The theme helper reloads this URL before each capture.
		await screenshots(page, "funnel-editor");
		await field("Name").fill("Newsletter");
		await expect(field("Slug")).toHaveValue("newsletter");
		await field("Purpose").selectOption("signup");
		await field("Window in days").fill("14");
		await field("Page path 1").fill("/news/*");
		await field("Event name 2").fill("subscribed");
		await button("Add filter to step 2").click();
		await field("Property 2.1").fill("tier");
		await field("Type 2.1").selectOption("number");
		await field("Value 2.1").fill("3");
		await button("Add step").click();
		await field("Event name 3").fill("started");
		await button("Move step 3 up").click();
		await expect(field("Event name 3")).toHaveValue("subscribed");
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		).toBe(true);
		await button("Create funnel").click();
		await expect(page).toHaveURL(/funnel=newsletter/);
		await expect(page).toHaveURL(/range=7d/);
		const definition = await api(`${path}/newsletter`);
		expect(definition).toMatchObject({
			name: "Newsletter",
			managed_by: "dashboard",
			window_days: 14,
			purpose: "signup",
			steps: [
				{ path: "/news/*" },
				{ event: "started" },
				{ event: "subscribed", filters: [{ key: "tier", value: 3 }] },
			],
		});
		await button("Set as primary").click();
		await expect(button("Clear primary")).toBeVisible();
		await page.reload();
		await expect(button("Clear primary")).toBeVisible();
		await button("Edit funnel").click();
		await expect(field("Slug")).toBeDisabled();
		await field("Name").fill("Discard");
		await button("Cancel").click();
		await button("Edit funnel").click();
		await expect(field("Name")).toHaveValue("Newsletter");
		await field("Name").fill("Updates");
		await field("Purpose").selectOption("");
		await button("Save changes").click();
		await expect(main.getByRole("heading", { name: "Updates" })).toBeVisible();
		const changed = await api(`${path}/newsletter`);
		expect(changed.steps).toEqual(definition.steps);
		expect(changed.purpose).toBeUndefined();
		await button("Edit funnel").click();
		await api(`${path}/newsletter`, "PUT", {
			...changed,
			name: "Another edit",
		});
		await button("Save changes").click();
		await expect(main.getByRole("alert")).toContainText("changed");
		expect((await api(`${path}/newsletter`)).name).toBe("Another edit");
		await button("Cancel").click();
		await button("Clear primary").click();
		await expect(button("Set as primary")).toBeVisible();
		await page.reload();
		await expect(button("Set as primary")).toBeVisible();
		watch.expectClean(expect);
	} finally {
		await archive();
	}
});

test("Privacy refuses an undeclared step and lets the owner correct it in place (#561)", async ({
	stack,
	page,
}) => {
	const { slug, api, path, watch, main, button, field, archive } = await setup(
		stack,
		page,
		"privacy",
	);
	try {
		await page.goto(`${stack.origin}/s/${slug}/funnels?new=1`);
		await field("Name").fill("Read docs");
		await field("Page path 1").fill("/");
		await field("Event name 2").fill("opened");
		await button("Create funnel").click();
		await expect(main.getByRole("alert")).toContainText("declared events");
		await expect(field("Name")).toHaveValue("Read docs");
		await field("Step type 2").selectOption("path");
		await field("Page path 2").fill("/docs");
		await button("Create funnel").click();
		await expect(page).toHaveURL(/funnel=read-docs/);
		expect((await api(`${path}/read-docs`)).steps).toEqual([
			{ path: "/" },
			{ path: "/docs" },
		]);
		watch.expectClean(expect);
	} finally {
		await archive();
	}
});

test("an owner can repair a Privacy funnel after its event is removed (#561)", async ({
	stack,
	page,
}) => {
	const { slug, api, sitePath, path, watch, main, button, field, archive } =
		await setup(stack, page, "privacy");
	try {
		await api(`${sitePath}/tracking-plan`, "PUT", {
			events: { opened: { description: "Opened docs" } },
		});
		await api(path, "POST", {
			name: "Open docs",
			slug: "open-docs",
			steps: [{ path: "/" }, { event: "opened" }],
		});
		await api(`${sitePath}/tracking-plan`, "PUT", { events: {} });
		await page.goto(`${stack.origin}/s/${slug}/funnels?funnel=open-docs`);
		await expect(main).toContainText("unavailable in Privacy mode");
		await expect(main.getByTestId("funnel-progress")).toHaveCount(0);
		await button("Edit funnel").click({ timeout: 5000 });
		await expect(field("Event name 2")).toHaveValue("opened");
		await field("Step type 2").selectOption("path");
		await field("Page path 2").fill("/docs");
		await button("Save changes").click();
		await expect(
			main.getByRole("heading", { name: "Open docs" }),
		).toBeVisible();
		await expect(main).not.toContainText("unavailable in Privacy mode");
		expect((await api(`${path}/open-docs`)).steps).toEqual([
			{ path: "/" },
			{ path: "/docs" },
		]);
		watch.expectClean(expect);
	} finally {
		await archive();
	}
});
