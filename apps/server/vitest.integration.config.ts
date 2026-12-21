import { defineConfig } from "vitest/config";

/**
 * The most test files the integration suite runs at once (#218). Every file
 * makes its own scratch database on the one Postgres, and the machine is
 * often shared with other work, so the number of cores says little about
 * what is free. Measured on 2026-12-10 on 10 cores, with other sessions
 * running beside it: vitest's own default took 199 s and its slowest test
 * came within 3 s of its limit, 6 at once failed 7 tests on their limits, 4
 * at once took 204 s with the same test at less than half its limit, and 2 at
 * once took 242 s. The largest files start first, so the longest of them,
 * which takes minutes by itself, sets the time in every case. The table is
 * on #218. `src/integration-suite.test.ts` fails when the cap is gone.
 */
export const WORKERS = 4;

// The integration suite needs a Postgres named by TEST_DATABASE_URL. It is
// not part of `pnpm test`. Run it with `pnpm test:integration`.
export default defineConfig({
	test: {
		include: ["src/**/*.itest.ts"],
		globalSetup: ["src/testing/integration-setup.ts"],
		// Fails a file that raises a limit and is not on its list (#218).
		setupFiles: ["src/testing/limits-setup.ts"],
		testTimeout: 30_000,
		hookTimeout: 30_000,
		maxWorkers: WORKERS,
	},
});
