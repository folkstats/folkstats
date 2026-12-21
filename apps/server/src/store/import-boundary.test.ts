import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import {
	EVENT_TABLE_NAMES,
	type EventDatabase,
	LINK_TABLE_NAMES,
} from "../db/event-tables.js";

/**
 * The event tables are reached through the EventStore and nowhere else.
 * The files that ARE the EventStore implementation are named below, each
 * with the reason it is one. Every other source file must
 *
 *   (a) not import the table module,
 *   (b) not import the query builder, and
 *   (c) hold no SQL fragment that names an event table.
 *
 * (a) and (b) read the import specifiers of every file under `apps`,
 * `packages` and `scripts`. (c) reads the raw text of every source file that
 * is not a test. A test may name a table, because it checks the database
 * directly. See the four statements about this check in the pull request for
 * #13, which says what the text scan cannot see.
 */

const repoRoot = new URL("../../../../", import.meta.url).pathname;
const TABLE_MODULE = "apps/server/src/db/event-tables.ts";
const BOUNDARY_TEST = "apps/server/src/store/import-boundary.test.ts";

/**
 * The files that are the EventStore implementation, and why each is one. A
 * new file that writes SQL against an event table is added here with its
 * reason, in the pull request that adds it, or it is a failure.
 */
export const EVENT_STORE_FILES = new Map<string, string>([
	[
		"apps/server/src/store/pg-retention.ts",
		"The EventStore's transactional retention pass. Link tables stay inside pg-identity.",
	],
	[
		"apps/server/src/store/pg-search-evidence.ts",
		"The EventStore's grouped session and landing reads for #447. No identity joins.",
	],
	[
		"apps/server/src/store/privacy-evidence.ts",
		"The EventStore reads site activity clocks and trait presence for #407. Only pg-identity reads the links.",
	],
	[
		"apps/server/src/store/pg-override.ts",
		"The SQL for actor decisions under session locks, shared by event and identity writes.",
	],
	[
		"apps/server/src/store/pg-event-store.ts",
		"The Postgres EventStore: writes, salts, sessions and the partition check.",
	],
	[
		"apps/server/src/store/pg-query.ts",
		"The SQL of the query API's reads, called only from the store above.",
	],
	[
		"apps/server/src/store/pg-identity.ts",
		"The SQL of identity links and of the actor of an event (#79), called only from the store above.",
	],
	[
		"apps/server/src/store/pg-attribution.ts",
		"The reads of sessions that attribute money (#18), called only from the revenue store's transaction. It reads the link tables through the identity module.",
	],
]);

/**
 * The one file that may name a link table (#79). The actor of an event is
 * worked out there and nowhere else, so every consumer gets the same rules.
 */
const IDENTITY_MODULE = "apps/server/src/store/pg-identity.ts";

/** The query builder module. Only the store may import it. */
const QUERY_BUILDER = "apps/server/src/store/pg-query.ts";

/** A file the text scan skips because it is a test. */
const TEST_FILE = /(?:\.i?test\.[cm]?[jt]sx?|\.spec\.[cm]?[jt]sx?)$/;
/** Test fixtures excluded from the server build seed and inspect scratch databases. */
const TEST_SUPPORT_DIR = "apps/server/src/testing/";

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const SKIPPED_DIRS = new Set([
	"node_modules",
	"dist",
	".next",
	".turbo",
	".claude",
	".git",
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		if (SKIPPED_DIRS.has(entry)) continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) sourceFiles(full, out);
		else if (SOURCE_FILE.test(entry)) out.push(full);
	}
	return out;
}

/** Every file of the repository's source, from the packages, the apps and the scripts. */
export function scanTargets(root: string): string[] {
	return ["apps", "packages", "scripts"].flatMap((top) => {
		try {
			return sourceFiles(join(root, top));
		} catch {
			return [];
		}
	});
}

/**
 * The module specifiers a file names in a static import, an export-from, a
 * dynamic import with a plain string, or a require with a plain string.
 */
export function specifiersOf(text: string): string[] {
	const found: string[] = [];
	const patterns = [
		/\b(?:import|export)\b[^'"`;]*?\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
		/\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) found.push(match[1] as string);
	}
	return found;
}

/** The files, other than the allowed ones, that import the table module. */
export function offenders(
	root: string,
	files: string[],
	allowed: Set<string> = new Set([
		TABLE_MODULE,
		...EVENT_STORE_FILES.keys(),
		BOUNDARY_TEST,
	]),
): string[] {
	return importers(root, files, /(^|\/)event-tables(\.[cm]?[jt]s)?$/, allowed);
}

/** The files, other than the allowed ones, that import the query builder. */
export function builderImporters(
	root: string,
	files: string[],
	allowed: Set<string> = new Set([
		// Ranks both sources with the native builder. No direct event table access.
		"apps/server/src/store/pg-history-query.ts",
		// Reuses conversion and funnel queries in the same comparison snapshot.
		// No direct event or identity table access.
		"apps/server/src/store/pg-marker-comparison.ts",
		"apps/server/src/store/pg-event-store.ts",
		BOUNDARY_TEST,
	]),
): string[] {
	return importers(root, files, /(^|\/)pg-query(\.[cm]?[jt]s)?$/, allowed);
}

function importers(
	root: string,
	files: string[],
	target: RegExp,
	allowed: Set<string>,
): string[] {
	return files
		.map((file) => relative(root, file))
		.filter((rel) => !allowed.has(rel))
		.filter((rel) =>
			specifiersOf(readFileSync(join(root, rel), "utf8")).some((spec) =>
				target.test(spec),
			),
		);
}

const NAMES = EVENT_TABLE_NAMES.join("|");
/**
 * A table named after a SQL word, in raw SQL text (`from events`, `join
 * sessions s`, `insert into events_2026_10`), or as the first argument of a
 * Kysely builder call (`selectFrom("events")`). A partition is a table named
 * `events_` and more.
 */
const SQL_FRAGMENT = new RegExp(
	`\\b(?:from|join|into|update|delete\\s+from|table)\\s+(?:only\\s+)?(?:"?public"?\\.)?"?(?:${NAMES})(?:_[a-z0-9_]+)?\\b|\\b(?:selectFrom|insertInto|deleteFrom|updateTable|innerJoin|leftJoin|rightJoin|fullJoin)\\(\\s*["'\`](?:${NAMES})\\b`,
	"i",
);

/** True when the text holds a fragment that names an event table. */
export function namesEventTable(text: string): boolean {
	return SQL_FRAGMENT.test(text);
}

/**
 * The files, other than the allowed ones and the tests, whose text names an
 * event table in a SQL fragment.
 */
export function sqlOffenders(
	root: string,
	files: string[],
	allowed: Set<string> = new Set([
		TABLE_MODULE,
		...EVENT_STORE_FILES.keys(),
		BOUNDARY_TEST,
	]),
): string[] {
	return files
		.map((file) => relative(root, file))
		.filter((rel) => !allowed.has(rel))
		.filter((rel) => !TEST_FILE.test(rel) && !rel.startsWith(TEST_SUPPORT_DIR))
		.filter((rel) => namesEventTable(readFileSync(join(root, rel), "utf8")));
}

describe("the event table import boundary", () => {
	const files = scanTargets(repoRoot);

	it("scans real source, and the files of the store are among it", () => {
		const rels = files.map((file) => relative(repoRoot, file));
		expect(rels).toContain(TABLE_MODULE);
		for (const file of EVENT_STORE_FILES.keys()) expect(rels).toContain(file);
		expect(files.length).toBeGreaterThan(10);
		console.log(
			`import boundary: scanned ${files.length} source files under apps, packages and scripts`,
		);
	});

	it("names the files of the store, each with a reason, and each one exists", () => {
		for (const [file, reason] of EVENT_STORE_FILES) {
			expect(reason.length, file).toBeGreaterThan(10);
			expect(statSync(join(repoRoot, file)).isFile(), file).toBe(true);
		}
		expect(EVENT_STORE_FILES.has(QUERY_BUILDER)).toBe(true);
	});

	it("(a) finds no module outside the EventStore implementation that imports the event tables", () => {
		expect(offenders(repoRoot, files)).toEqual([]);
	});

	it("(b) finds no module outside the store that imports the query builder", () => {
		expect(builderImporters(repoRoot, files)).toEqual([]);
	});

	it("(c) finds no source file outside the store that names an event table in SQL", () => {
		expect(sqlOffenders(repoRoot, files)).toEqual([]);
	});

	it("sees the query builder when it is not on the list", () => {
		// Without the list, the scan finds the two files of the store. This is the
		// check that the builder is in sight of the text scan.
		const found = sqlOffenders(repoRoot, files, new Set([BOUNDARY_TEST]));
		expect(found).toContain(QUERY_BUILDER);
		expect(found).toContain("apps/server/src/store/pg-event-store.ts");
	});

	it("sees every way of importing that it has a branch for", () => {
		const hits = (text: string) =>
			specifiersOf(text).some((spec) => /event-tables/.test(spec));
		expect(hits(`import { a } from "../db/event-tables.js";`)).toBe(true);
		expect(hits(`import type { A } from '../db/event-tables.js'`)).toBe(true);
		expect(hits(`export * from "./db/event-tables.js";`)).toBe(true);
		expect(hits(`import "./db/event-tables.js";`)).toBe(true);
		expect(hits(`const m = await import("./db/event-tables.js");`)).toBe(true);
		expect(hits(`const m = require("./db/event-tables");`)).toBe(true);
		expect(hits(`import {\n  a,\n  b,\n} from "../db/event-tables.js";`)).toBe(
			true,
		);
		expect(hits(`import { a } from "./other.js";`)).toBe(false);
	});

	it("sees every SQL shape it has a branch for, and not prose or other tables", () => {
		for (const text of [
			"select 1 from events e",
			"select 1\n  from\n  sessions s",
			"FROM EVENTS",
			"events e left join sessions s on s.id = e.session_id",
			"insert into events (a) values (1)",
			"update sessions set a = 1",
			"delete from visitor_salts where day < $1",
			"create table events_2026_10 partition of events",
			"select * from events_default",
			'select 1 from "events"',
			"select 1 from public.sessions",
			'db.selectFrom("sessions").selectAll()',
			"db.insertInto('events')",
			"db.deleteFrom(`visitor_salts`)",
			'db.updateTable("sessions")',
			'q.innerJoin("events", "a", "b")',
		]) {
			expect(namesEventTable(text), text).toBe(true);
		}
		for (const text of [
			"select 1 from sites s",
			"const events = []; events.push(1)",
			"an events table is a table",
			"the sessions of a site",
			"select 1 from site_events",
			'db.selectFrom("sites")',
		]) {
			expect(namesEventTable(text), text).toBe(false);
		}
	});

	describe("on a tree with a planted file for each rule", () => {
		function plant(files: Record<string, string>) {
			const root = mkdtempSync(join(tmpdir(), "mm-boundary-"));
			const paths: string[] = [];
			for (const [rel, text] of Object.entries(files)) {
				const full = join(root, rel);
				mkdirSync(dirname(full), { recursive: true });
				writeFileSync(full, text);
				paths.push(full);
			}
			return { root, paths, done: () => rmSync(root, { recursive: true }) };
		}

		it("flags each, and leaves the files of the store and the tests alone", () => {
			const tree = plant({
				"apps/server/src/store/pg-event-store.ts":
					'import "./pg-query.js"; import "../db/event-tables.js"; const q = "select 1 from events";',
				"apps/server/src/store/pg-query.ts":
					'const q = "select 1 from sessions s";',
				"apps/server/src/db/event-tables.ts": "export const x = 1;",
				"apps/server/src/other.ts": 'import { x } from "./db/event-tables.js";',
				"apps/server/src/builder.ts":
					'import { run } from "./store/pg-query.js";',
				"apps/server/src/sql.ts":
					"export const q = `select 1 from sessions s`;",
				"apps/server/src/kysely.ts": 'db.selectFrom("events").selectAll();',
				"apps/server/src/fine.ts": 'export const q = "select 1 from sites";',
				"apps/server/src/thing.itest.ts":
					'await pool.query("select 1 from events");',
				"apps/server/src/thing.test.ts": 'const q = "from sessions";',
				"apps/server/src/testing/harness.ts":
					'const q = "select 1 from events";',
			});
			try {
				const allowed = new Set([
					"apps/server/src/db/event-tables.ts",
					"apps/server/src/store/pg-event-store.ts",
					"apps/server/src/store/pg-query.ts",
				]);
				expect(offenders(tree.root, tree.paths, allowed)).toEqual([
					"apps/server/src/other.ts",
				]);
				expect(
					builderImporters(
						tree.root,
						tree.paths,
						new Set(["apps/server/src/store/pg-event-store.ts"]),
					),
				).toEqual(["apps/server/src/builder.ts"]);
				expect(sqlOffenders(tree.root, tree.paths, allowed).sort()).toEqual([
					"apps/server/src/kysely.ts",
					"apps/server/src/sql.ts",
				]);
			} finally {
				tree.done();
			}
		});
	});

	it("names the event tables it knows, so a new one makes this list stale", () => {
		expect([...EVENT_TABLE_NAMES]).toEqual([
			"events",
			"visitor_salts",
			"sessions",
			"server_event_keys",
			"event_names",
			"property_keys",
			"user_traits",
			"site_latest_events",
			"actor_overrides",
			"identity_links",
			"shared_visitors",
		]);
		expect([...LINK_TABLE_NAMES]).toEqual([
			"identity_links",
			"shared_visitors",
		]);
	});
});

/**
 * A link table's name anywhere in the text, as a word: in SQL, in a builder
 * call, in a list, in `sql.table`, in a variable, and in a comment too. Only
 * the identity module, the table module and this test may write it. What it
 * cannot see is a name put together at run time, such as
 * `"identity" + "_links"`. Review covers that, and the typed fixture at the
 * end of this file holds the builder's forms.
 */
const LINK_WORD = new RegExp(`\\b(?:${LINK_TABLE_NAMES.join("|")})\\b`);

/**
 * The source files, other than the identity module, the table module and the
 * tests, whose text names a link table.
 */
export function linkOffenders(
	root: string,
	files: string[],
	allowed: Set<string> = new Set([
		IDENTITY_MODULE,
		TABLE_MODULE,
		BOUNDARY_TEST,
	]),
): string[] {
	return files
		.map((file) => relative(root, file))
		.filter((rel) => !allowed.has(rel))
		.filter((rel) => !TEST_FILE.test(rel) && !rel.startsWith(TEST_SUPPORT_DIR))
		.filter((rel) => LINK_WORD.test(readFileSync(join(root, rel), "utf8")));
}

describe("the link tables (#79)", () => {
	const files = scanTargets(repoRoot);

	it("are named in SQL by the identity module of the store and by no other source file", () => {
		expect(linkOffenders(repoRoot, files)).toEqual([]);
	});

	it("are seen in the identity module and the table module when they are not on the list", () => {
		expect(
			linkOffenders(repoRoot, files, new Set([BOUNDARY_TEST])).sort(),
		).toEqual([TABLE_MODULE, IDENTITY_MODULE].sort());
	});

	it("flags a planted file in the store, outside it and in a raw statement, and leaves tests alone", () => {
		const root = mkdtempSync(join(tmpdir(), "mm-links-"));
		const plant = (rel: string, text: string) => {
			const full = join(root, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, text);
			return full;
		};
		try {
			const paths = [
				plant(IDENTITY_MODULE, 'db.selectFrom("identity_links")'),
				plant(
					"apps/server/src/store/pg-query.ts",
					"const q = `left join identity_links l on l.session_id = e.session_id`;",
				),
				plant(
					"apps/server/src/actors.ts",
					"db.selectFrom('shared_visitors').selectAll()",
				),
				plant(
					"apps/server/src/fine.ts",
					"// identity links are read in the store only",
				),
				plant(
					"apps/server/src/links.itest.ts",
					'pool.query("select * from identity_links")',
				),
				plant(
					"apps/server/src/comma.ts",
					"const q = `select 1 from events e, identity_links l`;",
				),
				plant(
					"apps/server/src/using.ts",
					"const q = `delete from events e using shared_visitors s`;",
				),
				plant(
					"apps/server/src/truncate.ts",
					"const q = `truncate identity_links`;",
				),
				plant(
					"apps/server/src/list.ts",
					'db.selectFrom(["events", "identity_links"])',
				),
				plant(
					"apps/server/src/raw.ts",
					'const marks = sql.table("shared_visitors");',
				),
				plant(
					"apps/server/src/variable.ts",
					'const table = "identity_links";\ndb.selectFrom(table);',
				),
			];
			expect(linkOffenders(root, paths).sort()).toEqual([
				"apps/server/src/actors.ts",
				"apps/server/src/comma.ts",
				"apps/server/src/list.ts",
				"apps/server/src/raw.ts",
				"apps/server/src/store/pg-query.ts",
				"apps/server/src/truncate.ts",
				"apps/server/src/using.ts",
				"apps/server/src/variable.ts",
			]);
		} finally {
			rmSync(root, { recursive: true });
		}
	});
});

/**
 * Never called. `pnpm typecheck` reads it (#79). The event store's database
 * type has no link table, so every form below is a type error, and the
 * directive above each one makes the typecheck fail when a form compiles.
 * Only `store/pg-identity.ts` adds the link tables to the type, with
 * `withTables`. A raw statement is not typed, and the text scan above covers
 * it.
 */
export function linkTablesOutsideTheType(db: Kysely<EventDatabase>) {
	const name = "shared_visitors" as const;
	const events = db.selectFrom("events");
	return [
		// @ts-expect-error The link tables are not in EventDatabase.
		db.selectFrom("identity_links"),
		// @ts-expect-error A comma join.
		db.selectFrom(["events", "identity_links"]),
		// @ts-expect-error A name in a variable.
		db.selectFrom(name),
		// @ts-expect-error A join.
		events.innerJoin("identity_links as l", (join) => join),
		// @ts-expect-error A delete with a using clause.
		db.deleteFrom("events").using("shared_visitors"),
		// @ts-expect-error An insert.
		db.insertInto("shared_visitors"),
		// @ts-expect-error An update.
		db.updateTable("identity_links"),
		// @ts-expect-error A delete.
		db.deleteFrom("identity_links"),
	];
}

describe("the type of the event store's database (#79)", () => {
	it("is held by the typecheck, through a function that is never called", () => {
		expect(typeof linkTablesOutsideTheType).toBe("function");
	});
});
