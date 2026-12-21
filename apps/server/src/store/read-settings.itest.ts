import { resolve } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgEventStore } from "./pg-event-store.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The settings a report runs under (#158). The store sets them for its read
 * transaction only, so they never reach another statement on the connection.
 *
 * Eager aggregation is off there. With it on, Postgres 19 may count part of
 * a sum below the join of events to sessions, guess far too few rows when the
 * partitioned table itself has no statistics (the state autovacuum leaves,
 * since it analyzes the partitions and never their parent), and then look
 * every session up by itself. See `readOnly` in `pg-event-store.ts`.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

/** What the connection said while the report's statement was sent. */
const seen: { eager: string; readOnly: string; timeout: string }[] = [];
let pool: pg.Pool;
let store: PgEventStore;
let siteId: string;
let beforeWarning: (() => Promise<void>) | undefined;

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const site = await new PgSiteStore(scratch().pool).create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {} as Record<string, never>,
		slug: "settings",
		name: "Settings",
		hostnames: ["settings.test"],
	});
	siteId = site.id;
	// One connection, so the test can ask that same connection afterwards.
	pool = new pg.Pool({ connectionString: scratch().url, max: 1 });
	const spy = {
		connect: async () => {
			const client = await pool.connect();
			const original = client.query.bind(client) as (
				...args: unknown[]
			) => Promise<unknown>;
			// biome-ignore lint/suspicious/noExplicitAny: wraps the driver's overloads
			(client as any).query = async (...args: unknown[]) => {
				const text =
					typeof args[0] === "string"
						? args[0]
						: ((args[0] as { text?: string } | null)?.text ?? "");
				if (text.includes("-- payment warnings") && beforeWarning) {
					const insert = beforeWarning;
					beforeWarning = undefined;
					await insert();
				}
				// A report reads `events e`, or since #249 the rows of the kinds it
				// asks for, `from events where kind`.
				if (/from events e|from events where kind/.test(text)) {
					const settings = (await original(
						`select current_setting('enable_eager_aggregate') as eager,
						        current_setting('transaction_read_only') as "readOnly",
						        current_setting('statement_timeout') as timeout`,
					)) as { rows: (typeof seen)[number][] };
					seen.push(settings.rows[0] as (typeof seen)[number]);
				}
				return original(...args);
			};
			return client;
		},
		end: async () => {},
	};
	// biome-ignore lint/suspicious/noExplicitAny: the dialect needs only connect and end
	store = new PgEventStore(spy as any, { queryTimeoutMs: 4_000 });
});
afterAll(async () => {
	await pool.end();
});

describe("the read transaction of a report", () => {
	it("switches eager aggregation off for the report, with the time limit and read only", async () => {
		const now = new Date();
		await store.liveVisitors({
			siteId,
			since: new Date(now.getTime() - 300_000),
			until: now,
		});
		// The report's statement, and the statements that read the latest
		// event of each kind of source (#73), run in the same transaction.
		expect(seen.length).toBeGreaterThan(0);
		for (const settings of seen) {
			expect(settings).toEqual({ eager: "off", readOnly: "on", timeout: "4s" });
		}
	});

	it("reads the same movements for totals and warnings while another write commits", async () => {
		const query = {
			siteId,
			timeZone: "UTC",
			range: { startDate: "2026-10-01", endDate: "2026-10-05" },
			livemode: true,
			touch: "first" as const,
			filters: [],
			baseCurrency: "USD",
		};
		// Commit an unmatched refund after the money statement, before the checks.
		beforeWarning = async () => {
			await scratch().pool.query(
				`insert into revenue_events (site_id, provider, provider_object_id, type,
					payment_object_id, occurred_at, received_at, amount_minor, currency, livemode)
				values ($1, 'billing', 'concurrent', 'refund', 'missing',
					'2026-10-02', '2026-10-02', 500, 'USD', true)`,
				[siteId],
			);
		};
		const during = await store.revenueTotals(query);
		expect(beforeWarning).toBeUndefined();
		expect(during.figures.money[0]?.net).toBe(0);
		expect(during.paymentWarnings).toEqual([]);
		const after = await store.revenueTotals(query);
		expect(after.figures.money[0]?.net).toBe(-500);
		expect(after.paymentWarnings).toEqual([
			{ issue: "payment_missing", rows: 1 },
		]);
	});
	it("leaves the connection as it was once the transaction ends", async () => {
		const client = await pool.connect();
		try {
			const { rows } = await client.query<{ eager: string; timeout: string }>(
				`select current_setting('enable_eager_aggregate') as eager,
				        current_setting('statement_timeout') as timeout`,
			);
			expect(rows[0]).toEqual({ eager: "on", timeout: "0" });
		} finally {
			client.release();
		}
	});
});
