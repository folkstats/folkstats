import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	MAX_EVENT_NAME_LENGTH,
	MAX_PARAM_VALUE_LENGTH,
	MAX_PATH_LENGTH,
} from "@folkstats/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_HOST_LENGTH, MAX_SOURCE_LENGTH } from "../sources/classify.js";
import {
	DataRefusedError,
	isBounce,
	MAX_PAGE_LENGTH,
	type NewEvent,
	type SessionRecord,
	sessionDurationSeconds,
} from "../store/event-store.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { insertLegacySite } from "../testing/legacy-site.js";

import { useScratchDatabase } from "../testing/scratch.js";
import { runMigrations } from "./migrate.js";

/**
 * The widest rows the tables accept, in a real Postgres (#158). The
 * arithmetic is in `index-row-size.test.ts`. Here the rows are written and
 * the indexes have to take them.
 *
 * The database starts at migration `0010` and is given the widest session
 * and the widest event by hand, so the first test is that `0011`, which
 * makes the indexes of the reports, applies over rows that are already
 * there. A row too wide for an index would stop that migration, and with it
 * the server's boot. The largest page view that comes through ingest is in
 * `widest-page-view.itest.ts`.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
const before = mkdtempSync(join(tmpdir(), "mm-before-0011-"));

/**
 * `length` characters that take four bytes each in UTF-8 and do not repeat
 * in a way a compressor could use. Made by a fixed rule, so every run stores
 * the same text.
 */
function wide(length: number, seed: number): string {
	let state = seed >>> 0;
	let out = "";
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		// U+20000 to U+2FFFF, the supplementary ideographic plane.
		out += String.fromCodePoint(0x20000 + (state >>> 16));
	}
	return out;
}

/** A session with every text column at its cap, in characters of four bytes. */
function widestSession(siteId: string, id: string, at: Date): SessionRecord {
	return {
		id,
		siteId,
		visitorId: Buffer.alloc(16, 0xab),
		startedAt: at,
		lastActivityAt: at,
		entryPage: `/${wide(MAX_PAGE_LENGTH - 1, 1)}`,
		exitPage: `/${wide(MAX_PAGE_LENGTH - 1, 2)}`,
		pageviews: 1,
		events: 1,
		source: {
			channel: "ai_assistant",
			source: wide(MAX_SOURCE_LENGTH, 3),
			referrerHost: wide(MAX_HOST_LENGTH, 4),
			utmSource: wide(MAX_PARAM_VALUE_LENGTH, 5),
			utmMedium: wide(MAX_PARAM_VALUE_LENGTH, 6),
			utmCampaign: wide(MAX_PARAM_VALUE_LENGTH, 7),
			utmTerm: wide(MAX_PARAM_VALUE_LENGTH, 8),
			utmContent: wide(MAX_PARAM_VALUE_LENGTH, 9),
			landingPage: `/${wide(MAX_PAGE_LENGTH - 1, 10)}`,
			rulesVersion: 1,
		},
	};
}

function widestEvent(session: SessionRecord): NewEvent {
	return {
		siteId: session.siteId,
		type: "event",
		name: wide(MAX_EVENT_NAME_LENGTH, 11),
		receivedAt: session.startedAt,
		properties: {},
		hostname: "wide.test",
		path: `/${wide(MAX_PATH_LENGTH - 1, 12)}`,
		params: {},
		hasClickId: false,
		visitorId: session.visitorId,
		sessionId: session.id,
		session,
	};
}

let site: { id: string };
let store: PgEventStore;

const AT = new Date();
const FIRST = "00000000-0000-4000-8000-0000000000f1";

beforeAll(async () => {
	const pool = scratch().pool;
	for (const file of readdirSync(directory)) {
		if (file.endsWith(".sql") && file < "0011") {
			cpSync(join(directory, file), join(before, file));
		}
	}
	const applied = await runMigrations({ pool, directory: before });
	expect(applied.at(-1)).toBe(10);
	site = await insertLegacySite(pool, "wide");
	store = new PgEventStore(pool);
	// Written with SQL, because the store of this version writes the register
	// of names and keys of 0019 (#180) with its events, and 0010 has no such
	// table. The values are the store's own.
	await writeAt0010(widestEvent(widestSession(site.id, FIRST, AT)));
});

/** Writes an event and its session as the store writes them, at migration 0010. */
async function writeAt0010(event: NewEvent): Promise<void> {
	const session = event.session as SessionRecord;
	const source = session.source;
	await scratch().pool.query(
		`insert into sessions (id, site_id, visitor_id, started_at, last_activity_at,
			entry_page, exit_page, pageviews, events, duration_seconds, bounce, channel,
			source, referrer_host, utm_source, utm_medium, utm_campaign, utm_term,
			utm_content, landing_page, rules_version)
		 values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
			$16, $17, $18, $19, $20, $21)`,
		[
			session.id,
			session.siteId,
			session.visitorId,
			session.startedAt,
			session.lastActivityAt,
			session.entryPage,
			session.exitPage,
			session.pageviews,
			session.events,
			sessionDurationSeconds(session),
			isBounce(session),
			source?.channel ?? null,
			source?.source ?? null,
			source?.referrerHost ?? null,
			source?.utmSource ?? null,
			source?.utmMedium ?? null,
			source?.utmCampaign ?? null,
			source?.utmTerm ?? null,
			source?.utmContent ?? null,
			source?.landingPage ?? null,
			source?.rulesVersion ?? null,
		],
	);
	await scratch().pool.query(
		`insert into events (received_at, type, site_id, name, properties, hostname,
			path, params, has_click_id, visitor_id, session_id)
		 values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10, $11)`,
		[
			event.receivedAt,
			event.type,
			event.siteId,
			event.name,
			JSON.stringify(event.properties),
			event.hostname ?? null,
			event.path ?? null,
			JSON.stringify(event.params ?? {}),
			event.hasClickId ?? false,
			event.visitorId ?? null,
			event.sessionId ?? null,
		],
	);
}
afterAll(() => {
	rmSync(before, { recursive: true, force: true });
});

const stored = async () =>
	(
		await scratch().pool.query<{ events: number; sessions: number }>(
			"select (select count(*)::int from events) as events, (select count(*)::int from sessions) as sessions",
		)
	).rows[0];

describe("the widest rows and the indexes of the reports", () => {
	it("holds a session and an event with every text column at its cap before the migration", async () => {
		expect(await stored()).toEqual({ events: 1, sessions: 1 });
		const bytes = await scratch().pool.query(
			`select octet_length(landing_page) as landing, octet_length(exit_page) as exit,
			        octet_length(source) as source, octet_length(referrer_host) as host,
			        octet_length(utm_campaign) as campaign, length(landing_page) as characters
			 from sessions`,
		);
		// 512 characters, the first one a slash and the others four bytes each.
		expect(bytes.rows[0]).toEqual({
			landing: 1 + 511 * 4,
			exit: 1 + 511 * 4,
			source: 253 * 4,
			host: 253 * 4,
			campaign: 400,
			characters: 512,
		});
	});

	it("applies migration 0011 over those rows", async () => {
		const applied = await runMigrations({ pool: scratch().pool, directory });
		// 0011 is the first one applied here. The files after it (0012 on, #47)
		// come with it and touch no table these rows are in.
		expect(applied[0]).toBe(11);
		expect(await stored()).toEqual({ events: 1, sessions: 1 });
		const indexes = await scratch().pool.query<{ indexname: string }>(
			"select indexname from pg_indexes where tablename = 'sessions' order by 1",
		);
		expect(indexes.rows.map((row) => row.indexname)).toContain(
			"sessions_site_started_cover",
		);
	});

	it("stores another such session and event with the indexes in place", async () => {
		const id = "00000000-0000-4000-8000-0000000000f2";
		await store.insertBatch([widestEvent(widestSession(site.id, id, AT))]);
		expect(await stored()).toEqual({ events: 2, sessions: 2 });
	});

	it("refuses one character more in each column, so the caps of the arithmetic are the tables' own", async () => {
		// The widths in `index-row-size.test.ts` come from constants of the code.
		// A table that let a longer value in would make that arithmetic too
		// small, so every cap is tried at one character more.
		const base = (n: number) =>
			widestSession(
				site.id,
				`00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`,
				AT,
			);
		const tooLong: [string, (s: SessionRecord, e: NewEvent) => void][] = [
			[
				"sessions.landing_page",
				(s) => {
					if (s.source) s.source.landingPage = `/${wide(MAX_PAGE_LENGTH, 1)}`;
				},
			],
			[
				"sessions.exit_page",
				(s) => {
					s.exitPage = `/${wide(MAX_PAGE_LENGTH, 1)}`;
				},
			],
			[
				"sessions.source",
				(s) => {
					if (s.source) s.source.source = wide(MAX_SOURCE_LENGTH + 1, 1);
				},
			],
			[
				"sessions.referrer_host",
				(s) => {
					if (s.source) s.source.referrerHost = wide(MAX_HOST_LENGTH + 1, 1);
				},
			],
			...(
				[
					"utmSource",
					"utmMedium",
					"utmCampaign",
					"utmTerm",
					"utmContent",
				] as const
			).map((field): [string, (s: SessionRecord, e: NewEvent) => void] => [
				`sessions.${field}`,
				(s) => {
					if (s.source) s.source[field] = wide(MAX_PARAM_VALUE_LENGTH + 1, 1);
				},
			]),
			[
				"events.path",
				(_s, e) => {
					e.path = `/${wide(MAX_PATH_LENGTH, 1)}`;
				},
			],
			[
				"events.name",
				(_s, e) => {
					e.name = wide(MAX_EVENT_NAME_LENGTH + 1, 1);
				},
			],
		];
		for (const [i, [column, lengthen]] of tooLong.entries()) {
			const session = base(i);
			const event = widestEvent(session);
			lengthen(session, event);
			const refused = await store.insertBatch([event]).then(
				() => null,
				(error: unknown) => error,
			);
			expect(refused, column).toBeInstanceOf(DataRefusedError);
			// A check of the table, never the width of an index entry.
			expect((refused as DataRefusedError).code, column).toBe("23514");
		}
		expect(await stored()).toEqual({ events: 2, sessions: 2 });
	});
});
