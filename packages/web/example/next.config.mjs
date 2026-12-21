// The example app of the npm module (#86), run by e2e/next-app.spec.mjs. It
// is the tested form of the first-party proxy recipe in the package README:
// two rewrites send the script and the event endpoint to the metrics server,
// so the page loads and sends everything from its own origin.
//
// Next.js reads rewrites when it builds, so the address of the metrics server
// is read from the environment of `next build`. The test builds the app with
// the address of its loopback stand-in.
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this config does not run under turbo
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const metrics = process.env.MM_EXAMPLE_METRICS_URL || "http://127.0.0.1:3210";

export default {
	poweredByHeader: false,
	// The repository is the root, so Next.js finds the workspace's packages.
	outputFileTracingRoot: resolve(here, "../../.."),
	turbopack: { root: resolve(here, "../../..") },
	async rewrites() {
		return [
			{ source: "/script.js", destination: `${metrics}/script.js` },
			{ source: "/api/event", destination: `${metrics}/api/event` },
		];
	},
};
