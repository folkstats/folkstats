import { resolve } from "node:path";
import { Kysely, PostgresDialect, sql } from "kysely";
import { beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { OLD_NEW_CUSTOMER } from "../testing/revenue-old.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { NEW_CUSTOMER } from "./pg-revenue-query.js";
import { PgSiteStore } from "./pg-site-store.js";

/**
 * The new-customer test of the revenue reports (review of #65) gives the
 * same answer as the statement it replaced, kept in `testing/revenue-old.ts`,
 * on every row of a random set built to hold the hard cases. Two sites, two
 * providers, live and test money, customer ids and account ids that overlap
 * in every way, purchases of zero, refunds and disputes, and many rows at
 * one instant, so the ties are broken by the row id. The rows are random but
 * fixed by a seed, so a failure repeats.
 *
 * The answer per row decides every count of new customers, whatever the
 * range, the mode, the touch, the filters or the dimension, so holding the
 * rows equal holds every report equal.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const ROWS = 4_000;
const TYPES = [
	"payment",
	"payment",
	"payment",
	"renewal",
	"renewal",
	"refund",
	"dispute",
	"dispute_reversed",
] as const;

/** A small fixed generator (mulberry32), so the rows are the same on each run. */
function random(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

let db: Kysely<unknown>;

beforeAll(async () => {
	const pool = scratch().pool;
	await runMigrations({ pool, directory });
	const sites = new PgSiteStore(pool);
	const ids: string[] = [];
	for (const slug of ["a", "b"]) {
		const site = await sites.create({
			slug,
			name: slug,
			hostnames: [`${slug}.test`],
			timeZone: "UTC",
			baseCurrency: "EUR",
			settings: {},
		});
		ids.push(site.id);
	}
	const providers = ["billing", "stripe"];
	const customers = ["c0", "c1", "c2", "c3", "c4", "c5"];
	for (const site of ids) {
		for (const provider of providers) {
			for (const livemode of [true, false]) {
				for (const ref of customers) {
					await pool.query(
						`insert into customers (site_id, provider, livemode, customer_ref, first_seen_at)
						 values ($1, $2, $3, $4, '2026-01-01T00:00:00Z')`,
						[site, provider, livemode, ref],
					);
				}
			}
		}
	}
	const next = random(65);
	const pick = <T>(list: readonly T[]): T =>
		list[Math.floor(next() * list.length)] as T;
	const rows: unknown[][] = [];
	for (let i = 0; i < ROWS; i += 1) {
		const type = pick(TYPES);
		// Forty instants over two months, so many rows share one.
		const at = new Date(
			Date.UTC(2026, 0, 1) + Math.floor(next() * 40) * 36 * 3600_000,
		).toISOString();
		rows.push([
			pick(ids),
			pick(providers),
			`o${i}`,
			type,
			["refund", "dispute", "dispute_reversed"].includes(type)
				? `o${Math.floor(next() * ROWS)}`
				: null,
			at,
			next() < 0.15 ? 0 : 1 + Math.floor(next() * 5000),
			next() < 0.5,
			next() < 0.25 ? null : pick(customers),
			next() < 0.35 ? null : pick(["u0", "u1", "u2", "u3", "u4", "u5"]),
		]);
	}
	for (const row of rows) {
		await pool.query(
			`insert into revenue_events (site_id, provider, provider_object_id, type,
				payment_object_id, occurred_at, received_at, amount_minor, currency,
				livemode, customer_ref, user_id)
			 values ($1, $2, $3, $4, $5, $6, $6, $7, 'EUR', $8, $9, $10)`,
			row,
		);
	}
	db = new Kysely({ dialect: new PostgresDialect({ pool }) });
});

describe("the new-customer test of the revenue reports", () => {
	it("answers as the statement it replaced did, on every row", async () => {
		const result = await sql<{ id: string; old: boolean; now: boolean }>`
			select r.id, ${OLD_NEW_CUSTOMER} as old, ${NEW_CUSTOMER} as now
			from revenue_events r`.execute(db);
		expect(result.rows.length).toBe(ROWS);
		const differ = result.rows.filter((row) => row.old !== row.now);
		expect(differ).toEqual([]);
		// The set is not trivial. Many rows are new customers and many are not.
		const fresh = result.rows.filter((row) => row.now).length;
		expect(fresh).toBeGreaterThan(50);
		expect(fresh).toBeLessThan(ROWS - 1000);
	});

	it("holds the ties it was built to hold", async () => {
		// Two purchases of one customer at one instant, so the id decides.
		const ties = await sql<{ n: number }>`
			select count(*)::int as n from (
				select site_id, provider, livemode, customer_ref, occurred_at
				from revenue_events
				where customer_ref is not null and type in ('payment', 'renewal')
					and amount_minor > 0
				group by 1, 2, 3, 4, 5 having count(*) > 1
			) t`.execute(db);
		expect(ties.rows[0]?.n).toBeGreaterThan(20);
	});
});
