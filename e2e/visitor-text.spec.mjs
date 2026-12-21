// The flow of #44. Text that strangers wrote has to reach the owner's browser
// as text and nothing else. It loads the home page, a demo site, the kit, the
// 404 page and the harness page (which shows every hostile string of the demo
// data through each component) under the server's content security policy,
// and asserts that no page broke the policy, that no payload ran, that every
// document carried the policy with a nonce of its own, and that the hostile
// strings are on the page as text. It then opens a truncated value with a
// keyboard and by touch, hovers the charts, and takes the screenshots.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "./fixtures.mjs";
import { nonceOf, watchPolicy } from "./policy.mjs";
import { screensDir } from "./screens.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

// The demo window of the e2e seed ends the day before 2026-12-01 and runs 90 days.
const FROM = "2026-09-02";
const TO = "2026-11-30";
const SCRIPT_TAG = "<script>alert(1)</script>";
const JS_URL = "javascript:alert(document.cookie)";

/** A fresh, a stale and a never-received demo site, found as the freshness flow finds them. */
async function freshnessSites(origin) {
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	const seen = [];
	for (const site of list.sites.filter((s) => s.demo)) {
		const res = await fetch(`${origin}/v1/sites/${site.id}/query/totals`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ range: { preset: "7d" }, metrics: ["events"] }),
		});
		seen.push({ slug: site.slug, freshness: (await res.json()).freshness });
	}
	const withEvents = seen
		.filter((s) => s.freshness.last_event_at !== null)
		.sort((a, b) =>
			a.freshness.last_event_at.localeCompare(b.freshness.last_event_at),
		);
	return [
		seen.find((s) => s.freshness.state === "never"),
		withEvents[0],
		withEvents[withEvents.length - 1],
	].map((s) => `/s/${s.slug}`);
}

const filters = [SCRIPT_TAG, '" onmouseover="alert(1)', JS_URL]
	.map((value) => `filter=utm_campaign:eq:${encodeURIComponent(value)}`)
	.join("&");
const harness = (origin) =>
	`${origin}/kit/hostile?from=${FROM}&to=${TO}&${filters}`;

test("every page carries the policy and loads hostile text with no violation and no script run", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(`${stack.origin}/`);
	await expect(
		page.getByRole("heading", { name: "Sites", level: 1, exact: true }),
	).toBeVisible();
	await page.getByRole("button", { name: /^Choose a site/ }).click();
	const first = page.getByRole("dialog").locator('a[href^="/s/demo-"]').first();
	await expect(first).toBeVisible();
	const site = await first.getAttribute("href");

	const visited = [
		"/",
		site,
		...(await freshnessSites(stack.origin)),
		"/kit",
		"/no-such-page",
		"/s/not-a-site",
	];
	for (const path of visited) {
		await page.goto(`${stack.origin}${path}`);
		await page.waitForLoadState("networkidle");
	}
	await page.goto(harness(stack.origin));
	await expect(
		page.getByRole("heading", { name: "Hostile text" }),
	).toBeVisible();
	await page.waitForLoadState("networkidle");
	watch.expectClean(expect);
	// The pages that answer 404 carry the policy too.
	expect(watch.documents.filter((d) => d.status === 404).length).toBe(2);
	const seen = watch.documents.map((d) => new URL(d.url).pathname);
	for (const path of visited) expect(seen, path).toContain(path);
	expect(seen).toContain("/kit/hostile");
});

test("each load has a nonce of its own, and the page's scripts carry the one in the header", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	const nonces = [];
	for (let i = 0; i < 2; i++) {
		watch.documents.length = 0;
		await page.goto(harness(stack.origin));
		await page.waitForLoadState("networkidle");
		const header = watch.documents.find((d) => d.status === 200);
		const nonce = nonceOf(header?.policy);
		expect(nonce).not.toBeNull();
		const onPage = await page.evaluate(() =>
			[...document.querySelectorAll("script")].map((s) => s.nonce),
		);
		expect(onPage.length).toBeGreaterThan(3);
		expect(new Set(onPage)).toEqual(new Set([nonce]));
		nonces.push(nonce);
	}
	expect(nonces[0]).not.toBe(nonces[1]);
	watch.expectClean(expect);
});

test("the pages for development answer only when the switch is on, and this stack has it on", async ({
	page,
	stack,
}) => {
	const kit = await page.goto(`${stack.origin}/kit`);
	expect(kit.status()).toBe(200);
	await expect(page.getByRole("heading", { name: "Kit" })).toBeVisible();
	await expect(
		page.locator('[data-freshness], [data-state="stale"]'),
	).toHaveCount(0);
	const hostile = await page.goto(harness(stack.origin));
	expect(hostile.status()).toBe(200);
});

test("the hostile strings are on the page as text and made no element", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(harness(stack.origin));
	await page.waitForLoadState("networkidle");
	const text = (
		await page.locator("main").evaluate((main) => main.textContent)
	).replaceAll(/\s+/g, " ");
	for (const value of [
		SCRIPT_TAG,
		JS_URL,
		"=1+1",
		"+1+1",
		"-1+1",
		"@sum(1+1)",
		"invoice\u202egpj.exe",
		"sign\u200bup\u2060now",
		"bad\ufffdbyte",
	]) {
		expect(text, value).toContain(value);
	}
	// A value with nothing visible has a visible marker with a box.
	const blanks = page.locator(
		'[data-testid="blanks"] [data-slot="visitor-text-blank"]',
	);
	await expect(blanks).toHaveCount(5);
	for (let i = 0; i < 5; i++) {
		const box = await blanks.nth(i).boundingBox();
		expect(box.width, `blank ${i}`).toBeGreaterThan(20);
		expect(box.height, `blank ${i}`).toBeGreaterThan(10);
		expect(await blanks.nth(i).textContent()).toBe("(blank)");
	}
	await blanks.nth(3).click();
	await expect(page.getByRole("dialog")).toContainText(
		"500 characters, U+0020 x 500.",
	);
	await page.keyboard.press("Escape");
	// The title holds a hostile value and is text.
	expect(await page.title()).toBe(`${SCRIPT_TAG} | Hostile text`);

	// Nothing a value says became an element, a handler or a link.
	const made = await page.locator("main").evaluate((main) => {
		const bad = [];
		for (const el of main.querySelectorAll("*")) {
			const tag = el.tagName.toLowerCase();
			if (
				[
					"script",
					"img",
					"iframe",
					"object",
					"embed",
					"style",
					"form",
					"input",
					"textarea",
				].includes(tag) &&
				!el.closest("[data-slot=popover-content]")
			) {
				if (tag !== "input") bad.push(tag);
			}
			for (const name of el.getAttributeNames()) {
				if (name.startsWith("on")) bad.push(`${tag}[${name}]`);
				if (
					name === "href" &&
					!/^(\/|https:\/\/[a-z0-9.-]+$)/.test(el.getAttribute(name))
				) {
					bad.push(`${tag}[href=${el.getAttribute(name).slice(0, 40)}]`);
				}
			}
		}
		return bad;
	});
	expect(made).toEqual([]);

	// A referrer links only when it is a plain host, and then to https and the host.
	const hrefs = await page
		.locator('[data-testid="referrers"] a')
		.evaluateAll((links) => links.map((a) => a.getAttribute("href")));
	expect(hrefs.length).toBeGreaterThan(0);
	for (const href of hrefs) expect(href).toMatch(/^https:\/\/[a-z0-9.-]+$/);
	const rows = await page.locator('[data-testid="referrers"] tbody tr').count();
	expect(rows).toBeGreaterThan(hrefs.length);
	watch.expectClean(expect);
});

test("a long value opens whole from the keyboard and closes with Escape", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(harness(stack.origin));
	await page.waitForLoadState("networkidle");
	const trigger = page
		.locator('[data-testid="values"] button')
		.filter({ hasText: /^\/p{511}$/ });
	await expect(trigger).toHaveCount(1);
	await trigger.focus();
	await page.keyboard.press("Enter");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	expect(await dialog.textContent()).toBe(`/${"p".repeat(511)}`);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(trigger).toBeFocused();
	await page.keyboard.press("Space");
	await expect(dialog).toBeVisible();
	watch.expectClean(expect);
});

test("a long value opens whole by touch", async ({ browser, stack }) => {
	const context = await browser.newContext({
		hasTouch: true,
		isMobile: true,
		viewport: { width: 390, height: 844 },
	});
	await stack.signIn(context);
	const page = await context.newPage();
	const watch = await watchPolicy(page);
	await page.goto(harness(stack.origin));
	await page.waitForLoadState("networkidle");
	const trigger = page
		.locator('[data-testid="values"] button')
		.filter({ hasText: SCRIPT_TAG })
		.first();
	await trigger.scrollIntoViewIfNeeded();
	await trigger.tap();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	expect(await dialog.textContent()).toContain(SCRIPT_TAG);
	watch.expectClean(expect);
	await context.close();
});

test("charts draw hostile axis labels, legends and tooltips as text", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(harness(stack.origin));
	await page.waitForLoadState("networkidle");
	for (const id of ["chart-shown", "chart-hover", "chart-funnel"]) {
		const chart = page.locator(`[data-testid="${id}"]`);
		const tickLocator = chart.locator(".recharts-cartesian-axis-tick-value");
		// The chart is drawn in the browser after the page has loaded.
		await expect(tickLocator.first()).toBeVisible();
		const ticks = await tickLocator.allTextContents();
		expect(ticks.length, id).toBeGreaterThan(1);
		const foreign = await chart
			.locator("svg")
			.first()
			.evaluate((svg) =>
				[...svg.querySelectorAll("*")]
					.map((el) => el.tagName.toLowerCase())
					.filter((tag) =>
						[
							"script",
							"foreignobject",
							"a",
							"image",
							"iframe",
							"style",
						].includes(tag),
					),
			);
		expect(foreign, id).toEqual([]);
	}
	// The tooltip that is shown on load.
	const shown = page.locator(
		'[data-testid="chart-shown"] [data-slot="chart-tooltip"]',
	);
	await expect(shown).toBeVisible();
	// The tooltip that follows the pointer.
	const hover = page.locator('[data-testid="chart-hover"]');
	await hover.scrollIntoViewIfNeeded();
	const box = await hover.locator(".recharts-wrapper").boundingBox();
	await page.mouse.move(box.x + 70, box.y + box.height / 2);
	await page.mouse.move(box.x + 90, box.y + box.height / 2);
	const tip = hover.locator('[data-slot="chart-tooltip"]');
	await expect(tip).toBeVisible();
	for (const tooltip of [shown, tip]) {
		const label = await tooltip.locator("p").textContent();
		expect(label.startsWith("/")).toBe(true);
		const tags = await tooltip.evaluate((el) =>
			[...el.querySelectorAll("*")].map((child) => child.tagName.toLowerCase()),
		);
		expect(new Set(tags)).toEqual(new Set(["p", "ul", "li", "span"]));
	}
	// The legend names are the hostile event names, as text.
	const legend = await page
		.locator('[data-testid="chart-shown"] ul')
		.first()
		.textContent();
	expect(legend).toContain(SCRIPT_TAG);
	expect(legend).toContain(JS_URL);
	// The table under a chart has the same strings, whole.
	await page.locator('[data-testid="chart-shown"] summary').click();
	const cells = await page
		.locator('[data-testid="chart-shown"] tbody td:first-child')
		.allTextContents();
	expect(cells.some((cell) => cell.includes(SCRIPT_TAG))).toBe(true);
	watch.expectClean(expect);
});

test("the filter chips and the site switcher stay text under the policy, and the screenshots are taken", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	await page.goto(harness(stack.origin));
	await page.waitForLoadState("networkidle");
	const chips = page.getByRole("list", { name: "Filters" });
	await expect(chips).toBeVisible();
	expect(await chips.textContent()).toContain(SCRIPT_TAG);
	expect(await chips.locator("a").count()).toBe(3);
	for (const href of await chips
		.locator("a")
		.evaluateAll((links) => links.map((a) => a.getAttribute("href")))) {
		expect(href.startsWith("/kit/hostile?")).toBe(true);
	}
	watch.expectClean(expect);
	watch.clear();

	await screenshots(page, "hostile-text");
	expect(readdirSync(join(screensDir, "hostile-text")).sort()).toHaveLength(4);

	// The open site switcher, in both themes. The helper above loads the
	// address again for each shot, so an open menu is photographed by hand.
	const context = page.context();
	for (const theme of ["light", "dark"]) {
		await context.addCookies([
			{ name: "mm_theme", value: theme, url: stack.origin },
		]);
		await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.goto(harness(stack.origin));
		await page.waitForLoadState("networkidle");
		await page.getByRole("button", { name: /^Choose a site/ }).click();
		await expect(page.locator('a[href^="/s/demo-"]').first()).toBeVisible();
		await page.screenshot({
			path: join(screensDir, `hostile-text-switcher-${theme}.png`),
			animations: "disabled",
			caret: "hide",
			scale: "css",
		});
	}
	await context.clearCookies({ name: "mm_theme" });
	watch.expectClean(expect);
});
