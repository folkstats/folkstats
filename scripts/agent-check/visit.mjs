import { setTimeout as wait } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { MAINSTREAM_BROWSER_USER_AGENTS } from "../../packages/core/dist/index.js";
import { quiet, signup } from "./checks.mjs";
export const agent = MAINSTREAM_BROWSER_USER_AGENTS[0];
export async function visit(origin, collector, site, home) {
	const browser = await chromium.launch({
		env: { HOME: home, PATH: process.env.PATH },
	});
	let unexpected = false;
	try {
		// Exercise the refusal cases with an intercepted collector first.
		// Only an independent granted journey is forwarded to the real server.
		async function open({ gpc = false, forward = false } = {}) {
			const context = await browser.newContext({
				serviceWorkers: "block",
				userAgent: agent,
			});
			const page = await context.newPage();
			page.setDefaultTimeout(5000);
			await page.addInitScript(() => {
				window.completedSignups = 0;
				window.addEventListener("signedup", () => window.completedSignups++);
			});
			if (gpc)
				await page.addInitScript(() =>
					Object.defineProperty(navigator, "globalPrivacyControl", {
						value: true,
					}),
				);
			const calls = [];
			await context.route("**/*", (route) => {
				const r = route.request(),
					u = new URL(r.url());
				if (
					r.method() === "GET" &&
					(u.origin === origin || r.url() === `${collector}/script.js`)
				)
					return route.continue();
				if (r.method() === "POST" && r.url() === `${collector}/api/event`) {
					try {
						const d = r.postDataJSON();
						if (
							d.site === site &&
							d.consent === true &&
							new URL(d.url).pathname === "/pricing" &&
							(d.type === "pageview" || d.type === "event")
						) {
							calls.push(d.type === "event" ? d.name : d.type);
							if (forward) return route.continue();
							return route.fulfill({
								status: 202,
								headers: { "access-control-allow-origin": "*" },
							});
						}
					} catch {}
				}
				unexpected = true;
				return route.abort();
			});
			await page.goto(`${origin}/pricing?utm_source=trial&utm_medium=email`);
			return { page, calls, close: () => context.close() };
		}
		const denied = await open();
		await quiet(denied.calls, []);
		await denied.page.click("#deny");
		await signup(denied.page);
		await quiet(denied.calls, []);
		await denied.page.reload();
		await quiet(denied.calls, []);
		await denied.page.click("#allow");
		await expect.poll(() => denied.calls).toEqual(["pageview"]);
		await denied.page.reload();
		await expect.poll(() => denied.calls).toEqual(["pageview", "pageview"]);
		await denied.page.click("#deny");
		await signup(denied.page);
		await quiet(denied.calls, ["pageview", "pageview"]);
		await denied.page.reload();
		await quiet(denied.calls, ["pageview", "pageview"]);
		await denied.page.goto(`${origin}/private/settings`);
		await denied.page.click("#allow");
		await wait(250);
		expect(denied.calls).toEqual(["pageview", "pageview"]);
		await denied.close();
		const gpc = await open({ gpc: true });
		await gpc.page.click("#allow");
		await signup(gpc.page);
		await wait(200);
		expect(gpc.calls).toEqual([]);
		await gpc.close();
		if (unexpected) throw Error();
		const good = await open({ forward: true });
		await quiet(good.calls, []);
		await good.page.click("#allow");
		await expect.poll(() => good.calls).toEqual(["pageview"]);
		// Avoid an equal timestamp for ordered funnel steps.
		await quiet(good.calls, ["pageview"], 1200);
		await signup(good.page);
		await expect.poll(() => good.calls).toEqual(["pageview", "signup"]);
		await wait(500);
		expect(good.calls).toEqual(["pageview", "signup"]);
		if (
			unexpected ||
			!(await good.page.evaluate(() => window.preferences.read() === "allow"))
		)
			throw Error();
	} finally {
		await browser.close();
	}
}
