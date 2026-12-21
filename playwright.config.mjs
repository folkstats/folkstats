// Needs a Chromium, and Docker for the skeleton spec only. Run with
// `pnpm test:e2e`, which builds the script the other specs serve first. It is
// not part of `pnpm test`. Playwright downloads its own Chromium with
// `pnpm exec playwright install chromium`. On a machine where that cannot
// run, set MM_CHROMIUM_PATH to a Chromium that is already installed.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this config does not run under turbo
import { defineConfig } from "@playwright/test";

const executablePath = process.env.MM_CHROMIUM_PATH;

export default defineConfig({
	testDir: "./e2e",
	// Setup clears what a killed run left. Teardown removes the stack and its
	// image once, in every outcome, and names the screenshots' folder.
	globalSetup: "./e2e/global-setup.mjs",
	globalTeardown: "./e2e/global-teardown.mjs",
	// One worker, so one stack. Building the image can take minutes.
	workers: 1,
	fullyParallel: false,
	retries: 0,
	timeout: 120_000,
	reporter: [["list"]],
	use: {
		...(executablePath ? { launchOptions: { executablePath } } : {}),
	},
});
