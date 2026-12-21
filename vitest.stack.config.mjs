import { defineConfig } from "vitest/config";

// The stack test builds the image and starts the containers, so it needs
// Docker. It is not part of `pnpm test`. Run it with `pnpm test:stack`.
export default defineConfig({
	test: {
		include: ["scripts/stack/**/*.test.mjs"],
		testTimeout: 60_000,
		hookTimeout: 900_000,
		fileParallelism: false,
	},
});
