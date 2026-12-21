import { copyFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	PHASE_DEVELOPMENT_SERVER,
	PHASE_PRODUCTION_BUILD,
} from "next/constants.js";

const here = dirname(fileURLToPath(import.meta.url));

/** The paths the server owns. In development the dev server sends them on. */
export const SERVER_PATHS = [
	"/v1/:path*",
	"/api/event",
	"/script.js",
	"/health",
];

/** The rewrites for development. Production has none, the server answers those paths. */
export function developmentRewrites(env = process.env) {
	const target = env.METRICS_API_URL || "http://127.0.0.1:3210";
	return SERVER_PATHS.map((source) => ({
		source,
		destination: `${target}${source}`,
	}));
}

export default function config(phase) {
	if (phase === PHASE_DEVELOPMENT_SERVER || phase === PHASE_PRODUCTION_BUILD)
		copyFileSync(
			resolve(here, "../../docs/bot-detection.md"),
			resolve(here, "public/bot-detection.md"),
		);
	return {
		// A self-contained server for the container image.
		output: "standalone",
		// Trace files from the repository root, so the workspace is found.
		outputFileTracingRoot: resolve(here, "../.."),
		poweredByHeader: false,
		...(phase === PHASE_DEVELOPMENT_SERVER
			? { rewrites: async () => developmentRewrites() }
			: {}),
	};
}
