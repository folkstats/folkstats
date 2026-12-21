import { randomBytes, randomUUID } from "node:crypto";
import { backend } from "../examples/recipes/backend.mjs";
import {
	probeApp,
	probeBackend,
	verifySample,
} from "./consent-verification.mjs";
import { expect, test } from "./fixtures.mjs";

// Run the diagnostic against broken copies of the adapter. Keep all
// mutations in memory and intercept even attempted sends before ingest.
const defects = [
	["never loads", "grant", "init({", "return; init({"],
	[
		"grants on load",
		"fresh",
		"connectConsent(tool, consent);",
		"connectConsent(tool, consent); consent(true);",
	],
	[
		"duplicates a view",
		"grant",
		"connectConsent(tool, consent);",
		"connectConsent(tool, value=>{consent(value); if(value) navigator.sendBeacon(endpoint,JSON.stringify({type:'pageview',url:location.href,consent:true,site}));});",
	],
	[
		"continues after withdrawal",
		"withdrawal",
		"connectConsent(tool, consent);",
		"connectConsent(tool, value=>{ if(value) consent(true); });",
	],
	[
		"loses withdrawal on reload",
		"after_withdrawal",
		"sessionStorage.removeItem(key);",
		"if(value==='deny'&&sessionStorage.getItem(key)==='allow')addEventListener('pagehide',()=>sessionStorage.setItem(key,'allow')); sessionStorage.removeItem(key);",
	],
	[
		"requests IDs before grant",
		"fresh",
		"connectConsent(tool, consent);",
		"connectConsent(tool, consent);fetch(endpoint+'?site='+site);",
	],
	[
		"writes an identifier",
		"fresh",
		"let blocked = false;",
		"let blocked = false; localStorage.setItem('visitor','unexpected');",
	],
];
for (const [label, step, before, after] of defects) {
	test(`detects a sample that ${label} (#410)`, async ({ page }) => {
		const collector = "http://127.0.0.1:32109";
		await page.route(`${collector}/**`, (route) =>
			route.fulfill({
				status: 200,
				json: { ids: { visitor_id: "a".repeat(32), session_id: randomUUID() } },
				headers: { "access-control-allow-origin": "*" },
			}),
		);
		await page.route("**/app.js", async (route) => {
			const loaded = await route.fetch();
			const code = await loaded.text();
			expect(code.includes(before)).toBe(true);
			await route.fulfill({
				response: loaded,
				body: code.replace(before, after),
			});
		});
		const result = await probeApp(page, collector, {
			site: `mm_${randomBytes(16).toString("hex")}`,
		});
		expect(result[step]).toBe(false);
	});
}
test("detects a backend bypass even when billing still works (#410)", async () => {
	const result = await probeBackend((options) => ({
		...backend(options),
		event: () => options.ingest.track({}),
	}));
	expect(result.backend_event).toBe(false);
	expect(result.backend_payment).toBe(true);
});
test("detects optional attribution that survives withdrawal (#410)", async () => {
	const result = await probeBackend((options) => ({
		...backend(options),
		checkout: () => async (invoice, settle) => {
			await settle(invoice);
			await options.revenue.revenue({
				livemode: false,
				userId: options.userId,
			});
		},
	}));
	expect(result.backend_payment).toBe(false);
	expect(result.backend_identify).toBe(true);
});
test("verifies the cookieless SPA, backend and an independent HTTPS cookie fixture (#410)", async ({
	browser,
	stack,
}) => {
	test.setTimeout(300_000);
	const reports = await verifySample(browser, stack);
	expect(
		reports.map(({ browser, backend, persistent }) => [
			browser,
			backend,
			persistent,
		]),
	).toEqual([
		["pass", "pass", "skip"],
		["blind", "blind", "pass"],
	]);
});
