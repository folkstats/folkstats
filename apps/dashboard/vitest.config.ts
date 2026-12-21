import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Next.js compiles the pages with its own settings (jsx is "preserve" in
// tsconfig.json), so the tests tell the transform to compile JSX itself.
// A test that needs a DOM says so with `@vitest-environment jsdom` on top.
export default defineConfig({
	oxc: { jsx: { runtime: "automatic" } },
	resolve: {
		alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
	},
	test: { setupFiles: ["./vitest.setup.ts"] },
});
