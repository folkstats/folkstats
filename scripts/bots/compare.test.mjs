import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `pnpm bots:compare` (#57) reads two lists over the network. It is a
 * development tool, so the part that fetches lives here under `scripts/` and
 * never in the server's sources, which are compiled into `dist` and into the
 * image. The comparison itself is `apps/server/src/bots/compare.ts`, which
 * touches no network and is tested there.
 */

const root = resolve(import.meta.dirname, "../..");
const serverSources = join(root, "apps/server/src");

/** Every file the server's build compiles: its sources, less the tests. */
function built(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) {
			if (relative(serverSources, path) === "testing") continue;
			out.push(...built(path));
		} else if (
			name.endsWith(".ts") &&
			!name.endsWith(".test.ts") &&
			!name.endsWith(".itest.ts")
		) {
			out.push(path);
		}
	}
	return out;
}

/** What a file that fetches one of the lists names. */
const LIST_HOSTS = [
	"raw.githubusercontent.com",
	"crawler-user-agents.json",
	"robots.json",
];

describe("the bot list comparison (#57)", () => {
	it("keeps the part that fetches the upstream lists out of the server's build", () => {
		const files = built(serverSources);
		expect(files.length).toBeGreaterThan(50);
		const fetching = files.filter((file) => {
			const text = readFileSync(file, "utf8");
			return LIST_HOSTS.some((host) => text.includes(host));
		});
		expect(fetching.map((file) => relative(root, file))).toEqual([]);
	});

	it("is a script under scripts/bots that the root command runs", () => {
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		expect(pkg.scripts["bots:compare"]).toContain(
			"node scripts/bots/compare.mjs",
		);
		const script = readFileSync(join(root, "scripts/bots/compare.mjs"), "utf8");
		expect(script).toContain("raw.githubusercontent.com");
	});
});
