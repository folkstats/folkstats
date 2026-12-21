import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Two guards on the dashboard's source. See the four statements about each in
 * the pull request for #23.
 *
 * 1. No database. The dashboard lists no database package or server package
 *    as a dependency, imports none, no import resolves outside apps/dashboard,
 *    and no source names a database address.
 * 2. No request outside the generated client. Only the one module in
 *    API_MODULES touches the network. The three forms of #47 and the pin
 *    form of #147 post to the server, as does the traffic decision form.
 *    The privacy controls (#408, #411) use a dedicated preview, save and review
 *    client in that module. Every route the client is called with is
 *    in apps/server/openapi.json. No source holds another host, a remote font,
 *    a route handler, a middleware or a server action.
 *
 * The scan reads the raw text of each file and does not strip comments, so a
 * `//` or a `/*` inside a string cannot hide code from it. The price is that
 * a comment that names one of the refused things is flagged too, so the
 * comments in the dashboard's source do not name them.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const SELF = "guards.test.ts";

/** The only files that may create the client and name the API's address. */
export const API_MODULES = ["lib/api/server.ts"];

const FORBIDDEN_PACKAGES = [
	"postgres",
	"@types/pg",
	"kysely",
	"knex",
	"slonik",
	"typeorm",
	"sequelize",
	"drizzle-orm",
	"@prisma/client",
	"prisma",
	"mysql2",
	"better-sqlite3",
	"sqlite3",
	"mongodb",
	"redis",
	"ioredis",
	"@vercel/postgres",
	"@neondatabase/serverless",
	"@electric-sql/pglite",
	"@databases/pg",
	"@folkstats/server",
];
/** `pg`, `pg-pool`, `pg-native`, `pg-promise`, `pg-query-stream` and the like. */
const isPgFamily = (name: string) => name === "pg" || name.startsWith("pg-");

/** Bare specifiers a file may use without the package listing them. */
const UNLISTED_OK = ["vitest"];

/** Modules that make a request, other than the generated client. */
const NETWORK_PACKAGES = [
	"http",
	"https",
	"http2",
	"net",
	"tls",
	"dgram",
	"dns",
	"child_process",
	"node:http",
	"node:https",
	"node:http2",
	"node:net",
	"node:tls",
	"node:dgram",
	"node:dns",
	"node:child_process",
	"undici",
	"axios",
	"got",
	"ky",
	"node-fetch",
	"swr",
	"@tanstack/react-query",
	"openapi-fetch",
	"next/font",
];

const SKIPPED_DIRS = new Set([
	"node_modules",
	".next",
	".turbo",
	"dist",
	".git",
]);
/** Written by Next.js, and not tracked. */
const GENERATED = new Set(["next-env.d.ts"]);
const SOURCE = /\.(?:[cm]?[jt]sx?|css)$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
/** A file name that would add an HTTP surface of the dashboard's own. */
const SURFACE_FILE =
	/(^|\/)(route|middleware|proxy)\.[cm]?[jt]sx?$|(^|\/)pages\/api\//;
/** Configuration files that run in Node at build time, not in the page. */
const CONFIG_FILES = new Set([
	"next.config.mjs",
	"postcss.config.mjs",
	"vitest.config.ts",
	"vitest.setup.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		if (SKIPPED_DIRS.has(entry) || GENERATED.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) walk(full, out);
		else if (SOURCE.test(entry) || entry === "package.json") out.push(full);
	}
	return out;
}

/** Every source file of the dashboard, as paths relative to it. */
export function dashboardFiles(): string[] {
	return walk(here).map((file) => relative(here, file));
}

const read = (rel: string) => readFileSync(join(here, rel), "utf8");

/** The module specifiers a file names. */
export function specifiersOf(text: string): string[] {
	const found: string[] = [];
	const patterns = [
		/\b(?:import|export)\b[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
		/\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
		/@import\s+["']([^"']+)["']/g,
		/@import\s+url\(\s*["']?([^"')]+)/g,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) found.push(match[1] as string);
	}
	return found;
}

const isPackage = (spec: string, name: string) =>
	spec === name || spec.startsWith(`${name}/`);

/** The package a bare specifier names, `@scope/name` or `name`. */
export function packageOf(spec: string): string {
	const parts = spec.split("/");
	return spec.startsWith("@")
		? parts.slice(0, 2).join("/")
		: (parts[0] as string);
}

// Guard 1, no database

type Manifest = Record<string, Record<string, string> | undefined>;
const KINDS = [
	"dependencies",
	"devDependencies",
	"peerDependencies",
	"optionalDependencies",
];

function declared(manifest: string): Set<string> {
	const json = JSON.parse(manifest) as Manifest;
	return new Set(KINDS.flatMap((kind) => Object.keys(json[kind] ?? {})));
}

const isForbidden = (name: string) =>
	isPgFamily(name) || FORBIDDEN_PACKAGES.includes(name);

/** The names in a package.json that are forbidden, in any kind of dependency. */
export function forbiddenDependencies(manifest: string): string[] {
	return [...declared(manifest)].filter(isForbidden);
}

/** The `paths` aliases of the dashboard's tsconfig, as prefix to directory. */
export function aliasesOf(tsconfig: string): [string, string][] {
	const json = JSON.parse(tsconfig) as {
		compilerOptions?: { paths?: Record<string, string[]> };
	};
	return Object.entries(json.compilerOptions?.paths ?? {}).flatMap(
		([pattern, targets]) =>
			pattern.endsWith("*") && targets[0]?.endsWith("*")
				? [[pattern.slice(0, -1), targets[0].slice(0, -1)] as [string, string]]
				: [],
	);
}

const aliases = aliasesOf(readFileSync(join(here, "tsconfig.json"), "utf8"));
const listed = declared(readFileSync(join(here, "package.json"), "utf8"));

/**
 * The reasons a file reaches for the database or for code outside the
 * dashboard. An alias from tsconfig is resolved first, so `@/../server/x`
 * is the path it is. A path that leaves apps/dashboard is refused whatever it
 * points at. A bare specifier must be a package the dashboard lists.
 */
export function databaseReasons(
	rel: string,
	text: string,
	options: {
		root?: string;
		aliases?: [string, string][];
		listed?: Set<string>;
	} = {},
): string[] {
	const root = options.root ?? here;
	const useAliases = options.aliases ?? aliases;
	const useListed = options.listed ?? listed;
	const reasons: string[] = [];
	for (const spec of specifiersOf(text)) {
		const alias = useAliases.find(([prefix]) => spec.startsWith(prefix));
		let path: string | null = null;
		if (alias) path = resolve(root, alias[1] + spec.slice(alias[0].length));
		else if (spec.startsWith(".")) path = resolve(root, dirname(rel), spec);
		else if (spec.startsWith("/")) path = spec;
		if (path !== null) {
			if (
				relative(root, path).startsWith("..") ||
				isAbsolute(relative(root, path))
			)
				reasons.push(`imports ${spec}, which is outside the dashboard`);
			continue;
		}
		if (spec.startsWith("node:")) continue;
		const name = packageOf(spec);
		if (isForbidden(name)) reasons.push(`imports ${spec}`);
		else if (!useListed.has(name) && !UNLISTED_OK.includes(name))
			reasons.push(`imports ${spec}, which package.json does not list`);
	}
	if (/DATABASE_URL|POSTGRES_PASSWORD|postgres(?:ql)?:\/\//.test(text))
		reasons.push("names a database address");
	return reasons;
}

// Guard 2, no request outside the generated client

const METHODS = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|request";
// Recognize a literal method in dot or bracket notation. Keep a direct
// call even without a complete literal path so it fails closed. Computed
// method names and calls through aliases are outside this text scan.
const CALL = new RegExp(
	String.raw`(?:\.\s*(${METHODS})|\[\s*[\x60"'](${METHODS})[\x60"']\s*\])` +
		String.raw`\s*(?:\?\.\s*)?(?:<[^>]*>)?\(\s*` +
		String.raw`(?:([\x60"'])([^\x60"']+)\3(?=\s*[,)]))?`,
	"g",
);

/** The reasons a source file makes, or could make, a request on its own. */
export function requestReasons(text: string): string[] {
	// A route written as the argument of a client call is checked against the
	// document by `unlistedCalls`, so it is not a stray address.
	const outsideCalls = text.replace(CALL, "");
	const reasons: string[] = [];
	const checks: [string, RegExp, boolean?][] = [
		// The bare word, so a reference, a call, a destructuring and a string key all count.
		["names fetch", /(?<![\w$-])fetch(?![\w$-])/],
		["uses XMLHttpRequest", /\bXMLHttpRequest\b/],
		["uses sendBeacon", /\bsendBeacon\b/],
		["uses EventSource", /\bEventSource\b/],
		["uses WebSocket", /\bWebSocket\b/],
		["builds a Request", /\bnew\s+Request\b/],
		["names the API address", /METRICS_API_URL/],
		["names a base address", /\bbaseUrl\b/],
		["sets headers", /\bheaders\s*:/],
		["creates a client", /\bcreateApiClient\b/],
		["names an API path", /["'`]\/(?:v1|api)\//, true],
		["names another host", /https?:\/\/(?!www\.w3\.org\/)/],
		[
			"names another host",
			/(?<![\w.:/-])\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?![\w-])/i,
		],
		["is a server action", /["']use server["']/],
	];
	for (const [reason, pattern, skipCalls] of checks) {
		if (
			pattern.test(skipCalls ? outsideCalls : text) &&
			!reasons.includes(reason)
		)
			reasons.push(reason);
	}
	for (const spec of specifiersOf(text)) {
		if (NETWORK_PACKAGES.some((name) => isPackage(spec, name)))
			reasons.push(`imports ${spec}`);
		if (isPackage(spec, "@folkstats/api-client"))
			reasons.push(`imports ${spec}`);
		if (/^(?:https?:)?\/\//.test(spec)) reasons.push(`imports ${spec}`);
	}
	return reasons;
}

/** The method and path of each call made on the generated client. */
export function clientCalls(text: string): { method: string; path: string }[] {
	return [...text.matchAll(CALL)].map((match) => ({
		method: (match[1] ?? match[2] ?? "").toLowerCase(),
		path:
			match[1] === "request" || match[2] === "request"
				? "(use a direct method)"
				: match[4] && !match[4].includes("${")
					? match[4]
					: "(computed path)",
	}));
}

/** The calls whose route is not in the OpenAPI document. */
export function unlistedCalls(
	text: string,
	paths: Record<string, Record<string, unknown>>,
): string[] {
	return clientCalls(text)
		.filter(({ method, path }) => paths[path]?.[method] === undefined)
		.map(({ method, path }) => `${method.toUpperCase()} ${path}`);
}

const files = dashboardFiles();
const sources = files.filter(
	(rel) => rel !== "package.json" && rel !== SELF && !TEST_FILE.test(rel),
);
const pageSources = sources.filter(
	(rel) => !API_MODULES.includes(rel) && !CONFIG_FILES.has(rel),
);
const openapi = JSON.parse(
	readFileSync(join(repoRoot, "apps/server/openapi.json"), "utf8"),
) as { paths: Record<string, Record<string, unknown>> };

describe("the dashboard scan", () => {
	it("looks at real source, the client module among it", () => {
		expect(files).toContain("package.json");
		expect(sources).toContain("app/page.tsx");
		expect(sources).toContain("app/globals.css");
		expect(sources).toContain("lib/api/server.ts");
		expect(sources).toContain("components/charts/time-series.tsx");
		expect(pageSources).not.toContain("lib/api/server.ts");
		expect(pageSources.length).toBeGreaterThan(15);
		console.log(
			`dashboard guards: scanned ${sources.length} source files, ${pageSources.length} of them outside the client module`,
		);
	});

	it("reads the alias from tsconfig and the dependencies from package.json", () => {
		expect(aliases).toEqual([["@/", "./"]]);
		expect(listed.has("next")).toBe(true);
		expect(listed.has("@folkstats/api-client")).toBe(true);
	});
});

describe("guard 1, the dashboard has no database access", () => {
	it("lists no database or server package as a dependency", () => {
		expect(forbiddenDependencies(read("package.json"))).toEqual([]);
	});

	it("imports no database package, nothing outside the dashboard and no unlisted package, and names no database address", () => {
		const found = files
			.filter((rel) => rel !== "package.json" && rel !== SELF)
			.flatMap((rel) =>
				databaseReasons(rel, read(rel)).map((reason) => `${rel} ${reason}`),
			);
		expect(found).toEqual([]);
	});

	it("sees each way of reaching the database that it has a branch for", () => {
		const manifest = (deps: object) => JSON.stringify(deps);
		expect(
			forbiddenDependencies(manifest({ dependencies: { pg: "1" } })),
		).toEqual(["pg"]);
		expect(
			forbiddenDependencies(manifest({ dependencies: { "pg-pool": "1" } })),
		).toEqual(["pg-pool"]);
		expect(
			forbiddenDependencies(
				manifest({ devDependencies: { kysely: "1", react: "1" } }),
			),
		).toEqual(["kysely"]);
		expect(
			forbiddenDependencies(
				manifest({ dependencies: { postgres: "1", slonik: "1" } }),
			),
		).toEqual(["postgres", "slonik"]);
		expect(
			forbiddenDependencies(
				manifest({ dependencies: { "@folkstats/server": "workspace:*" } }),
			),
		).toEqual(["@folkstats/server"]);
		const ok = new Set(["next", "react", "pg-looks-fine-but-is-not"]);
		const reasons = (text: string, rel = "app/page.tsx") =>
			databaseReasons(rel, text, { aliases: [["@/", "./"]], listed: ok });
		expect(reasons(`import { Pool } from "pg";`)).not.toEqual([]);
		expect(reasons(`import { Kysely } from 'kysely'`)).not.toEqual([]);
		expect(reasons(`import x from "pg/lib/client";`)).not.toEqual([]);
		expect(reasons(`import x from "pg-pool";`)).not.toEqual([]);
		expect(reasons(`export * from "@folkstats/server";`)).not.toEqual([]);
		expect(reasons(`const m = await import("postgres");`)).not.toEqual([]);
		expect(reasons(`const m = require("pg");`)).not.toEqual([]);
		expect(
			reasons(`import { app } from "../../server/src/app.js";`),
		).not.toEqual([]);
		expect(
			reasons(
				`import { app } from "../../../apps/server/src/app";`,
				"app/s/x.ts",
			),
		).not.toEqual([]);
		// An alias is resolved first. This path leaves the dashboard.
		expect(
			reasons(`import * as server from "@/../server/src/log";`),
		).not.toEqual([]);
		expect(
			reasons(`import x from "@/../../packages/core/src/index";`),
		).not.toEqual([]);
		expect(reasons(`import x from "/etc/passwd";`)).not.toEqual([]);
		// A package the dashboard does not list.
		expect(reasons(`import x from "left-pad";`)).not.toEqual([]);
		expect(
			reasons(`const url = process.env.METRICS_DATABASE_URL;`),
		).not.toEqual([]);
		expect(reasons(`const u = "postgres://u@h/db";`)).not.toEqual([]);
		expect(reasons(`const u = "postgresql://u@h/db";`)).not.toEqual([]);
		// And what is fine.
		expect(
			reasons(`import { x } from "./y";\nimport { cn } from "@/lib/utils";`),
		).toEqual([]);
		expect(
			reasons(
				`import Link from "next/link";\nimport { readFileSync } from "node:fs";`,
			),
		).toEqual([]);
		expect(reasons(`import { x } from "../lib/y";`, "app/a/b.ts")).toEqual([]);
	});
});

describe("standalone composition (#628)", () => {
	it("rejects private presentation inputs and imports in the standalone dashboard", () => {
		const unexpected = sources.filter(
			(rel) =>
				/x-folkstats-(cloud|billing|search)|mm_render|Folkstats Cloud|\/billing\b|["'` ]\/onboarding\b/.test(
					read(rel),
				) ||
				specifiersOf(read(rel)).some((name) =>
					name.split("/").includes("cloud"),
				),
		);
		expect(unexpected).toEqual([]);
	});
});
describe("guard 2, no request outside the generated client", () => {
	it("makes no request, and names no address, in any source outside the client module", () => {
		const found = pageSources.flatMap((rel) =>
			requestReasons(read(rel)).map((reason) => `${rel} ${reason}`),
		);
		expect(found).toEqual([]);
	});

	it("has no route handler, middleware, proxy or page route of its own", () => {
		expect(files.filter((rel) => SURFACE_FILE.test(rel))).toEqual([]);
		expect(SURFACE_FILE.test("app/x/route.ts")).toBe(true);
		expect(SURFACE_FILE.test("middleware.ts")).toBe(true);
		expect(SURFACE_FILE.test("src/proxy.ts")).toBe(true);
		expect(SURFACE_FILE.test("pages/api/hello.ts")).toBe(true);
		expect(SURFACE_FILE.test("app/x/route.test.ts")).toBe(false);
		expect(SURFACE_FILE.test("lib/proxy-like.ts")).toBe(false);
	});

	it("calls only routes that are in the OpenAPI document", () => {
		const found = sources.flatMap((rel) =>
			unlistedCalls(read(rel), openapi.paths).map((call) => `${rel} ${call}`),
		);
		const calls = sources.flatMap((rel) => clientCalls(read(rel)));
		process.stdout.write(
			`Surface parity (#71) · ${sources.length} dashboard source files, ${calls.length} client calls, ${new Set(calls.map((c) => `${c.method} ${c.path}`)).size} distinct operations.\n`,
		);
		expect(found).toEqual([]);
	});
	it("knows the document, and the routes the pages call are in it", () => {
		expect(Object.keys(openapi.paths)).toContain("/v1/sites/summary");
		const [beforePrivacy, forms, ...extra] = read("lib/api/server.ts").split(
			"export function privacyApi(",
		);
		expect(extra).toEqual([]);
		const [controls, markerAndCreate, ...more] = (forms ?? "").split(
			"export function markerApi(",
		);
		expect(more).toEqual([]);
		const [beforeCreate, create, ...remainingCreate] = (
			markerAndCreate ?? ""
		).split("export function createSiteApi(");
		const [markers, funnels, ...extraFunnels] = (beforeCreate ?? "").split(
			"export function funnelApi(",
		);
		expect(extraFunnels).toEqual([]);
		expect(
			clientCalls(funnels ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"patch /v1/sites/{id}",
			"post /v1/sites/{id}/funnels",
			"put /v1/sites/{id}/funnels/{slug}",
		]);
		expect(
			sources.filter(
				(rel) => rel !== "lib/api/server.ts" && /\bfunnelApi\b/.test(read(rel)),
			),
		).toEqual(["components/funnel-editor.tsx"]);
		expect(remainingCreate).toEqual([]);
		expect(
			clientCalls(create ?? "").map((c) => `${c.method} ${c.path}`),
		).toEqual(["post /v1/sites"]);
		expect(
			sources.filter(
				(rel) =>
					rel !== "lib/api/server.ts" && /\bcreateSiteApi\b/.test(read(rel)),
			),
		).toEqual(["components/onboarding/add-site.tsx"]);
		expect(controls).toBeTruthy();
		expect(markers).toBeTruthy();
		expect(
			clientCalls(markers ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"delete /v1/sites/{id}/markers/{marker}",
			"get /v1/sites/{id}/markers",
			"post /v1/sites/{id}/markers",
			"post /v1/sites/{id}/query/marker-comparison",
			"put /v1/sites/{id}/markers/{marker}",
		]);
		expect(
			sources.filter(
				(rel) => rel !== "lib/api/server.ts" && /\bmarkerApi\b/.test(read(rel)),
			),
		).toEqual(["components/markers.tsx"]);
		const [beforeActors, search, ...repeated] = (beforePrivacy ?? "").split(
			"export function searchApi(",
		);
		const [withLive, actor, ...remaining] = (beforeActors ?? "").split(
			"export function actorApi(",
		);
		expect(remaining).toEqual([]);
		const [server, activity, ...extraLive] = (withLive ?? "").split(
			"export async function readLive(",
		);
		expect(extraLive).toEqual([]);
		// The day view has its own fixed same-origin, owner-only aggregate reads.
		const [live, day, ...extraDay] = (activity ?? "").split(
			"export async function readLiveDay(",
		);
		expect(extraDay).toEqual([]);
		expect(day).toContain("listChanges(api, id, totals.range)");
		expect(day).not.toContain("markerApi(");
		expect(
			clientCalls(day ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"post /v1/sites/{id}/query/revenue/timeseries",
			"post /v1/sites/{id}/query/timeseries",
			"post /v1/sites/{id}/query/totals",
		]);
		expect(
			sources.filter(
				(rel) =>
					rel !== "lib/api/server.ts" && /\breadLiveDay\b/.test(read(rel)),
			),
		).toEqual(["components/live-day.tsx"]);
		expect(clientCalls(live ?? "").map((c) => `${c.method} ${c.path}`)).toEqual(
			["get /v1/sites/{id}/query/live"],
		);
		expect(
			sources.filter(
				(rel) => rel !== "lib/api/server.ts" && /\breadLive\b/.test(read(rel)),
			),
		).toEqual([
			"components/live-activity.tsx",
			"components/shell/live-signal.tsx",
		]);
		expect(
			clientCalls(actor ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"post /v1/sites/{id}/actors/delete",
			"post /v1/sites/{id}/actors/exclude",
		]);
		expect(
			sources.filter(
				(rel) => rel !== "lib/api/server.ts" && /\bactorApi\b/.test(read(rel)),
			),
		).toEqual(["components/timeline/actor-rights.tsx"]);
		expect(repeated).toEqual([]);
		expect(search).toBeTruthy();
		expect(
			clientCalls(search ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"delete /v1/sites/{id}/search-console",
			"get /v1/sites/{id}/search-console",
			"get /v1/sites/{id}/search-console/oauth",
			"get /v1/sites/{id}/search-console/sync",
			"post /v1/sites/{id}/query/search-console",
			"post /v1/sites/{id}/search-console/oauth/cancel",
			"post /v1/sites/{id}/search-console/oauth/confirm",
			"post /v1/sites/{id}/search-console/oauth/start",
			"post /v1/sites/{id}/search-console/terms",
		]);
		expect(
			sources.filter(
				(rel) => rel !== "lib/api/server.ts" && /\bsearchApi\b/.test(read(rel)),
			),
		).toEqual(["components/search-panel.tsx"]);
		// Only the explicit owner form may send this PATCH. Scan its whole
		// fixed client separately so a server component can never absorb a write.
		expect(
			clientCalls(controls ?? "")
				.map((c) => `${c.method} ${c.path}`)
				.sort(),
		).toEqual([
			"patch /v1/sites/{id}",
			"post /v1/sites/{id}/privacy-notice",
			"post /v1/sites/{id}/privacy-review",
		]);
		expect(
			sources.filter(
				(rel) =>
					rel !== "lib/api/server.ts" && /\bprivacyApi\b/.test(read(rel)),
			),
		).toEqual(["components/privacy-controls.tsx"]);
		expect(
			sources.filter(
				(rel) =>
					rel !== "edition/imports.ts" && /\bcomposeImports\b/.test(read(rel)),
			),
		).toEqual(["lib/api/server.ts"]);
		const calls = sources
			.flatMap((rel) =>
				clientCalls(rel === "lib/api/server.ts" ? (server ?? "") : read(rel)),
			)
			.map((call) => `${call.method} ${call.path}`)
			.sort();
		// Every server component call. A write route must never appear here. The
		// dashboard writes only through its forms, and a server component
		// sends the CSRF token to the read-only query routes alone (#164).
		expect(calls).toEqual([
			"get /v1/auth/session",
			"get /v1/claim",
			"get /v1/sites",
			"get /v1/sites",
			"get /v1/sites",
			"get /v1/sites",
			"get /v1/sites/summary",
			"get /v1/sites/{id}/bots",
			"get /v1/sites/{id}/daily-sales",
			"get /v1/sites/{id}/drops",
			"get /v1/sites/{id}/funnels",
			"get /v1/sites/{id}/funnels/{slug}",
			"get /v1/sites/{id}/hostnames",
			"get /v1/sites/{id}/revenue/states",
			// Only the server reads goal names to classify a sole signup goal.
			"get /v1/sites/{id}/tracking-plan",
			"post /v1/sites/{id}/query/actors",
			"post /v1/sites/{id}/query/breakdown",
			"post /v1/sites/{id}/query/breakdown",
			"post /v1/sites/{id}/query/breakdown",
			"post /v1/sites/{id}/query/breakdown",
			"post /v1/sites/{id}/query/buyer-paths",
			"post /v1/sites/{id}/query/funnel",
			"post /v1/sites/{id}/query/journey",
			"post /v1/sites/{id}/query/marker-comparison",
			"post /v1/sites/{id}/query/purchase-time",
			"post /v1/sites/{id}/query/revenue/breakdown",
			"post /v1/sites/{id}/query/revenue/rows",
			"post /v1/sites/{id}/query/revenue/timeseries",
			"post /v1/sites/{id}/query/revenue/totals",
			"post /v1/sites/{id}/query/timeseries",
			"post /v1/sites/{id}/query/timeseries",
			"post /v1/sites/{id}/query/timeseries",
			"post /v1/sites/{id}/query/totals",
			"post /v1/sites/{id}/query/totals",
			"post /v1/sites/{id}/query/traffic",
			"post /v1/sites/{id}/traffic-override",
		]);
	});

	it("sees each way of making a request that it has a branch for", () => {
		const reasons = (text: string) => requestReasons(text);
		for (const text of [
			`const r = await fetch("/v1/x");`,
			`await window.fetch(url)`,
			`globalThis.fetch(url)`,
			`const send = fetch;`,
			`fetch.call(null, u)`,
			`fetch?.(u)`,
			`p.then(fetch)`,
			`const { fetch: f } = globalThis;`,
			`window["fetch"](u)`,
		])
			expect(reasons(text), text).toContain("names fetch");
		expect(reasons(`new XMLHttpRequest()`)).toContain("uses XMLHttpRequest");
		expect(reasons(`navigator.sendBeacon(u)`)).toContain("uses sendBeacon");
		expect(reasons(`new EventSource(u)`)).toContain("uses EventSource");
		expect(reasons(`new WebSocket(u)`)).toContain("uses WebSocket");
		expect(reasons(`new Request(u)`)).toContain("builds a Request");
		expect(reasons(`process.env.METRICS_API_URL`)).toContain(
			"names the API address",
		);
		expect(reasons(`const u = "/v1/sites";`)).toContain("names an API path");
		expect(reasons("const u = `/api/event`;")).toContain("names an API path");
		expect(reasons(`const u = "https://example.com/x";`)).toContain(
			"names another host",
		);
		expect(reasons(`const u = "//cdn.example.com/x.js";`)).toContain(
			"names another host",
		);
		expect(reasons(`<img src="//cdn.example.com/a.png" />`)).toContain(
			"names another host",
		);
		expect(reasons(`a { background: url(//cdn.example.com/a.png) }`)).toContain(
			"names another host",
		);
		expect(
			reasons(`@import url("https://fonts.example.com/f.css");`),
		).not.toEqual([]);
		expect(reasons(`"use server";\nexport async function a() {}`)).toContain(
			"is a server action",
		);
		expect(reasons(`createApiClient({ baseUrl: "x" })`)).toEqual(
			expect.arrayContaining(["creates a client", "names a base address"]),
		);
		expect(reasons(`api.GET("/v1/sites", { headers: { a: "b" } })`)).toContain(
			"sets headers",
		);
		expect(
			reasons(`import { createApiClient } from "@folkstats/api-client";`),
		).toContain("imports @folkstats/api-client");
		for (const name of [
			"axios",
			"node:http",
			"node:http2",
			"node:net",
			"node:tls",
			"node:child_process",
			"net",
			"tls",
			"http2",
			"child_process",
			"swr",
			"openapi-fetch",
			"next/font/google",
		])
			expect(reasons(`import x from "${name}";`), name).toContain(
				`imports ${name}`,
			);
		// What is fine.
		expect(reasons(`<svg xmlns="http://www.w3.org/2000/svg">`)).toEqual([]);
		expect(reasons(`api.GET("/v1/sites/summary")`)).toEqual([]);
		expect(reasons(`const prefetch = 1; const refetched = 2;`)).toEqual([]);
		expect(reasons(`const a = "image/*"; const b = 1;`)).toEqual([]);
	});

	it("is not blinded by a comment marker inside a string", () => {
		const text = `export const MATCH = ["/s/*"];\nexport const x = () => fetch(u);\n/** a later comment */\n`;
		expect(requestReasons(text)).toContain("names fetch");
		const accept = `<input accept="image/*" />\nconst y = () => fetch(u);\n/* later */`;
		expect(requestReasons(accept)).toContain("names fetch");
		const urlText = `const a = "http://x.test/*";\nconst b = " // ";\nconst c = fetch;`;
		expect(requestReasons(urlText)).toContain("names fetch");
		expect(
			databaseReasons(
				"a.ts",
				`const s = "/*";\nimport { Pool } from "pg";\n/* x */`,
				{ aliases: [], listed: new Set() },
			),
		).not.toEqual([]);
	});

	it("rejects an undocumented bracket call from a server component (#71)", () => {
		const page =
			'export default async function Page(){return api["GET"]("/v1/not-documented");}';
		expect(unlistedCalls(page, openapi.paths)).toEqual([
			"GET /v1/not-documented",
		]);
	});
	it("flags a directly visible method with a computed path for manual review (#71)", () => {
		for (const source of [
			"api.GET(path)",
			'api.GET("/v1/sites"+id)',
			// biome-ignore lint/suspicious/noTemplateCurlyInString: Fixture for a computed dashboard path.
			"api.GET(`/v1/sites/${id}`)",
			"api?.GET?.(getRoute())",
		])
			expect(unlistedCalls(source, openapi.paths)).toEqual([
				"GET (computed path)",
			]);
		expect(unlistedCalls('api["GET"]("/v1/sites")', openapi.paths)).toEqual([]);
		expect(
			unlistedCalls('api[`GET`]("/v1/not-documented")', openapi.paths),
		).toEqual(["GET /v1/not-documented"]);
		expect(unlistedCalls('api.TRACE("/v1/sites")', openapi.paths)).toEqual([
			"TRACE /v1/sites",
		]);
	});
	it("requires review of request-method calls even in the client module (#71)", () => {
		for (const source of [
			'api.request("get", "/v1/not-documented")',
			'api["request"]("post", "/v1/sites")',
			"api.request(method, path)",
			'api?.request?.("get", "/v1/unknown")',
		])
			expect(unlistedCalls(source, openapi.paths)).toEqual([
				"REQUEST (use a direct method)",
			]);
	});

	it("flags a call to a route that is not in the document", () => {
		const paths = openapi.paths;
		expect(unlistedCalls(`await api.GET("/v1/sites/summary");`, paths)).toEqual(
			[],
		);
		expect(unlistedCalls(`await api.GET("/v1/not-there");`, paths)).toEqual([
			"GET /v1/not-there",
		]);
		expect(
			unlistedCalls(`await api.POST("/v1/sites/summary", {});`, paths),
		).toEqual(["POST /v1/sites/summary"]);
		expect(unlistedCalls(`api.GET<"x">("/v1/query/nope")`, paths)).toEqual([
			"GET /v1/query/nope",
		]);
		expect(unlistedCalls("await api.DELETE(`/v1/x`)", paths)).toEqual([
			"DELETE /v1/x",
		]);
	});
});

// Guard 3, text from visitors has one path (#44)
//
// A value a stranger wrote is shown through `VisitorText` and `ReferrerLink`,
// as React text, and the only link that may be made from one is the one
// `referrerHref` makes. Two scans of the sources back that up.
//
// 1. No source writes HTML from a string or reaches a sink that reads one. The
//    allowed list is empty. The components above do not need any of them.
// 2. Every `href`, `src`, `action`, `formAction` and `style` attribute in the
//    sources is one of a short list, by file and by exact expression. A new
//    link, image or style that a component writes is a new line here, and a
//    reviewer reads it for the question "can a visitor's text reach this?".
//
// 3. No source navigates (`redirect`, `useRouter`, `window.open`, an assignment
//    to `location` and the like) except by an exact per-file list, which is
//    empty today.
//
// What a text scan cannot see: a sink reached through a renamed import
// (`import { redirect as go }`), a computed property name (`el["inner" + "HTML"]`),
// a string put together at run time, a spread of props built elsewhere
// (`<a {...props}>`), a library component that makes a link or sets HTML
// itself, an `import()` of a module that does, and which of the allowed
// expressions carry text a visitor wrote. The last is a reading, not a check.
// The content security policy is what stops a script that gets through, and
// the browser flow of #44 loads the hostile strings under it. Nothing but
// review stops a navigation or a link, because no directive of the policy
// does, so the lists above are the check and a reviewer reads each entry.

/** A way to make HTML from a string, or to put a string where a browser runs it. */
const HTML_SINKS: [string, RegExp][] = [
	["dangerouslySetInnerHTML", /dangerouslySetInnerHTML/],
	["innerHTML", /\binnerHTML\b/],
	["outerHTML", /\bouterHTML\b/],
	["insertAdjacentHTML", /\binsertAdjacentHTML\b/],
	["document.write", /\bdocument\s*\.\s*write(?:ln)?\b/],
	["srcDoc", /\bsrcdoc\b/i],
	["a contextual fragment", /\bcreateContextualFragment\b/],
	["DOMParser", /\bDOMParser\b/],
	["setHTMLUnsafe", /\bsetHTMLUnsafe\b/],
	["parseHTMLUnsafe", /\bparseHTMLUnsafe\b/],
	["eval", /(?<![\w$.])eval\s*\(/],
	["a Function constructor", /(?<![\w$.])(?:new\s+)?Function\s*\(/],
	["a string given to a timer", /\b(?:setTimeout|setInterval)\s*\(\s*["'`]/],
	["setAttribute", /\bsetAttribute(?:NS)?\s*\(/],
	["a DOM address property", /\.\s*(?:href|src|action|formAction)\s*=(?!=)/],
	[
		"Object.assign onto an address",
		/\bObject\s*\.\s*assign\s*\([^)]*\b(?:href|src)\b/,
	],
	["an object, embed or frame element", /<(?:object|embed|iframe|frame)\b/i],
	["a meta http-equiv", /\bhttp-?equiv\b/i],
	["a script element", /<script\b/i],
	["next/script", /["']next\/script["']/],
	["a style element", /<style\b/i],
];

const DANGEROUS_PROPS =
	/\b(?:href|src|action|formAction|data|srcDoc|dangerouslySetInnerHTML)\b/;

/** Elements made with `createElement` or `cloneElement` from a props object that names an address or HTML. */
function elementCallReasons(text: string): string[] {
	const found: string[] = [];
	for (const match of text.matchAll(/\b(createElement|cloneElement)\s*\(/g)) {
		const window = text.slice(
			(match.index ?? 0) + match[0].length,
			(match.index ?? 0) + match[0].length + 400,
		);
		if (DANGEROUS_PROPS.test(window))
			found.push(`uses ${match[1]} with an address or HTML`);
	}
	return found;
}

/**
 * The sinks a file may use, by file and by name. The theme toggle sets the
 * `data-theme` attribute of the page to one of two words from `themeAttribute`.
 */
export const SINKS_ALLOWED: Record<string, readonly string[]> = {
	"components/shell/theme-toggle.tsx": ["uses setAttribute"],
};

/** The reasons a source writes HTML from a string, or the allowed ones left out. */
export function sinkReasons(
	text: string,
	allowed: readonly string[] = [],
): string[] {
	return [
		...HTML_SINKS.filter(([, pattern]) => pattern.test(text)).map(
			([name]) => `uses ${name}`,
		),
		...elementCallReasons(text),
	].filter((reason) => !allowed.includes(reason));
}

/** A way to send the browser to another address. A class of its own, since a policy does not stop it. */
const NAVIGATIONS: [string, RegExp][] = [
	["redirect", /(?<![\w$.])(?:permanentRedirect|redirect)\s*\(/],
	["useRouter", /\buseRouter\b/],
	["a router call", /\brouter\s*\.\s*(?:push|replace|prefetch|refresh)\s*\(/],
	["window.open", /\bwindow\s*\.\s*open\s*\(/],
	["a bare open", /(?<![\w$.])open\s*\(/],
	["location.assign", /\blocation\s*\.\s*(?:assign|replace|reload)\s*\(/],
	[
		"an assignment to a location",
		/\blocation\s*(?:\.\s*(?:href|pathname|search|hash)\s*)?=(?!=)/,
	],
	["navigation.navigate", /\bnavigation\s*\.\s*navigate\s*\(/],
];

/**
 * The navigations a file may make, by file and by name. The attribute
 * list covers `<Link>` and `href`. A new entry is a line a reviewer reads for the
 * question "can a visitor's text decide where this goes?". Nothing but review
 * stops a navigation, since no policy directive here does.
 */
export const NAVIGATION_ALLOWED: Record<string, readonly string[]> = {
	// The first entry of the list (#118). An install with exactly one site that
	// is not archived goes straight to that site. The target is `siteHref(slug)`,
	// built from a slug the API returned and checked against the server's slug
	// rule again by `decideHome`, so it is a same-origin path of the form
	// `/s/<slug>` and never a scheme, a host or a visitor's text. The home page
	// answers with a redirect, which the health check counts as up, since it
	// takes any status under 500. Nothing else in the page navigates.
	"app/page.tsx": ["uses redirect"],
	"components/onboarding/add-site.tsx": [
		"uses useRouter",
		"uses a router call",
	],
	"components/onboarding/recheck.tsx": ["uses useRouter", "uses a router call"],
	// Only the current site's Funnels path with URLSearchParams, never
	// a location from a response or an entered step.
	"components/funnel-editor.tsx": ["uses useRouter", "uses a router call"],
};

export function navigationReasons(
	text: string,
	allowed: readonly string[] = [],
): string[] {
	return NAVIGATIONS.filter(([, pattern]) => pattern.test(text))
		.map(([name]) => `navigates by ${name}`)
		.filter(
			(reason) =>
				!allowed.includes(reason.replace("navigates by", "uses")) &&
				!allowed.includes(reason),
		);
}

const GUARDED_ATTRIBUTES = [
	"href",
	"xlinkHref",
	"src",
	"action",
	"formAction",
	"formaction",
	"style",
] as const;

/** The expressions given to an attribute, as written, with the white space folded. */
export function attributeExpressions(text: string, name: string): string[] {
	const found: string[] = [];
	const start = new RegExp(`(?<![\\w$.-])${name}\\s*=\\s*`, "g");
	for (const match of text.matchAll(start)) {
		let i = (match.index ?? 0) + match[0].length;
		const open = text[i];
		let end = i;
		if (open === '"' || open === "'" || open === "`") {
			end = text.indexOf(open, i + 1);
		} else if (open === "{") {
			let depth = 0;
			for (end = i; end < text.length; end++) {
				if (text[end] === "{") depth++;
				else if (text[end] === "}" && --depth === 0) break;
			}
		} else {
			// Not a JSX attribute. An assignment such as `const href = f(x)` is
			// read where it is used.
			continue;
		}
		found.push(text.slice(i, end + 1).replace(/\s+/g, " "));
		i = end;
	}
	return found;
}

/** What each file may give to each guarded attribute. Anything else fails. */
export const ATTRIBUTES_ALLOWED: Record<
	string,
	Record<string, readonly string[]>
> = {
	// Pagination uses the encoded slug and current shell filters. No event
	// name or property from a report enters a link.
	"app/s/[slug]/events/page.tsx": {
		href: [
			"{COUNTRY_CREDIT}",
			"{hrefWith(path, earlier)}",
			"{hrefWith(path, later)}",
		],
	},
	// One constant jump to the integration instructions below the drafts.
	"components/notice-drafts.tsx": { href: ['"#integration"'] },
	// The same fixed DB-IP credit as Funnels. No live report text in the URL.
	"components/shell/country.tsx": { href: ["{COUNTRY_CREDIT}"] },
	// The route is the current site path and values are URLSearchParams only.
	"components/shell/filter-recovery.tsx": {
		href: ["{hrefWith(pathname, recovery)}"],
	},
	"components/overview/audience.tsx": { href: ["{hrefWith(pathname, next)}"] },
	"components/live-globe.tsx": { href: ["{COUNTRY_CREDIT}"] },
	// Funnel links use the current site path and URLSearchParams. Names and
	// steps appear only as text. The one external link is a fixed credit,
	// independent of values returned in a report.
	"app/s/[slug]/funnels/page.tsx": {
		href: [
			"{hrefWith(path, create)}",
			"{hrefWith(path, view.detailParams(funnel.slug))}",
			"{hrefWith(path, view.listParams())}",
			"{hrefWith(path, view.listParams(data.next_after))}",
			"{hrefWith(path, view.detailParams(definition.slug))}",
			"{hrefWith( path, view.detailParams(definition.slug, dimension), )}",
			"{hrefWith( path, view.detailParams( definition.slug, result.dimension, result.offset - result.limit, ), )}",
			"{hrefWith( path, view.detailParams( definition.slug, result.dimension, result.offset + result.limit, ), )}",
			"{hrefWith(path, view.listParams(view.after))}",
		],
	},
	// The kind links use only fixed enum choices and existing same-page
	// paths. Timeline ids remain encoded query values. The form URL
	// holds the encoded site UUID and no actor text or redirect.
	"components/shell/kind-selector.tsx": {
		href: ["{hrefWith(pathname, withKinds(params, value))}"],
	},
	"components/overview/traffic-card.tsx": {
		href: [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: match the exact JSX source.
			"{`${hrefWith(pathname, withKinds(params, KINDS))}#traffic`}",
			"{timelineHref(slug, row, params)}",
			'"/bot-detection.md"',
		],
	},
	"components/traffic-override.tsx": {
		action: ["{FORM_ACTIONS.decision(siteId)}"],
	},
	// Every link of the Overview's cards and chart is a path on this page with a
	// changed query. `hrefWith` joins the page's own path to a query that
	// `URLSearchParams` wrote from the fixed helpers of `lib/query-state.ts`. A
	// visitor's text can only be a value inside that query string, encoded by
	// `URLSearchParams`, and `withFilter` refuses a value that does not fit the
	// API's caps. It never becomes the path, a scheme or a host.
	"components/overview/breakdown-card.tsx": {
		href: [
			"{hrefWith(pathname, withTab(params, card, tab.value))}",
			"{hrefWith(pathname, next)}",
			"{hrefWith(pathname, earlier)}",
			"{hrefWith(pathname, later)}",
		],
	},
	// The comparison switch changes only the comparison flag on the current site path.
	// Its existing query is parsed and re-encoded with URLSearchParams.
	"components/overview/compare-toggle.tsx": {
		href: ["{hrefWith(pathname, next)}"],
	},
	"components/overview/history-selector.tsx": {
		href: [
			"{hrefWith(pathname, withHistory(params, mode))}",
			"{hrefWith(pathname, defaults)}",
		],
	},
	// Only fixed metric identifiers on the current report path.
	"components/overview/metric-row.tsx": {
		href: [
			"{hrefWith(pathname, withMetric(params, cell.metric))}",
			"{hrefWith( pathname, withMetric(params, queryMetric(metric.key)), )}",
		],
	},
	// The owner starts a flow. searchApi checks the exact endpoint, read-only
	// scope and callback before the link appears. No automatic navigation.
	"components/search-google.tsx": { href: ["{handoff.url}"] },
	"components/referrer-link.tsx": { href: ["{href}"] },
	"components/shell/date-range.tsx": {
		href: ["{hrefWith(pathname, withRange(params, range.value))}"],
	},
	// A row of the Sites page is one link to the site's Overview. The slug is the
	// owner's text, so `siteHref` encodes it and puts it after `/s/`. It never
	// becomes a scheme or a host. The sort and the archived switch are the page's
	// own path with a query that `sitesParams` wrote from the fixed lists of
	// `lib/sites-view.ts`. The search text can only be a value inside that query,
	// encoded by `URLSearchParams`, cut to the API's length and cleaned of control
	// characters.
	"app/setup/[site]/page.tsx": { href: ['"/?sites=all"', "{siteHref(slug)}"] },
	"components/sites/site-card.tsx": {
		href: [
			"{siteHref(site.slug)}",
			`{\`/setup/\${encodeURIComponent(site.slug)}\`}`,
		],
	},
	"components/sites/sites-controls.tsx": {
		href: [
			"{hrefWith(PATHNAME, sitesParams(withSort(view, sort.value)))}",
			"{hrefWith( PATHNAME, sitesParams(withArchived(view, !view.archived)), )}",
		],
	},
	// The sort and the pages of the Visitors page (#78) are links to the same
	// page with a changed query, made by the fixed helpers of
	// `lib/visitors-view.ts`. "Next" puts the cursor the API gave into the
	// query as a value, encoded by `URLSearchParams`. It is the server's opaque
	// text, never a visitor's, and it never becomes the path, a scheme or a
	// host.
	"components/visitors/visitors-card.tsx": {
		href: [
			"{hrefWith(pathname, first)}",
			"{hrefWith(pathname, withSort(params, sort.value))}",
			"{hrefWith(pathname, withAfter(params, next))}",
		],
	},
	// Each row of the Visitors table is one link to that actor's timeline
	// (#80). `timelineHref` in `lib/timeline-view.ts` puts the path together
	// from `siteHref(slug, "timeline")` and a query that `URLSearchParams`
	// wrote, with the type, the actor and the range and the filters of the
	// page. The actor is a user id a stranger may have written, and it is only
	// ever a value of that query, encoded. It never becomes the path, a scheme
	// or a host.
	"components/visitors/visitors-table.tsx": {
		href: ["{timelineHref(slug, row, params)}"],
	},
	// The pages of the timeline (#80) are links to the same page with a
	// changed query. `start` is the page's own path with the query less its
	// cursor, from `withoutAfter`. "Next" puts the cursor the API gave into
	// the query as a value, through `withAfter`. The actor in that query is
	// the one the address already held, encoded by `URLSearchParams`. Nothing
	// becomes the path, a scheme or a host.
	"components/timeline/timeline-card.tsx": {
		href: ["{start}", "{hrefWith(pathname, withAfter(params, next))}"],
	},
	// The switches, the tabs and the pages of the Revenue page (#70) are links
	// to the same page with a changed query, made by the fixed helpers of
	// `lib/revenue-view.ts` from the fixed lists there. `earlier` and `later`
	// are `withRevenueOffset` with a whole number. A visitor's text can only be
	// a filter value already in the query, encoded by `URLSearchParams`. No
	// value from a row of money, which a stranger may have written, is put in
	// any of them. It never becomes the path, a scheme or a host.
	"components/revenue/revenue-switches.tsx": {
		href: [
			"{hrefWith(pathname, withTouch(params, touch.value))}",
			"{hrefWith(pathname, withMode(params, mode.value))}",
		],
	},
	"components/revenue/revenue-table-card.tsx": {
		href: [
			"{hrefWith(pathname, withRevenueTab(params, tab.value))}",
			"{hrefWith(pathname, earlier)}",
			"{hrefWith(pathname, later)}",
		],
	},
	// The list of recent money of the Revenue page (#310). Each row with a payer
	// is one link to that payer's timeline, made by `timelineHref` from
	// `siteHref(slug, "timeline")` and a query that `URLSearchParams` wrote,
	// exactly as a row of the Visitors table is. The payer is a user id the
	// site wrote, which a stranger may have chosen, or a visitor id in hex,
	// and it is only ever a value of that query, encoded. The pages are this
	// same page with a changed query: `first` is the query less its cursor,
	// from `withoutAfter`, and "Next" puts the cursor the API gave into the
	// query as a value, through `withAfter`. It is the server's opaque text.
	// No provider ref or other text of a row of money is put in any of them,
	// and nothing becomes the path, a scheme or a host.
	"components/revenue/recent-money-card.tsx": {
		href: [
			"{hrefWith(pathname, first)}",
			"{hrefWith(pathname, withAfter(params, next))}",
			"{timelineHref(slug, actor, params)}",
		],
	},
	"components/shell/filter-chips.tsx": {
		href: ["{hrefWith(pathname, withoutFilter(params, index))}"],
	},
	// The pages of a site. The path is `siteHref`'s, and the query is the
	// range and the filters of the address, copied by `shellParams` (#78), so
	// a visitor's text can only be a value inside that query.
	// Fixed report routes, checked site slug and encoded query choices only.
	"components/founder/shared.tsx": { href: ["{hrefWith(path, query)}"] },
	// Overview on this site, shared dates and filters encoded by URLSearchParams,
	// and a fixed jump to the existing owner controls. No marker text in the URL.
	"components/founder/changes.tsx": {
		href: [
			// biome-ignore lint/suspicious/noTemplateCurlyInString: match the exact JSX source.
			"{`${hrefWith(siteHref(q.slug), q.params)}#site-changes`}",
		],
	},
	"components/shell/site-nav.tsx": { href: ["{href}"] },
	"components/shell/site-switcher.tsx": {
		href: [
			'{sites?.length === 1 ? "/?sites=all" : "/"}',
			"{siteHref(site.slug)}",
			"{href}",
		],
	},
	"components/shell/top-bar.tsx": { href: ['"/"'] },
	"app/not-found.tsx": { href: ['"/"'] },
	// The three forms of #47. Each posts to a constant of `FORM_ACTIONS` in
	// `lib/api/server.ts`, a fixed path of a POST route in the OpenAPI document
	// (checked below). No text from a visitor, the address or the API can reach
	// one. The server answers each with a 303 to a fixed page.
	"components/auth/owner-forms.tsx": {
		action: ["{FORM_ACTIONS.claim}", "{FORM_ACTIONS.signIn}"],
	},
	"components/shell/sign-out.tsx": { action: ["{FORM_ACTIONS.signOut}"] },
	// The pin of a site on the Sites page (#147), the one form whose path holds
	// a value. `FORM_ACTIONS.pin` puts the site's id, encoded, into the fixed
	// path of the pin route (checked below). The id is a UUID the server made
	// and the summary returned, never text a visitor or the owner wrote. The
	// server answers with a 303 to `/`.
	"components/sites/pin-form.tsx": { action: ["{FORM_ACTIONS.pin(site.id)}"] },
};

/** The attribute values in a file that its entry in the list does not hold. */
export function unlistedAttributes(
	rel: string,
	text: string,
	allowed: Record<
		string,
		Record<string, readonly string[]>
	> = ATTRIBUTES_ALLOWED,
): string[] {
	return GUARDED_ATTRIBUTES.flatMap((name) =>
		attributeExpressions(text, name)
			.filter(
				(expression) => !(allowed[rel]?.[name] ?? []).includes(expression),
			)
			.map((expression) => `${name}=${expression}`),
	);
}

/** Every reason one source file fails guard 3, sinks, navigations and unlisted attributes. */
export function scanSource(rel: string, text: string): string[] {
	return [
		...sinkReasons(text, SINKS_ALLOWED[rel]),
		...navigationReasons(text, NAVIGATION_ALLOWED[rel]),
		...unlistedAttributes(rel, text),
	];
}

/**
 * The entries of FORM_ACTIONS, each as the path of the document it posts to.
 * An entry is a fixed string, or a function of one site id whose template puts
 * that id, through `encodeURIComponent`, into one place of a path that starts
 * with `/v1/`, read as `{id}`. Any other line throws, so an entry this reader
 * cannot check fails the guard instead of passing unread.
 */
export function formActionEntries(body: string): Record<string, string> {
	const out: Record<string, string> = {};
	const text = body.replace(/=>\s*\n\s*/g, "=> ");
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		const fixed = /^(\w+): "(\/v1\/[^"]+)",$/.exec(trimmed);
		if (fixed) {
			out[fixed[1] as string] = fixed[2] as string;
			continue;
		}
		const made = /^(\w+): \((\w+): string\) => `(\/v1\/[^`]*)`,$/.exec(trimmed);
		if (made) {
			const param = made[2] as string;
			const holes = [...(made[3] as string).matchAll(/\$\{([^}]*)\}/g)];
			if (
				holes.length !== 1 ||
				holes[0]?.[1] !== `encodeURIComponent(${param})`
			) {
				throw new Error(
					`FORM_ACTIONS entry ${made[1]} puts something else in its path`,
				);
			}
			out[made[1] as string] = (made[3] as string).replace(
				/\$\{[^}]*\}/,
				"{id}",
			);
			continue;
		}
		throw new Error(
			`FORM_ACTIONS has a line this guard cannot read: ${trimmed}`,
		);
	}
	return out;
}

describe("guard 3, text from visitors has one path", () => {
	it("writes no HTML from a string anywhere in the sources", () => {
		const found = sources.flatMap((rel) =>
			sinkReasons(read(rel), SINKS_ALLOWED[rel]).map(
				(reason) => `${rel} ${reason}`,
			),
		);
		expect(found).toEqual([]);
	});

	it("gives no link, image, action or style an expression that is not in the list", () => {
		const found = sources.flatMap((rel) =>
			unlistedAttributes(rel, read(rel)).map((value) => `${rel} ${value}`),
		);
		expect(found).toEqual([]);
	});

	it("has every listed expression in its file, so the list cannot go stale", () => {
		for (const [rel, byName] of Object.entries(ATTRIBUTES_ALLOWED)) {
			expect(sources, rel).toContain(rel);
			for (const [name, expressions] of Object.entries(byName)) {
				const present = attributeExpressions(read(rel), name);
				for (const expression of expressions) {
					expect(present, `${rel} ${name}`).toContain(expression);
				}
			}
		}
	});

	it("posts every form to an entry of FORM_ACTIONS, each a POST route of the document", () => {
		const text = read("lib/api/server.ts");
		const block =
			/export const FORM_ACTIONS = \{\n([\s\S]*?)\n\} as const;/.exec(text);
		expect(block, "FORM_ACTIONS in lib/api/server.ts").not.toBeNull();
		const entries = formActionEntries(
			(block?.[1] ?? "").replace(/=>\s+`/g, "=> `"),
		);
		expect(entries).toEqual({
			claim: "/v1/claim",
			signIn: "/v1/auth/sign-in",
			signOut: "/v1/auth/sign-out",
			pin: "/v1/sites/{id}/pin",
			decision: "/v1/sites/{id}/traffic-override/decision",
		});
		for (const path of Object.values(entries)) {
			expect(openapi.paths[path]?.post, path).toBeDefined();
		}
		// Every action in the sources names one of them, and every form that
		// posts is one of the three.
		const used = sources.flatMap((rel) =>
			attributeExpressions(read(rel), "action").map((e) => `${rel} ${e}`),
		);
		expect(used.sort()).toEqual([
			"components/auth/owner-forms.tsx {FORM_ACTIONS.claim}",
			"components/auth/owner-forms.tsx {FORM_ACTIONS.signIn}",
			"components/shell/sign-out.tsx {FORM_ACTIONS.signOut}",
			"components/sites/pin-form.tsx {FORM_ACTIONS.pin(site.id)}",
			"components/traffic-override.tsx {FORM_ACTIONS.decision(siteId)}",
		]);
		const posting = sources.flatMap((rel) =>
			(read(rel).match(/<form\b[^>]*method="post"/g) ?? []).map(() => rel),
		);
		expect(posting.sort()).toEqual([
			"components/auth/owner-forms.tsx",
			"components/auth/owner-forms.tsx",
			"components/shell/sign-out.tsx",
			"components/sites/pin-form.tsx",
			"components/traffic-override.tsx",
		]);
	});

	it("reads each kind of FORM_ACTIONS entry, and refuses one it cannot read", () => {
		// The source text of a template, written with `#{` for its holes.
		const source = (text: string) => text.replaceAll("#{", () => "${");
		expect(
			formActionEntries(
				[
					'\ta: "/v1/a",',
					"\tb: (siteId: string) =>",
					"\t\t`/v1/sites/#{encodeURIComponent(siteId)}/pin`,",
				]
					.map(source)
					.join("\n"),
			),
		).toEqual({ a: "/v1/a", b: "/v1/sites/{id}/pin" });
		// A value that is not encoded, a second parameter, any other expression
		// and a line the reader does not know are each refused.
		for (const entry of [
			"\tb: (siteId: string) => `/v1/sites/#{siteId}/pin`,",
			"\tb: (siteId: string, x: string) => `/v1/#{encodeURIComponent(x)}`,",
			"\tb: (siteId: string) => `/v1/#{encodeURIComponent(siteId)}#{x}`,",
			"\tb: (siteId: string) => `#{encodeURIComponent(siteId)}`,",
			"\tb: `/v1/b`,",
			"\tb: path,",
		]) {
			expect(() => formActionEntries(source(entry)), entry).toThrow();
		}
	});

	it("accepts only the reviewed Google consent link for manual navigation (#508)", () => {
		const file = "components/search-google.tsx";
		const text = read(file);
		expect(attributeExpressions(text, "href")).toEqual(["{handoff.url}"]);
		expect(text).toContain('href={handoff.url} rel="noreferrer"');
		expect(unlistedAttributes(file, "<a href={property}>")).toEqual([
			"href={property}",
		]);
	});

	it("makes the one referrer link from referrerHref and from nothing else", () => {
		const text = read("components/referrer-link.tsx");
		expect(text).toMatch(/const href = referrerHref\(value\);/);
		expect(text).toContain("<VisitorText value={value} />");
		expect(sources.filter((rel) => read(rel).includes("target="))).toEqual([
			"components/referrer-link.tsx",
		]);
	});

	it("sees each sink and each attribute that it has a branch for", () => {
		for (const text of [
			"<div dangerouslySetInnerHTML={{ __html: x }} />",
			"el.innerHTML = x;",
			"el.outerHTML = x",
			"el.insertAdjacentHTML('beforeend', x)",
			"document.write(x)",
			"<iframe srcDoc={x} />",
			"range.createContextualFragment(x)",
			"new DOMParser().parseFromString(x, 'text/html')",
			"eval(x)",
			"new Function(x)",
			"a.setAttribute('href', x)",
			"window.open(x)",
			"location.href = x",
			"link.href = x",
			"img.src = x;",
			"window.location = x",
			"router.push(x)",
			"redirect(x)",
		]) {
			expect(scanSource("a.tsx", text), text).not.toEqual([]);
		}
		expect(sinkReasons("const evaluate = 1; const location_ = 2;")).toEqual([]);
		expect(sinkReasons("<p>{value}</p>")).toEqual([]);
		expect(sinkReasons("if (a.href === b) {}")).toEqual([]);
		expect(
			sinkReasons("a.setAttribute('x', y)", ["uses setAttribute"]),
		).toEqual([]);

		const none = {};
		expect(unlistedAttributes("a.tsx", "<a href={x}>", none)).toEqual([
			"href={x}",
		]);
		expect(
			unlistedAttributes("a.tsx", '<a href="javascript:x">', none),
		).toEqual(['href="javascript:x"']);
		expect(unlistedAttributes("a.tsx", "<a href={`/s/${x}`}>", none)).toEqual([
			"href={`/s/${x}`}",
		]);
		expect(
			unlistedAttributes("a.tsx", "<a href={\n  build(a, { b: 1 })\n}>", none),
		).toEqual(["href={ build(a, { b: 1 }) }"]);
		expect(unlistedAttributes("a.tsx", "<img src={x} />", none)).toEqual([
			"src={x}",
		]);
		expect(unlistedAttributes("a.tsx", "<form action={x}>", none)).toEqual([
			"action={x}",
		]);
		expect(
			unlistedAttributes("a.tsx", "<button formAction={x}>", none),
		).toEqual(["formAction={x}"]);
		expect(
			unlistedAttributes("a.tsx", "<i style={{ top: x }} />", none),
		).toEqual(["style={{ top: x }}"]);
		const allowed = { "a.tsx": { href: ["{href}"] } };
		expect(unlistedAttributes("a.tsx", "<a href={href}>", allowed)).toEqual([]);
		expect(unlistedAttributes("b.tsx", "<a href={href}>", allowed)).toEqual([
			"href={href}",
		]);
		expect(unlistedAttributes("a.tsx", "<a href={other}>", allowed)).toEqual([
			"href={other}",
		]);
		// Not an attribute: a word that ends in the name, or a type.
		expect(
			unlistedAttributes(
				"a.tsx",
				"const nohref = 1; type P = { href: string }",
				none,
			),
		).toEqual([]);
	});
});

describe("guard 3, the sinks a reviewer found after the first version", () => {
	const sinks: [string, string][] = [
		["createElement with href", `React.createElement("a", { href: x })`],
		["createElement with src", `createElement("img", { src: x })`],
		["createElement with srcDoc", `createElement("iframe", { srcDoc: x })`],
		[
			"createElement with dangerouslySetInnerHTML",
			`createElement("div", { dangerouslySetInnerHTML: { __html: x } })`,
		],
		["cloneElement with action", `cloneElement(el, { action: x })`],
		["cloneElement with formAction", `cloneElement(el, { formAction: x })`],
		["xlinkHref", `<use xlinkHref={x} />`],
		["a lower case formaction", `<button formaction={x} />`],
		["an object element", `<object data={x} />`],
		["an embed element", `<embed src={x} />`],
		["an iframe element", `<iframe title="t" />`],
		["srcDoc", `<iframe srcDoc={x} />`],
		["setHTMLUnsafe", `el.setHTMLUnsafe(x)`],
		["parseHTMLUnsafe", `Document.parseHTMLUnsafe(x)`],
		["setAttribute", `el.setAttribute("href", x)`],
		["setAttributeNS", `el.setAttributeNS(null, "href", x)`],
		["Object.assign with href", `Object.assign(a, { href: x })`],
		["Object.assign with src", `Object.assign(img, { src: x })`],
		["a meta refresh", `<meta httpEquiv="refresh" content={x} />`],
		["a meta refresh in html", `<meta http-equiv="refresh" content={x}>`],
		["a script element", `<script>{x}</script>`],
		["a Script element", `<Script id="a" src="/x.js" />`],
		["next/script", `import Script from "next/script";`],
		["a style element", `<style>{x}</style>`],
		["Function", `Function(x)()`],
		["new Function", `new Function(x)`],
		["eval", `eval(x)`],
		["a string given to setTimeout", `setTimeout("alert(1)", 10)`],
		["a string given to setInterval", "setInterval(`f(${x})`, 10)"],
	];
	for (const [name, text] of sinks) {
		it(`sees ${name}`, () => {
			expect(scanSource("a.tsx", text), text).not.toEqual([]);
		});
	}

	it("does not mistake an ordinary call for a sink", () => {
		for (const text of [
			`setTimeout(() => go(), 10)`,
			`setInterval(tick, 10)`,
			`const el = createElement(Fragment, null, x)`,
			`React.cloneElement(child, { className: "a" })`,
			`const fn = functionName(x)`,
		]) {
			expect(scanSource("a.tsx", text), text).toEqual([]);
		}
	});

	const navigations: [string, string][] = [
		["redirect", `redirect(x)`],
		["permanentRedirect", `permanentRedirect(x)`],
		["router.push", `router.push(x)`],
		["router.replace", `router.replace(x)`],
		["useRouter", `const r = useRouter(); r.push(x)`],
		["window.open", `window.open(x)`],
		["a bare open", `open(x)`],
		["location.assign", `location.assign(x)`],
		["location.replace", `window.location.replace(x)`],
		["an assignment to location", `location = x`],
		["an assignment to location.href", `window.location.href = x`],
		["document.location", `document.location = x`],
		["navigation.navigate", `navigation.navigate(x)`],
	];
	for (const [name, text] of navigations) {
		it(`sees the navigation ${name}`, () => {
			expect(navigationReasons(text), text).not.toEqual([]);
		});
	}

	it("keeps navigation to the home redirect, checked creation slugs and same-page refresh", () => {
		expect(NAVIGATION_ALLOWED).toEqual({
			"app/page.tsx": ["uses redirect"],
			"components/onboarding/add-site.tsx": [
				"uses useRouter",
				"uses a router call",
			],
			"components/onboarding/recheck.tsx": [
				"uses useRouter",
				"uses a router call",
			],
			"components/funnel-editor.tsx": ["uses useRouter", "uses a router call"],
		});
		expect(read("components/funnel-editor.tsx").match(/router\..+/g)).toEqual([
			"router.replace(hrefWith(path, params));",
			"router.refresh();",
			"router.replace(hrefWith(path, new URLSearchParams(query)));",
		]);
		expect(
			read("components/onboarding/add-site.tsx").match(/router\..+/g),
		).toEqual([
			`router.push(\`/setup/\${encodeURIComponent(input.slug)}\`);`,
			"router.refresh();",
		]);
		expect(
			read("components/onboarding/recheck.tsx").match(/router\.\w+\([^)]*\)/g),
		).toEqual(["router.refresh()", "router.refresh()"]);
		const found = sources.flatMap((rel) =>
			navigationReasons(read(rel), NAVIGATION_ALLOWED[rel]).map(
				(reason) => `${rel} ${reason}`,
			),
		);
		expect(found).toEqual([]);
		expect(navigationReasons(`redirect(x)`, ["uses redirect"])).toEqual([]);
		expect(navigationReasons(`const open = true; onOpenChange(open)`)).toEqual(
			[],
		);
		expect(navigationReasons(`<Link href="/">x</Link> usePathname()`)).toEqual(
			[],
		);
	});

	it("scans a planted file with every sink, and one known sink fails it", () => {
		const planted = sinks.map(([, text]) => text).join("\n");
		// A control. The scan of a file that holds a known sink is not empty.
		expect(
			scanSource("components/planted.tsx", planted).length,
		).toBeGreaterThan(sinks.length / 2);
		expect(scanSource("components/planted.tsx", `el.innerHTML = x`)).toEqual([
			"uses innerHTML",
		]);
		expect(scanSource("components/clean.tsx", `<p>{value}</p>`)).toEqual([]);
	});

	it("scans every source file of the dashboard with the one scan", () => {
		const found = sources.flatMap((rel) =>
			scanSource(rel, read(rel)).map((reason) => `${rel} ${reason}`),
		);
		expect(found).toEqual([]);
	});
});

describe("email disclosure (#39)", () => {
	it("names the provider only on the email settings page", () => {
		const places = dashboardFiles()
			.filter((file) => SOURCE.test(file) && !TEST_FILE.test(file))
			.flatMap((file) =>
				Array.from(read(file).matchAll(/\bmolted\b/gi), () => file),
			);
		const settings = "app/s/[slug]/email/page.tsx";
		expect(places).toEqual([settings]);
		expect(read(settings).replace(/\s+/g, " ")).toContain(
			"Email from this tool is sent through Molted Email. Analytics work without it.",
		);
	});
	it("explains the optional service once in the README", () => {
		const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
		expect(readme.match(/\bMolted Email\b/g)).toHaveLength(1);
		expect(readme.replace(/\s+/g, " ")).toContain(
			"## Email Reports and alerts are sent by email through Molted Email (https://molted.email). Email is optional. Every analytics feature works without it, and nothing is emailed until you set it up.",
		);
	});
});
