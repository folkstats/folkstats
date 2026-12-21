// Every spec imports `test` and `expect` from here and not from
// @playwright/test, so every browser context has the guard against requests
// that leave the machine, and a flow that needs the seeded stack asks for the
// `stack` fixture. scripts/e2e-specs.test.mjs checks the imports.
import { test as base, expect } from "@playwright/test";
import { createGuard } from "./guard.mjs";
import { takeScreenshots } from "./screens.mjs";
import { ensureStack, ownerSession, signInContext } from "./stack.mjs";

export { expect };

export const test = base.extend({
	// Wraps newContext of the worker's browser, so a context made with
	// `browser.newContext()` or `browser.newPage()` is guarded as well as the
	// `context` and `page` fixtures.
	guard: [
		async ({ browser }, use) => {
			const guard = createGuard();
			const make = browser.newContext.bind(browser);
			browser.newContext = async (options) => {
				const context = await make({ deviceScaleFactor: 1, ...options });
				await guard.attach(context);
				return context;
			};
			await use(guard);
			browser.newContext = make;
		},
		{ scope: "worker", auto: true },
	],

	// Runs after every test. A request that left for another host fails it.
	outside: [
		async ({ guard }, use) => {
			guard.take();
			await use();
			const refused = guard.take();
			if (refused.length > 0) {
				throw new Error(
					`The page asked for ${refused.length} address(es) outside this machine, the first being ${refused[0]}`,
				);
			}
		},
		{ auto: true },
	],

	// The seeded stack, claimed by its owner (#47). `signIn(context)` puts the
	// owner's session cookie into a browser context, and `headers()` gives the
	// cookie and the CSRF token for a request to /v1. Both sign in again when
	// the session has ended.
	stack: [
		// Playwright reads the first argument's destructuring, so it stays.
		// biome-ignore lint/correctness/noEmptyPattern: Playwright needs the pattern
		async ({}, use) => {
			const stack = await ensureStack();
			await use({
				...stack,
				signIn: signInContext,
				headers: async () => (await ownerSession()).headers,
			});
		},
		{ scope: "worker" },
	],

	// biome-ignore lint/correctness/noEmptyPattern: Playwright needs the pattern
	screenshots: async ({}, use) => {
		await use(takeScreenshots);
	},
});
