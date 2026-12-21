import { defineConfig } from "vitest/config";

// Tests for the files at the repository root. The stack test is separate,
// because it needs Docker. See vitest.stack.config.mjs.
export default defineConfig({
	test: { include: ["scripts/**/*.test.mjs"], exclude: ["scripts/stack/**"] },
});
