import type { DailySales } from "@folkstats/core";
import type pg from "pg";
import {
	addDays,
	daysBetween,
	localDate,
	type RangeRequest,
	resolveRange,
} from "../query/range.js";
import { isoMinorUnits } from "../stripe/money.js";

export interface DailySalesPools {
	read: pg.Pool;
	write: pg.Pool;
}
type Site = { time_zone: string; analytics_mode: string };
type Refusal = "not_found" | "forbidden" | "conflict" | "invalid";
type Result<T> = { value: T } | { error: Refusal };
// Lock the site's reporting zone and archive state for this operation. A
// writer also excludes competing first inserts and concurrent corrections.
async function transaction<T>(
	pool: pg.Pool,
	id: string,
	writing: boolean,
	fn: (tx: pg.PoolClient, zone: string) => Promise<Result<T>>,
): Promise<Result<T>> {
	const tx = await pool.connect();
	try {
		await tx.query("begin");
		const site = (
			await tx.query<Site>(
				"select time_zone, analytics_mode from sites where id=$1 and archived_at is null for " +
					(writing ? "update" : "share"),
				[id],
			)
		).rows[0];
		const result: Result<T> = !site
			? { error: "not_found" }
			: site.analytics_mode !== "privacy"
				? { error: "forbidden" }
				: await fn(tx, site.time_zone);
		await tx.query("commit");
		return result;
	} catch (error) {
		await tx.query("rollback");
		throw error;
	} finally {
		tx.release();
	}
}
type Entry = Omit<DailySales, "time_zone" | "currency"> & { net_minor: number };
const columns =
	"day::text, time_zone,currency,revision,sales,refunds,gross_minor::float8,refunded_minor::float8";
export function replaceDailySales(
	pool: pg.Pool,
	id: string,
	row: DailySales,
	now: Date,
) {
	return transaction<{ outcome: "stored" | "replaced" | "duplicate" }>(
		pool,
		id,
		true,
		async (tx, zone) => {
			if (
				row.time_zone !== zone ||
				row.day >= localDate(now, zone) ||
				isoMinorUnits(row.currency) === null
			)
				return { error: "invalid" };
			// A civil date can be skipped entirely. Compare both midnights in
			// Postgres, the same calendar used to bucket traffic.
			const span = await tx.query<{ exists: boolean }>(
				"select ($1::date::timestamp at time zone $2) < (($1::date+1)::timestamp at time zone $2) as exists",
				[row.day, zone],
			);
			if (!span.rows[0]?.exists) return { error: "invalid" };
			const key = [id, row.day, row.currency];
			const previous = (
				await tx.query<DailySales>(
					"select " +
						columns +
						" from daily_sales where site_id=$1 and day=$2 and currency=$3",
					key,
				)
			).rows[0];
			if (
				previous &&
				(Object.keys(previous) as (keyof DailySales)[]).every(
					(k) => previous[k] === row[k],
				)
			)
				return { value: { outcome: "duplicate" } };
			if (row.revision !== (previous?.revision ?? 0) + 1)
				return { error: "conflict" };
			await tx.query(
				`insert into daily_sales(site_id,day,currency,time_zone,revision,sales,refunds,gross_minor,refunded_minor)
values($1,$2,$3,$4,$5,$6,$7,$8,$9)
on conflict(site_id,day,currency) do update set
time_zone=excluded.time_zone, revision=excluded.revision, sales=excluded.sales, refunds=excluded.refunds,
gross_minor=excluded.gross_minor, refunded_minor=excluded.refunded_minor`,
				[
					...key,
					zone,
					row.revision,
					row.sales,
					row.refunds,
					row.gross_minor,
					row.refunded_minor,
				],
			);
			return { value: { outcome: previous ? "replaced" : "stored" } };
		},
	);
}
function summarize(
	currency: string,
	rows: Entry[],
	other_zone_days: { day: string; revision: number }[],
) {
	const sum = (
		field: "sales" | "refunds" | "gross_minor" | "refunded_minor" | "net_minor",
	) => (rows.length ? rows.reduce((n, row) => n + row[field], 0) : null);
	const digits = isoMinorUnits(currency);
	if (digits === null) throw new Error("Missing minor unit.");
	return {
		currency,
		minor_unit_digits: digits,
		reported_days: rows.length,
		other_zone_days,
		sales: sum("sales"),
		refunds: sum("refunds"),
		gross_minor: sum("gross_minor"),
		refunded_minor: sum("refunded_minor"),
		net_minor: sum("net_minor"),
		rows,
	};
}
function group(data: DailySales[], zone: string) {
	const groups = new Map<
		string,
		{ rows: Entry[]; other: { day: string; revision: number }[] }
	>();
	for (const { currency, time_zone, ...row } of data) {
		const series = groups.get(currency) ?? { rows: [], other: [] };
		groups.set(currency, series);
		if (time_zone !== zone)
			series.other.push({ day: row.day, revision: row.revision });
		else
			series.rows.push({
				...row,
				net_minor: row.gross_minor - row.refunded_minor,
			});
	}
	return Array.from(groups, ([currency, s]) =>
		summarize(currency, s.rows, s.other),
	);
}
type Report = {
	source: "site";
	time_zone: string;
	from: string;
	to: string;
	days: number;
	open_days: number;
	currencies: ReturnType<typeof group>;
};
export function readDailySales(
	pool: pg.Pool,
	id: string,
	range: RangeRequest,
	now: Date,
) {
	return transaction<Report>(pool, id, false, async (tx, zone) => {
		const period = resolveRange(range, zone, now);
		if (!period.ok) return { error: "invalid" };
		const { startDate, endDate } = period.range;
		const today = localDate(now, zone);
		const data = await tx.query<DailySales>(
			"select " +
				columns +
				" from daily_sales where site_id=$1 and day>=$2 and day<$3 order by currency,day",
			[id, startDate, endDate],
		);
		return {
			value: {
				source: "site",
				time_zone: zone,
				from: startDate,
				to: addDays(endDate, -1),
				days: period.days,
				open_days: Math.min(
					period.days,
					Math.max(0, daysBetween(today, endDate)),
				),
				currencies: group(data.rows, zone),
			},
		};
	});
}
