import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertLegacySite } from "../testing/legacy-site.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { runMigrations } from "./migrate.js";

/**
 * The repair at the end of migration `0011` (#158). It widens a session row
 * that does not cover its events, once, because the count of visitors from
 * session rows rests on every event lying within its session's row.
 *
 * Sites are walls. An event of one site that names the id of another site's
 * session is not that session's event, and must not move its row. The rows
 * are written with SQL at `0010`, because the store of today widens a row by
 * itself and could not leave one short.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const before = mkdtempSync(join(tmpdir(), "mm-repair-0011-"));

const HOUR = 3_600_000;
const AT = new Date(Math.floor(Date.now() / HOUR) * HOUR - 48 * HOUR);
const at = (hours: number) => new Date(AT.getTime() + hours * HOUR);

const SHORT = "00000000-0000-4000-8000-00000000a001";
const COVERED = "00000000-0000-4000-8000-00000000a002";
const OTHER_SITE = "00000000-0000-4000-8000-00000000b001";

interface Row {
	id: string;
	started_at: Date;
	last_activity_at: Date;
	duration_seconds: number;
}

let rowsBefore: Map<string, Row>;

async function sessions(): Promise<Map<string, Row>> {
	const { rows } = await scratch().pool.query<Row>(
		"select id, started_at, last_activity_at, duration_seconds from sessions order by id",
	);
	return new Map(rows.map((row) => [row.id, row]));
}

beforeAll(async () => {
	const pool = scratch().pool;
	for (const file of readdirSync(directory)) {
		if (file.endsWith(".sql") && file < "0011") {
			cpSync(join(directory, file), join(before, file));
		}
	}
	const applied = await runMigrations({ pool, directory: before });
	expect(applied.at(-1)).toBe(10);
	const a = await insertLegacySite(pool, "repair-a");
	const b = await insertLegacySite(pool, "repair-b");
	const session = (id: string, siteId: string, from: Date, to: Date) =>
		pool.query(
			`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at, pageviews, events, duration_seconds, bounce)
			 values ($1::uuid, $2::uuid, decode(repeat('ab', 16), 'hex'), $3, $4, 1, 1,
			         floor(extract(epoch from ($4::timestamptz - $3::timestamptz)))::int, false)`,
			[id, siteId, from, to],
		);
	const event = (siteId: string, sessionId: string, when: Date) =>
		pool.query(
			`insert into events (received_at, type, site_id, visitor_id, session_id, hostname, path)
			 values ($1, 'pageview', $2::uuid, decode(repeat('ab', 16), 'hex'), $3::uuid, 'x.test', '/')`,
			[when, siteId, sessionId],
		);
	// Site A. A row one hour long whose own event is two hours after it, as a
	// clock that stepped back could leave it. The repair widens it.
	await session(SHORT, a.id, at(0), at(1));
	await event(a.id, SHORT, at(0));
	await event(a.id, SHORT, at(3));
	// Site A. A row that covers its events already.
	await session(COVERED, a.id, at(0), at(2));
	await event(a.id, COVERED, at(0));
	await event(a.id, COVERED, at(2));
	// Site B. Its own session, and an event that names site A's session by id,
	// a day before it and a day after it. They are site B's rows, never A's.
	await session(OTHER_SITE, b.id, at(-30), at(-30));
	await event(b.id, OTHER_SITE, at(-30));
	await event(b.id, COVERED, at(-24));
	await event(b.id, COVERED, at(26));
	rowsBefore = await sessions();
	await runMigrations({ pool, directory });
});
afterAll(() => {
	rmSync(before, { recursive: true, force: true });
});

describe("the repair of session rows in migration 0011", () => {
	it("widens a row to its own events, with the duration that goes with it", async () => {
		const row = (await sessions()).get(SHORT);
		expect(row?.started_at).toEqual(at(0));
		expect(row?.last_activity_at).toEqual(at(3));
		expect(row?.duration_seconds).toBe(3 * 3600);
	});

	it("never moves a row by an event of another site that names its id", async () => {
		const after = await sessions();
		expect(after.get(COVERED)).toEqual(rowsBefore.get(COVERED));
		expect(after.get(COVERED)?.started_at).toEqual(at(0));
		expect(after.get(COVERED)?.last_activity_at).toEqual(at(2));
	});

	it("leaves a row that covers its events as it was", async () => {
		const after = await sessions();
		expect(after.get(OTHER_SITE)).toEqual(rowsBefore.get(OTHER_SITE));
	});
});
