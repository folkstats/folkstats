// @vitest-environment node
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The dashboard's `typecheck` script (#315). Next.js writes the route types
 * to `.next/types`, and `tsconfig.json` includes them, so the typecheck also
 * checks every page and layout against its route. Those files name the pages
 * that existed when they were written, by a build, a dev server or
 * `next typegen`, and go stale on a branch switch.
 *
 * Each test runs the script as written in `package.json`, with the
 * dashboard's own `tsconfig.json`, on a small app in a scratch folder, after
 * leaving that folder's `.next` in a given state. No build runs.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as {
	scripts: Record<string, string>;
};
const tsconfig = JSON.parse(
	readFileSync(join(here, "tsconfig.json"), "utf8"),
) as Record<string, unknown>;

// typegen loads Next.js and its compiler, then tsc runs. Seconds each on a
// quiet machine, so a test gets a minute.
const LIMIT_MS = 60_000;

/** The packages the app and Next.js need, from where the dashboard finds them. */
const fromDashboard = createRequire(join(here, "package.json"));
const fromRoot = createRequire(join(repoRoot, "package.json"));
const PACKAGES: [string, NodeJS.Require][] = [
	["next", fromDashboard],
	["react", fromDashboard],
	["react-dom", fromDashboard],
	["@types/react", fromDashboard],
	["@types/react-dom", fromDashboard],
	["@types/node", fromRoot],
	["typescript", fromRoot],
];
const packageDir = (name: string, from: NodeJS.Require) =>
	dirname(realpathSync(from.resolve(`${name}/package.json`)));

const PATH = [
	join(here, "node_modules/.bin"),
	join(repoRoot, "node_modules/.bin"),
	process.env.PATH,
].join(":");

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0))
		rmSync(folder, { recursive: true, force: true });
});

const ROOT_LAYOUT = `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
	return (<html lang="en"><body>{children}</body></html>);
}
`;
const PAGE = "export default function Page() {\n\treturn <p>page</p>;\n}\n";

/** A scratch app with the dashboard's tsconfig and the given pages. */
function scratchApp(pages: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "mm-typecheck-"));
	folders.push(dir);
	for (const [name, from] of PACKAGES) {
		const link = join(dir, "node_modules", name);
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(packageDir(name, from), link, "dir");
	}
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ private: true, type: "module" }),
	);
	writeFileSync(
		join(dir, "tsconfig.json"),
		JSON.stringify({
			...tsconfig,
			extends: join(repoRoot, "tsconfig.base.json"),
		}),
	);
	writeFile(dir, "app/layout.tsx", ROOT_LAYOUT);
	for (const [path, text] of Object.entries(pages)) writeFile(dir, path, text);
	return dir;
}

function writeFile(dir: string, path: string, text: string) {
	mkdirSync(dirname(join(dir, path)), { recursive: true });
	writeFileSync(join(dir, path), text);
}

/** Runs a command in the scratch app as pnpm runs a script, through sh. */
function run(dir: string, command: string) {
	const result = spawnSync("sh", ["-c", command], {
		cwd: dir,
		encoding: "utf8",
		// CI stops Next.js from installing a package it misses, so a broken
		// scratch app fails here and never reaches the network.
		env: { ...process.env, PATH, CI: "1", NEXT_TELEMETRY_DISABLED: "1" },
	});
	return {
		status: result.status,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
	};
}

const typecheck = (dir: string) => run(dir, pkg.scripts.typecheck as string);

/** Writes the route types for the app as it is now, as a build would. */
function generateTypes(dir: string) {
	const result = run(dir, "next typegen");
	expect(result.output).toContain("Types generated");
	expect(result.status).toBe(0);
}

describe("the dashboard's typecheck", () => {
	it(
		"passes after a page the route types name was removed",
		() => {
			const dir = scratchApp({
				"app/page.tsx": PAGE,
				"app/s/[slug]/gone/page.tsx": PAGE,
			});
			generateTypes(dir);
			expect(
				readFileSync(join(dir, ".next/types/validator.ts"), "utf8"),
			).toContain("app/s/[slug]/gone/page.js");
			rmSync(join(dir, "app/s"), { recursive: true });

			// The plain compiler reads the stale file, which is the failure of #315.
			const plain = run(dir, "tsc --noEmit");
			expect(plain.output).toContain(
				"Cannot find module '../../app/s/[slug]/gone/page.js'",
			);
			expect(plain.status).not.toBe(0);

			const result = typecheck(dir);
			expect(result.output).not.toContain("error TS");
			expect(result.status).toBe(0);
		},
		LIMIT_MS,
	);

	it(
		"checks a page added since the route types were written",
		() => {
			const dir = scratchApp({ "app/page.tsx": PAGE });
			generateTypes(dir);
			// A page with no default export is not a page, and only the route
			// types say so.
			writeFile(dir, "app/added/page.tsx", "export const notAPage = 1;\n");

			expect(run(dir, "tsc --noEmit").status).toBe(0);

			const result = typecheck(dir);
			expect(result.output).toContain("app/added/page");
			expect(result.status).not.toBe(0);
		},
		LIMIT_MS,
	);

	it(
		"checks a layout's params on a fresh clone, with no .next at all",
		() => {
			const dir = scratchApp({
				"app/page.tsx": PAGE,
				"app/s/[slug]/page.tsx": PAGE,
				"app/s/[slug]/layout.tsx": `import type { ReactNode } from "react";
export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{ nope: string }> }) {
	const { nope } = await params;
	return <div title={nope}>{children}</div>;
}
`,
			});
			expect(existsSync(join(dir, ".next"))).toBe(false);

			expect(run(dir, "tsc --noEmit").status).toBe(0);

			const result = typecheck(dir);
			expect(result.output).toContain(
				"Property 'nope' is missing in type '{ slug: string; }'",
			);
			expect(result.status).not.toBe(0);
		},
		LIMIT_MS,
	);

	it(
		"ignores a stray file left in .next/types by another version of Next.js",
		() => {
			const dir = scratchApp({ "app/page.tsx": PAGE });
			generateTypes(dir);
			// It points at a page that is gone. A reference, and not an import,
			// so the dashboard's guards do not read it as one of this file's own.
			writeFile(
				dir,
				".next/types/app/gone/page.ts",
				'/// <reference path="../../../../app/gone/page.tsx" />\nexport {};\n',
			);

			const plain = run(dir, "tsc --noEmit");
			expect(plain.output).toContain("app/gone/page.tsx");
			expect(plain.status).not.toBe(0);

			const result = typecheck(dir);
			expect(result.output).not.toContain("error TS");
			expect(result.status).toBe(0);
			expect(existsSync(join(dir, ".next/types/app"))).toBe(false);
		},
		LIMIT_MS,
	);
});
