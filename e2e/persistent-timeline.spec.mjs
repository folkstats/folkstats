import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures.mjs";
import { publisher } from "./persistent-proxy.mjs";

// A loopback-only publisher in Chromium. Forward just the site's cookie.
// The dashboard runs at 127.0.0.1, separate from the publisher on persistent-timeline.test.
test("a persistent site can use one first-party cookie across loads and explains the timeline (#99)", async ({
	stack,
	page,
	screenshots,
}) => {
	const auth = await stack.headers();
	const write = async (path, body, method = "POST") =>
		fetch(stack.origin + path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const response = await write("/v1/sites", {
		slug: `visit-${randomUUID().slice(0, 8)}`,
		name: "Journal",
		hostnames: ["persistent-timeline.test"],
		settings: {
			analytics_mode: "extended",
			identity_mode: "persistent",
			bots: "stop",
			require_consent: true,
		},
	});
	expect(response.status).toBe(201);
	const site = await response.json();
	const path = `/v1/sites/${site.id}`;
	try {
		const cookie = await publisher(page, stack, site);
		await page.goto("https://persistent-timeline.test/");
		expect(Boolean(await cookie())).toBe(false);
		const grant = async () => {
			await page.evaluate(() => window.folkstats.consent(true));
			await expect.poll(async () => !!(await cookie())).toBe(true);
			return page.evaluate(() => window.folkstats.ids());
		};
		const ids = await grant();
		expect(Boolean(ids)).toBe(true);
		const first = await cookie();
		expect(first.httpOnly && first.secure).toBe(true);
		expect(await page.evaluate(() => document.cookie)).toBe("");
		await page.reload();
		const next = await grant();
		expect(ids.visitor_id === next?.visitor_id).toBe(true);
		expect((await cookie())?.value === first.value).toBe(true);
		await page.evaluate(() => window.folkstats.consent(false));
		await expect.poll(async () => !!(await cookie())).toBe(false);
		// ids() can resolve as soon as the session opens, before the event
		// buffer is visible to journey reads.
		await expect
			.poll(
				async () => {
					const result = await write(`${path}/query/journey`, {
						type: "visitor",
						actor: ids.visitor_id,
					});
					expect(result.status).toBe(200);
					const journey = await result.json();
					return journey.items.flatMap((row) => row.steps ?? []).length;
				},
				{ timeout: 30000 },
			)
			.toBe(2);
		await stack.signIn(page.context());
		await page.goto(
			`${stack.origin}/s/${site.slug}/timeline?type=visitor&actor=${ids.visitor_id}`,
		);
		await page.getByRole("button", { name: "About visitor history" }).hover();
		await expect(page.getByRole("tooltip")).toContainText(
			"A visitor cookie can join visits on different days.",
		);
		await page.keyboard.press("Escape");
		await expect(page.getByTestId("override")).toContainText(
			"Automatic classification",
		);
		await page
			.getByRole("button", { name: "About traffic classification" })
			.hover();
		await expect(page.getByRole("tooltip")).toContainText(
			"People can share a visitor ID",
		);
		await page.keyboard.press("Escape");
		await page.getByTestId("override").locator("summary").click();
		await expect(
			page.getByText(/Discarded events cannot be recovered/),
		).toBeVisible();
		await screenshots(page, "persistent-timeline");
	} finally {
		expect((await write(path, { archived: true }, "PATCH")).ok).toBe(true);
	}
});
