import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	MAX_EVENT_NAME_LENGTH,
	MAX_PARAM_VALUE_LENGTH,
	MAX_PATH_LENGTH,
	MAX_USER_ID_LENGTH,
} from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { ACTOR_KINDS } from "../query/definitions.js";
import { CHANNELS } from "../sources/channels.js";
import { MAX_HOST_LENGTH, MAX_SOURCE_LENGTH } from "../sources/classify.js";
import { MAX_PAGE_LENGTH } from "../store/event-store.js";

/**
 * No row that the tables accept may be too wide for an index (#158).
 *
 * A btree entry holds at most 2,704 bytes on Postgres's 8 kB pages, and the
 * columns an index carries along count. An entry that is wider is refused
 * with SQLSTATE 54000. When the row is already there, the migration that
 * makes the index fails and the server does not boot. When the index is
 * already there, the row is refused and its event is dropped.
 *
 * So this works the widest entry of every index out by arithmetic, from the
 * caps the code holds, which are the caps the tables check. A column is as
 * wide as its cap in characters times four, the most bytes UTF-8 takes for
 * one character, because the tables count characters and a writer that is
 * not ingest (the demo seed, a later feature) may fill them. Nothing is
 * assumed to compress. A cap that is raised later, or a column that is added
 * to an index, fails here before it meets a database. `index-row-size.itest.ts`
 * stores such rows in a real Postgres and holds the caps against the tables'
 * own checks.
 */

/** `BTMaxItemSize` for 8 kB pages, as the server's own error names it. */
export const BTREE_MAX_ROW_BYTES = 2704;
/** The room every index keeps free of the limit, in the worst case. */
const MARGIN_BYTES = 256;
const BYTES_PER_CHARACTER = 4;

interface Width {
	/** The most bytes of data. */
	bytes: number;
	/** A `text` or `bytea` value has a length word before it. */
	varlena: boolean;
	/** What the start of the value is aligned to. */
	align: 1 | 4 | 8;
}

const fixed = (bytes: number, align: 1 | 4 | 8): Width => ({
	bytes,
	varlena: false,
	align,
});
const text = (characters: number): Width => ({
	bytes: characters * BYTES_PER_CHARACTER,
	varlena: true,
	align: 4,
});

const UUID = fixed(16, 1);
const TIMESTAMP = fixed(8, 8);
/** A visitor id is 16 bytes, held by a check of each table. */
const VISITOR_ID: Width = { bytes: 16, varlena: true, align: 4 };

/** A kind of actor (#249), one of the four names by a check. Plain ASCII. */
const KIND: Width = {
	bytes: Math.max(...ACTOR_KINDS.map((name) => name.length)),
	varlena: true,
	align: 4,
};

/** The widest value of every column that an index of an event table holds. */
export const COLUMN_WIDTHS: Record<string, Record<string, Width>> = {
	events: {
		site_id: UUID,
		received_at: TIMESTAMP,
		id: fixed(8, 8),
		visitor_id: VISITOR_ID,
		session_id: UUID,
		// `pageview` or `event`, by a check. Plain ASCII.
		type: { bytes: "pageview".length, varlena: true, align: 4 },
		name: text(MAX_EVENT_NAME_LENGTH),
		path: text(MAX_PATH_LENGTH),
		// The site's own id for the account, 1 to 256 characters by a check.
		user_id: text(MAX_USER_ID_LENGTH),
		kind: KIND,
	},
	sessions: {
		id: UUID,
		site_id: UUID,
		visitor_id: VISITOR_ID,
		started_at: TIMESTAMP,
		last_activity_at: TIMESTAMP,
		// One of the seven names, by a check. Plain ASCII.
		channel: {
			bytes: Math.max(...CHANNELS.map((name) => name.length)),
			varlena: true,
			align: 4,
		},
		source: text(MAX_SOURCE_LENGTH),
		referrer_host: text(MAX_HOST_LENGTH),
		utm_source: text(MAX_PARAM_VALUE_LENGTH),
		utm_medium: text(MAX_PARAM_VALUE_LENGTH),
		utm_campaign: text(MAX_PARAM_VALUE_LENGTH),
		utm_term: text(MAX_PARAM_VALUE_LENGTH),
		utm_content: text(MAX_PARAM_VALUE_LENGTH),
		landing_page: text(MAX_PAGE_LENGTH),
		exit_page: text(MAX_PAGE_LENGTH),
		entry_page: text(MAX_PAGE_LENGTH),
		bounce: fixed(1, 1),
		duration_seconds: fixed(4, 4),
		pageviews: fixed(4, 4),
		events: fixed(4, 4),
		kind: KIND,
	},
};

export interface IndexDefinition {
	name: string;
	table: string;
	columns: string[];
}

/**
 * The indexes the migrations leave, read from their text: every
 * `create index`, less every `drop index`, with the key columns and the
 * carried ones. An index on an expression is not understood and throws.
 */
export function indexesOf(sql: string): {
	made: IndexDefinition[];
	dropped: string[];
} {
	const code = sql
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("--"))
		.join("\n");
	const made: IndexDefinition[] = [];
	const create =
		/create\s+(?:unique\s+)?index\s+(\w+)\s+on\s+(\w+)\s*\(([^()]*)\)(?:\s*include\s*\(([^()]*)\))?/gi;
	for (const match of code.matchAll(create)) {
		const list = (part: string | undefined) =>
			(part ?? "")
				.split(",")
				.map((column) => column.trim().split(/\s+/)[0] ?? "")
				.filter((column) => column !== "");
		made.push({
			name: match[1] as string,
			table: match[2] as string,
			columns: [...list(match[3]), ...list(match[4])],
		});
	}
	const all = code.match(/create\s+(?:unique\s+)?index\b/gi) ?? [];
	if (all.length !== made.length) {
		throw new Error("An index statement was not understood.");
	}
	const dropped = [...code.matchAll(/drop\s+index\s+([\w\s,]+);/gi)].flatMap(
		(match) => (match[1] as string).split(",").map((name) => name.trim()),
	);
	return { made, dropped };
}

/**
 * The widest entry of an index, in bytes. The header of an index entry is 8
 * bytes and its map of nulls rounds it up to 16. Each value starts at its
 * alignment, and the most padding that can cost is counted for every one. A
 * `text` or `bytea` value has a length word of up to 4 bytes.
 */
export function widestEntry(index: IndexDefinition): number {
	const widths = COLUMN_WIDTHS[index.table];
	if (widths === undefined) throw new Error(`No widths for ${index.table}.`);
	let size = 16;
	for (const column of index.columns) {
		const width = widths[column];
		if (width === undefined) {
			throw new Error(
				`The index ${index.name} holds ${index.table}.${column}, which has no width here. Add its cap to COLUMN_WIDTHS.`,
			);
		}
		size += width.align - 1 + (width.varlena ? 4 : 0) + width.bytes;
	}
	return size;
}

const directory = resolve(import.meta.dirname, "../../../../db/migrations");

function liveIndexes(): IndexDefinition[] {
	const live = new Map<string, IndexDefinition>();
	for (const file of readdirSync(directory).sort()) {
		if (!file.endsWith(".sql")) continue;
		// Statement by statement, in order, so an index dropped and made again
		// under its own name (0036) is the one made last.
		const code = readFileSync(join(directory, file), "utf8")
			.split("\n")
			.filter((line) => !line.trimStart().startsWith("--"))
			.join("\n");
		for (const statement of code.split(";")) {
			const { made, dropped } = indexesOf(`${statement};`);
			for (const name of dropped) live.delete(name);
			for (const index of made) live.set(index.name, index);
		}
	}
	return [...live.values()].filter((index) => index.table in COLUMN_WIDTHS);
}

describe("the widest entry of every index of the event tables", () => {
	const indexes = liveIndexes();

	it("reads the indexes the migrations leave, the dropped ones not among them", () => {
		expect(indexes.map((index) => index.name).sort()).toEqual([
			"events_site_declared_time",
			"events_site_name_time",
			"events_site_name_time_other",
			"events_site_path_visitor",
			"events_site_path_visitor_other",
			"events_site_request_time",
			"events_site_server_time",
			"events_site_time_cover",
			"events_site_time_cover_other",
			"events_site_time_no_session",
			"events_site_time_no_session_other",
			"events_site_user_server_time",
			"events_site_visitor_time",
			"sessions_site_exit_page",
			"sessions_site_exit_page_other",
			"sessions_site_landing_page",
			"sessions_site_landing_page_other",
			"sessions_site_long",
			"sessions_site_started_cover",
			"sessions_site_started_cover_other",
			"sessions_site_visitor_activity",
		]);
	});

	it("stays under the limit of a btree entry, with room to spare", () => {
		const sizes = indexes.map((index) => ({
			name: index.name,
			bytes: widestEntry(index),
		}));
		console.log(
			`widest index entries: ${sizes.map((s) => `${s.name} ${s.bytes}`).join(", ")} of ${BTREE_MAX_ROW_BYTES}`,
		);
		for (const { name, bytes } of sizes) {
			expect(bytes, name).toBeLessThanOrEqual(
				BTREE_MAX_ROW_BYTES - MARGIN_BYTES,
			);
		}
	});

	it("counts a path at 2,048 bytes and a campaign value at 400", () => {
		// The caps are counted in characters and a character is up to four bytes.
		expect(COLUMN_WIDTHS.sessions?.landing_page?.bytes).toBe(2048);
		expect(COLUMN_WIDTHS.events?.path?.bytes).toBe(2048);
		expect(COLUMN_WIDTHS.sessions?.utm_campaign?.bytes).toBe(400);
		expect(COLUMN_WIDTHS.sessions?.source?.bytes).toBe(1012);
	});

	it("cannot hold both page columns of a session in one entry, which is why they have an index each", () => {
		const both: IndexDefinition = {
			name: "both_pages",
			table: "sessions",
			columns: ["site_id", "started_at", "landing_page", "exit_page"],
		};
		expect(widestEntry(both)).toBeGreaterThan(BTREE_MAX_ROW_BYTES);
	});

	it("fails for a column it has no width for, so a column added to an index is seen", () => {
		expect(() =>
			widestEntry({
				name: "x",
				table: "sessions",
				columns: ["site_id", "rules_version"],
			}),
		).toThrow(/has no width here/);
	});

	it("reads an index statement with carried columns, a condition and an order", () => {
		const read = indexesOf(`
			-- create index in_a_comment on sessions (id);
			create index a on events (site_id, received_at)
				include (visitor_id, path)
				where session_id is null;
			create index b on sessions (site_id, visitor_id, last_activity_at desc);
			drop index c;
			drop index d, e;`);
		expect(read.made).toEqual([
			{
				name: "a",
				table: "events",
				columns: ["site_id", "received_at", "visitor_id", "path"],
			},
			{
				name: "b",
				table: "sessions",
				columns: ["site_id", "visitor_id", "last_activity_at"],
			},
		]);
		expect(read.dropped).toEqual(["c", "d", "e"]);
		expect(() =>
			indexesOf("create index f on events ((lower(path)));"),
		).toThrow(/not understood/);
	});
});
