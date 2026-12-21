import { demonstration } from "../scripts/search-oauth/demo.mjs";
import { laboratory } from "../scripts/search-oauth/flow.mjs";
import { expect, test } from "./fixtures.mjs";

test("isolated Search OAuth simulation requires approval before an import (#479)", async ({
	page,
	screenshots,
}) => {
	const demo = await demonstration();
	const click = (name) =>
		page.getByRole("button", { name, exact: true }).click({ timeout: 3500 });
	const address = demo.url;
	try {
		await page.goto(address);
		await expect(
			page.getByText("Offline simulation", { exact: true }),
		).toBeVisible();
		await page
			.getByText("Self-hosted setup", { exact: true })
			.click({ timeout: 3500 });
		await expect(page.getByText(/email not found/)).toBeVisible();
		await click("Connect with Google");
		await expect(page.getByText(/Read-only access/)).toBeVisible();
		await click("Deny");
		await expect(page.getByText(/cancelled/)).toBeVisible();
		await click("Connect with Google");
		await click("Allow read-only access");
		await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
		await expect(page.locator("body")).not.toContainText("other.test");
		await screenshots(page, "search-guided");
		await page.getByLabel("https://studio.test/docs/").check();
		await page.getByLabel("Manual").check();
		await click("Review coverage");
		await expect(page.getByText(/Only this protocol/)).toBeVisible();
		await click("Confirm property");
		await expect(
			page.getByText(/Disconnect before changing properties/),
		).toBeVisible();
		await expect(page.getByText(/No import yet/)).toBeVisible();
		await click("Start import");
		await expect(page.getByText("Import in progress")).toBeVisible();
		await click("Check progress");
		await expect(page.getByText(/7 of 7.*2026-12-03/)).toBeVisible();
		await click("Reconnect");
		await click("Deny");
		await expect(
			page.getByText("https://studio.test/docs/", { exact: true }),
		).toBeVisible();
		await click("Disconnect locally");
		await expect(page.getByText(/Stored results remain/)).toBeVisible();
		expect(page.url()).toBe(`${address}/`);
	} finally {
		await demo.close();
	}
});

test("guided exercise explains no match, denied access, expiry and outage without replacing the existing link (#479)", async ({
	page,
}) => {
	const lab = laboratory();
	const demo = await demonstration(lab);
	const click = (name) =>
		page.getByRole("button", { name, exact: true }).click({ timeout: 3500 });
	try {
		const properties = lab.google.properties;
		lab.google.properties = [];
		await page.goto(demo.url);
		await click("Connect with Google");
		await click("Allow read-only access");
		await expect(page.getByRole("status")).toContainText(
			"No matching property",
		);
		lab.google.properties = properties;
		await click("Connect with Google");
		await click("Allow read-only access");
		await page.getByLabel("sc-domain:studio.test").check();
		await page.getByLabel("Daily").check();
		await click("Review coverage");
		await expect(page.getByText(/all its children/)).toBeVisible();
		await click("Confirm property");
		expect(lab.google.imports).toHaveLength(0);
		lab.offline(true);
		await click("Start import");
		await expect(page.getByRole("status")).toContainText("Try again later");
		lab.offline(false);
		lab.google.properties = [];
		await click("Start import");
		await expect(page.getByRole("status")).toContainText("Check access");
		lab.google.properties = properties;
		lab.google.revoked = true;
		await click("Start import");
		await expect(page.getByRole("status")).toContainText("Access expired");
		lab.google.revoked = false;
		await click("Reconnect");
		await click("Allow read-only access");
		await expect(page.getByRole("radio", { checked: true })).toHaveCount(0);
		await page.getByLabel("sc-domain:studio.test").check();
		await page.getByLabel("Manual").check();
		await click("Review coverage");
		await click("Confirm property");
		await click("Start import");
		await click("Check progress");
		expect(lab.google.imports).toEqual(["sc-domain:studio.test"]);
	} finally {
		await demo.close();
	}
});
