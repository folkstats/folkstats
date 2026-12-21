import { randomBytes } from "node:crypto";
import { expect, test } from "./fixtures.mjs";
import { startRecipe } from "./recipe-apps.mjs";

const collector = "http://127.0.0.1:32109";
async function fixture(page) {
	const app = await startRecipe("spa", collector, {
		site: `mm_${randomBytes(16).toString("hex")}`,
	});
	const calls = [];
	// Never connect to the configured endpoint. Count attempted sends,
	// including any GET for checkout IDs. Keep no full requests.
	await page.route(`${collector}/**`, async (route) => {
		const req = route.request();
		if (req.method() === "POST") {
			const { type, url, consent, name } = req.postDataJSON();
			calls.push([type, name ?? new URL(url).pathname, consent]);
		} else if (req.method() !== "OPTIONS") calls.push(req.method());
		await route.fulfill({
			status: 202,
			headers: { "access-control-allow-origin": "*" },
		});
	});
	return { ...app, calls };
}
const view = (path) => ["pageview", path, true];
const choice = (page) =>
	page.evaluate(() => sessionStorage.getItem("example.analytics.v1"));
const action = (page) =>
	page.evaluate(async () =>
		(await import("/browser.js")).track("ExampleAction"),
	);

test("the SPA waits, maps only the analytics grant, resumes on reload and revokes across navigation (#409)", async ({
	page,
}) => {
	const app = await fixture(page);
	try {
		await page.goto(`${app.origin}/start`);
		await action(page);
		await page.click("#finish");
		expect(await choice(page)).toBeNull();
		expect(app.calls).toEqual([]);
		await page.click("#deny");
		await action(page);
		expect.soft(await choice(page)).toBe("deny");
		await page.reload();
		await action(page);
		expect(app.calls).toEqual([]);
		await page.click("#give");
		await page.click("#give");
		await action(page);
		const granted = [view("/finish"), ["event", "ExampleAction", true]];
		await expect.poll(() => app.calls).toEqual(granted);
		expect.soft(await choice(page)).toBe("allow");
		await page.reload();
		await expect.poll(() => app.calls).toEqual([...granted, view("/finish")]);
		await page.click("#deny");
		await page.click("#private");
		await page.click("#finish");
		await action(page);
		await page.reload();
		await action(page);
		expect(await choice(page)).toBe("deny");
		await page.goto("about:blank");
		expect(app.calls).toEqual([...granted, view("/finish")]);
	} finally {
		await app.close();
	}
});
test("a late restore uses the current page and choice, an ambiguous record or GPC cannot enable it (#409)", async ({
	page,
}) => {
	const app = await fixture(page);
	try {
		await page.goto(`${app.origin}/start`);
		await page.evaluate(() =>
			sessionStorage.setItem("example.analytics.v1", "marketing"),
		);
		await page.reload();
		await action(page);
		expect(app.calls).toEqual([]);
		await page.click("#finish");
		await page.evaluate(() => {
			sessionStorage.setItem("example.analytics.v1", "allow");
			dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
		});
		await expect.poll(() => app.calls).toEqual([view("/finish")]);
		await page.addInitScript(() =>
			Object.defineProperty(navigator, "globalPrivacyControl", { value: true }),
		);
		await page.reload();
		await page.click("#give");
		await page.click("#private");
		await page.click("#finish");
		await action(page);
		await page.goto("about:blank");
		expect(app.calls).toEqual([view("/finish")]);
	} finally {
		await app.close();
	}
});
test("a failed preference write cannot restore the old grant after withdrawal (#409)", async ({
	page,
}) => {
	const app = await fixture(page);
	try {
		await page.goto(`${app.origin}/start`);
		await page.click("#give");
		await expect.poll(() => app.calls).toEqual([view("/start")]);
		await page.evaluate(() => {
			Storage.prototype.setItem = () => {
				throw new Error();
			};
		});
		await page.click("#deny");
		await action(page);
		await page.reload();
		await action(page);
		await page.goto("about:blank");
		expect(app.calls).toEqual([view("/start")]);
	} finally {
		await app.close();
	}
});
