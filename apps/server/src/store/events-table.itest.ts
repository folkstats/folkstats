import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";

/**
 * The partitioned events table (#21), on a real database. The migration is
 * applied in two steps so that the placeholder's rows can be written first.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const early = mkdtempSync(join(tmpdir(), "mm-early-"));

/** The month, in UTC, `offset` months from the one that holds `now`. */
function monthStart(now: Date, offset: number): Date {
	return new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1),
	);
}
function partitionName(month: Date): string {
	const mm = String(month.getUTCMonth() + 1).padStart(2, "0");
	return `events_${month.getUTCFullYear()}_${mm}`;
}

let siteId = "";
const placeholderRows = [
	{ type: "pageview", name: null },
	{ type: "event", name: "signup" },
	{ type: "event", name: "checkout" },
];
const SYSTEM_PARTITIONS = "events_default";

beforeAll(async () => {
	mkdirSync(early, { recursive: true });
	for (const file of [
		"0001_events.sql",
		"0002_sites.sql",
		"0003_events_site_and_name.sql",
	]) {
		cpSync(join(directory, file), join(early, file));
	}
	const { pool } = scratch();
	await runMigrations({ pool, directory: early });
	// A plain insert, because the site store reads columns that later migrations
	// add, and this database has only the first three.
	siteId = (
		await pool.query<{ id: string }>(
			"insert into sites (slug, name, site_key, time_zone, base_currency) values ('moved', 'Moved', 'mm_moved', 'UTC', 'USD') returning id",
		)
	).rows[0]?.id as string;
	for (const [i, row] of placeholderRows.entries()) {
		await pool.query(
			"insert into events (received_at, type, site_id, name) values ($1, $2, $3, $4)",
			[new Date(Date.UTC(2020, 0, 1 + i)), row.type, siteId, row.name],
		);
	}
	// Applies 0004 on top of a database that already holds rows.
	await runMigrations({ pool, directory });
});
afterAll(() => rmSync(early, { recursive: true, force: true }));

const partitionsOf = async () =>
	(
		await scratch().pool.query<{ name: string }>(
			"select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'events'::regclass order by 1",
		)
	).rows.map((r) => r.name);

describe("the partitioned events table", () => {
	it("is partitioned by range on received_at", async () => {
		const { rows } = await scratch().pool.query(
			"select partstrat, pg_get_partkeydef('events'::regclass) as def from pg_partitioned_table where partrelid = 'events'::regclass",
		);
		expect(rows[0].partstrat).toBe("r");
		expect(rows[0].def).toBe("RANGE (received_at)");
	});

	it("has 24 monthly partitions from the current month on and a default one", async () => {
		const now = new Date();
		const expected = Array.from({ length: 24 }, (_, i) =>
			partitionName(monthStart(now, i)),
		);
		expect(await partitionsOf()).toEqual(
			[...expected, SYSTEM_PARTITIONS].sort(),
		);
	});

	it("puts a row with a time inside a month in that month's partition", async () => {
		const { pool } = scratch();
		const now = new Date();
		for (const offset of [0, 1, 23]) {
			const at = new Date(monthStart(now, offset).getTime() + 86_400_000 * 3);
			const { rows } = await pool.query(
				"insert into events (received_at, type, site_id) values ($1, 'pageview', $2) returning tableoid::regclass::text as part",
				[at, siteId],
			);
			expect(rows[0].part).toBe(partitionName(monthStart(now, offset)));
		}
	});

	it("puts the first instant of a month in that month and the last instant in the one before", async () => {
		const { pool } = scratch();
		const next = monthStart(new Date(), 1);
		const first = await pool.query(
			"insert into events (received_at, type, site_id) values ($1, 'pageview', $2) returning tableoid::regclass::text as part",
			[next, siteId],
		);
		const last = await pool.query(
			"insert into events (received_at, type, site_id) values ($1, 'pageview', $2) returning tableoid::regclass::text as part",
			[new Date(next.getTime() - 1), siteId],
		);
		expect(first.rows[0].part).toBe(partitionName(next));
		expect(last.rows[0].part).toBe(partitionName(monthStart(new Date(), 0)));
	});

	it("puts a time five years ahead in the default partition, and the check reports it", async () => {
		const { pool } = scratch();
		const far = new Date(
			Date.UTC(new Date().getUTCFullYear() + 5, 5, 15, 12, 0, 0),
		);
		const { rows } = await pool.query(
			"insert into events (received_at, type, site_id) values ($1, 'pageview', $2) returning tableoid::regclass::text as part",
			[far, siteId],
		);
		expect(rows[0].part).toBe("events_default");
		const check = await new PgEventStore(pool).checkPartitions(new Date(), 3);
		// The 2020 rows of the placeholder sit there too, so this is three plus one.
		expect(check.defaultPartitionRows).toBe(placeholderRows.length + 1);
		expect(check.missingMonths).toEqual([]);
	});

	it("kept the placeholder's rows with their site, type and name, and dropped the placeholder", async () => {
		const { rows } = await scratch().pool.query(
			"select site_id, type, name, received_at, properties from events where received_at < '2021-01-01' order by received_at",
		);
		expect(
			rows.map((r) => ({ type: r.type, name: r.name, site: r.site_id })),
		).toEqual(placeholderRows.map((r) => ({ ...r, site: siteId })));
		expect(rows.every((r) => Object.keys(r.properties).length === 0)).toBe(
			true,
		);
		const left = await scratch().pool.query(
			"select to_regclass('events_placeholder') as t",
		);
		expect(left.rows[0].t).toBeNull();
	});

	it("keeps counting ids after the rows it carried over", async () => {
		const { rows } = await scratch().pool.query(
			"insert into events (received_at, type, site_id) values (now(), 'pageview', $1) returning id",
			[siteId],
		);
		expect(Number(rows[0].id)).toBeGreaterThan(placeholderRows.length);
	});

	it("keeps the checks, the foreign key and the new column", async () => {
		const { pool } = scratch();
		const bad = async (sql: string, args: unknown[]) =>
			pool.query(sql, args).then(
				() => "accepted",
				(error: { code?: string }) => error.code,
			);
		const base =
			"insert into events (received_at, type, site_id, name, properties) values (now(), $1, $2, $3, $4)";
		expect(await bad(base, ["click", siteId, null, "{}"])).toBe("23514");
		expect(await bad(base, ["pageview", siteId, "x", "{}"])).toBe("23514");
		expect(await bad(base, ["event", siteId, null, "{}"])).toBe("23514");
		expect(await bad(base, ["event", siteId, "x".repeat(121), "{}"])).toBe(
			"23514",
		);
		expect(await bad(base, ["event", siteId, "ok", "[1]"])).toBe("23514");
		expect(await bad(base, ["event", siteId, "ok", "null"])).toBe("23514");
		expect(
			await bad(base, [
				"event",
				"00000000-0000-4000-8000-000000000000",
				"ok",
				"{}",
			]),
		).toBe("23503");
		const column = await pool.query(
			"select data_type, is_nullable, column_default from information_schema.columns where table_name = 'events' and column_name = 'properties'",
		);
		expect(column.rows[0].data_type).toBe("jsonb");
		expect(column.rows[0].is_nullable).toBe("NO");
		expect(column.rows[0].column_default).toContain("'{}'");
	});

	it("has the primary key on the partition key and its indexes, each report index split by the kind of actor", async () => {
		const { rows } = await scratch().pool.query<{
			indexname: string;
			indexdef: string;
		}>(
			"select indexname, indexdef from pg_indexes where tablename = 'events' order by indexname",
		);
		const defs = rows.map((r) => r.indexdef);
		expect(rows.map((r) => r.indexname)).toEqual([
			"events_pkey",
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
		]);
		expect(
			defs.some((d) => /\(received_at, id\)/.test(d) && /UNIQUE/.test(d)),
		).toBe(true);
		// Added with the visitor column (0005, #37).
		expect(
			defs.some((d) => /\(site_id, visitor_id, received_at\)$/.test(d)),
		).toBe(true);
		// The indexes of the reports (0011, #158), and since 0036 (#249) each
		// split in two: the people in the shape of 0011, and a twin of every
		// other kind with the kind after the site.
		const def = (name: string) =>
			rows.find((r) => r.indexname === name)?.indexdef ?? "";
		for (const [name, people, twin] of [
			[
				"events_site_time_cover",
				"(site_id, received_at) INCLUDE (visitor_id, session_id, type, path) WHERE (kind = 'person'::text)",
				"(site_id, kind, received_at) INCLUDE (visitor_id, session_id, type, path) WHERE (kind <> 'person'::text)",
			],
			[
				"events_site_path_visitor",
				"(site_id, path, visitor_id, received_at) WHERE (kind = 'person'::text)",
				"(site_id, kind, path, visitor_id, received_at) WHERE (kind <> 'person'::text)",
			],
			[
				"events_site_name_time",
				"(site_id, name, received_at) WHERE (kind = 'person'::text)",
				"(site_id, kind, name, received_at) WHERE (kind <> 'person'::text)",
			],
			[
				"events_site_time_no_session",
				"(site_id, received_at) INCLUDE (visitor_id) WHERE ((session_id IS NULL) AND (kind = 'person'::text))",
				"(site_id, kind, received_at) INCLUDE (visitor_id) WHERE ((session_id IS NULL) AND (kind <> 'person'::text))",
			],
		] as const) {
			expect(def(name)).toMatch(new RegExp(`USING btree ${exactly(people)}$`));
			expect(def(`${name}_other`)).toMatch(
				new RegExp(`USING btree ${exactly(twin)}$`),
			);
		}
		// The index of the server events (0014, #73), not changed by 0036. It
		// holds server events only, of every kind.
		expect(
			defs.some((d) =>
				/\(site_id, received_at\) WHERE \(origin = 'server'::text\)$/.test(d),
			),
		).toBe(true);
		// The server events of one user, for the journey (0021, #74).
		expect(
			defs.some((d) =>
				/\(site_id, user_id, received_at\) WHERE \(origin = 'server'::text\)$/.test(
					d,
				),
			),
		).toBe(true);
		// The index of the latest page request a site's server reported
		// (0028, #89). It holds those only.
		expect(
			defs.some((d) =>
				/\(site_id, received_at\) WHERE \(origin = 'request'::text\)$/.test(d),
			),
		).toBe(true);
		// Retained declared crawlers only (0065, #213).
		expect(def("events_site_declared_time")).toMatch(
			/USING btree \(site_id, received_at\) WHERE \(declared_bot IS NOT NULL\)$/,
		);
		expect(defs.some((d) => /\(site_id, received_at\)$/.test(d))).toBe(false);
	});

	it("gives a partition made later every index, with its included columns and its condition", async () => {
		// The indexes are made on the partitioned table. A month that is added
		// after the migration ran must get them too, or its reports would read
		// the whole partition.
		const pool = scratch().pool;
		const made = await new PgEventStore(pool).ensurePartitions(
			new Date("2019-03-10T00:00:00Z"),
			new Date("2019-03-11T00:00:00Z"),
		);
		expect(made).toEqual(["2019-03"]);
		const { rows } = await pool.query<{ indexdef: string }>(
			"select indexdef from pg_indexes where tablename = 'events_2019_03' order by indexname",
		);
		const defs = rows.map((r) => r.indexdef.replace(/^.* USING btree /, ""));
		expect(defs.sort()).toEqual(
			[
				"(received_at, id)",
				"(site_id, name, received_at) WHERE (kind = 'person'::text)",
				"(site_id, kind, name, received_at) WHERE (kind <> 'person'::text)",
				"(site_id, path, visitor_id, received_at) WHERE (kind = 'person'::text)",
				"(site_id, kind, path, visitor_id, received_at) WHERE (kind <> 'person'::text)",
				"(site_id, received_at) INCLUDE (visitor_id) WHERE ((session_id IS NULL) AND (kind = 'person'::text))",
				"(site_id, kind, received_at) INCLUDE (visitor_id) WHERE ((session_id IS NULL) AND (kind <> 'person'::text))",
				"(site_id, received_at) INCLUDE (visitor_id, session_id, type, path) WHERE (kind = 'person'::text)",
				"(site_id, kind, received_at) INCLUDE (visitor_id, session_id, type, path) WHERE (kind <> 'person'::text)",
				"(site_id, received_at) WHERE (origin = 'server'::text)",
				"(site_id, received_at) WHERE (origin = 'request'::text)",
				"(site_id, user_id, received_at) WHERE (origin = 'server'::text)",
				"(site_id, received_at) WHERE (declared_bot IS NOT NULL)",
				"(site_id, visitor_id, received_at)",
			].sort(),
		);
	});

	it("has the indexes of the sessions table, and the one for long sessions has its condition", async () => {
		const { rows } = await scratch().pool.query<{
			indexname: string;
			indexdef: string;
		}>(
			"select indexname, indexdef from pg_indexes where tablename = 'sessions' order by indexname",
		);
		expect(rows.map((r) => r.indexname)).toEqual([
			// The target of the identity link's foreign key (#79).
			"sessions_id_site_unique",
			"sessions_pkey",
			"sessions_site_exit_page",
			"sessions_site_exit_page_other",
			"sessions_site_landing_page",
			"sessions_site_landing_page_other",
			"sessions_site_long",
			"sessions_site_started_cover",
			"sessions_site_started_cover_other",
			"sessions_site_visitor_activity",
		]);
		const def = (name: string) =>
			rows.find((r) => r.indexname === name)?.indexdef ?? "";
		// Not every dimension fits one entry. See `index-row-size.test.ts`.
		// Since 0036 (#249) each is split by the kind of actor.
		const started =
			"INCLUDE \\(id, visitor_id, last_activity_at, channel, source, utm_source, utm_medium, utm_campaign, bounce, duration_seconds, pageviews\\)";
		expect(def("sessions_site_started_cover")).toMatch(
			new RegExp(
				`\\(site_id, started_at\\) ${started} WHERE \\(kind = 'person'::text\\)$`,
			),
		);
		expect(def("sessions_site_started_cover_other")).toMatch(
			new RegExp(
				`\\(site_id, kind, started_at\\) ${started} WHERE \\(kind <> 'person'::text\\)$`,
			),
		);
		for (const page of ["landing_page", "exit_page"]) {
			expect(def(`sessions_site_${page}`)).toMatch(
				new RegExp(
					`\\(site_id, started_at\\) INCLUDE \\(id, visitor_id, last_activity_at, ${page}\\) WHERE \\(kind = 'person'::text\\)$`,
				),
			);
			expect(def(`sessions_site_${page}_other`)).toMatch(
				new RegExp(
					`\\(site_id, kind, started_at\\) INCLUDE \\(id, visitor_id, last_activity_at, ${page}\\) WHERE \\(kind <> 'person'::text\\)$`,
				),
			);
		}
		// Not changed by 0036. Its few rows are read from the table anyway.
		expect(def("sessions_site_long")).toMatch(
			/\(site_id, last_activity_at\) WHERE \(\(last_activity_at - started_at\) >= '24:00:00'::interval\)$/,
		);
	});
});

/** A definition as a pattern that matches it exactly. */
function exactly(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
