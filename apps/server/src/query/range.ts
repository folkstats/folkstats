import {
	LIMITS,
	type LocalDateRange,
	type RangePreset,
} from "./definitions.js";

/**
 * Local dates, as `YYYY-MM-DD` text. A date is a day on a calendar and has no
 * zone, so adding days to it is plain arithmetic and a 23 or 25 hour day does
 * not matter. The database turns a local date into an instant with the
 * site's zone (see `resolveRange` in `store/pg-query.ts`).
 */

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;
/** Dates outside these years are refused, so no range can leave Postgres's own. */
const FIRST_YEAR = 2000;
const LAST_YEAR = 2100;

/**
 * A calendar date as a day count, or null. Any four digit year is read, so a
 * date worked out from one the API accepted (the day after 2100-12-31, the
 * period before 2000-01-01) can be read too. What the API accepts from a
 * client is `isCalendarDate`, which holds the years to `FIRST_YEAR` to
 * `LAST_YEAR`.
 */
function parse(date: string): number | null {
	const match = DATE.exec(date);
	if (match === null) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const time = Date.UTC(year, month - 1, day);
	const back = new Date(time);
	// A date such as 2026-02-30 rolls over into March, so it does not come back.
	if (
		back.getUTCFullYear() !== year ||
		back.getUTCMonth() !== month - 1 ||
		back.getUTCDate() !== day
	) {
		return null;
	}
	return time;
}

export function isCalendarDate(date: string): boolean {
	const year = Number(date.slice(0, 4));
	return parse(date) !== null && year >= FIRST_YEAR && year <= LAST_YEAR;
}

function format(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
	const time = parse(date);
	if (time === null) throw new Error("Not a calendar date.");
	return format(time + days * DAY_MS);
}

/** Whole days from `a` to `b`. */
export function daysBetween(a: string, b: string): number {
	const from = parse(a);
	const to = parse(b);
	if (from === null || to === null) throw new Error("Not a calendar date.");
	return Math.round((to - from) / DAY_MS);
}

/** The calendar date of an instant in a zone. */
export function localDate(now: Date, timeZone: string): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(now);
	const part = (type: string) =>
		parts.find((entry) => entry.type === type)?.value ?? "";
	return `${part("year")}-${part("month")}-${part("day")}`;
}

export type RangeRequest =
	| { preset: RangePreset }
	| { from: string; to: string };

export type ResolvedRange =
	| { ok: true; range: LocalDateRange; days: number }
	| { ok: false };

/**
 * The days a request names, in the site's zone. A preset counts back from
 * today in that zone. `7d` is today and the six days before it. A custom
 * range holds both of its dates. The longest range and the order of the two
 * dates are checked here.
 */
export function resolveRange(
	request: RangeRequest,
	timeZone: string,
	now: Date,
): ResolvedRange {
	let startDate: string;
	let endDate: string;
	if ("preset" in request) {
		const today = localDate(now, timeZone);
		switch (request.preset) {
			case "today":
				startDate = today;
				endDate = addDays(today, 1);
				break;
			case "yesterday":
				startDate = addDays(today, -1);
				endDate = today;
				break;
			case "7d":
				startDate = addDays(today, -6);
				endDate = addDays(today, 1);
				break;
			case "30d":
				startDate = addDays(today, -29);
				endDate = addDays(today, 1);
				break;
			case "90d":
				startDate = addDays(today, -89);
				endDate = addDays(today, 1);
				break;
			default:
				return { ok: false };
		}
	} else {
		startDate = request.from;
		endDate = addDays(request.to, 1);
	}
	const days = daysBetween(startDate, endDate);
	if (days < 1 || days > LIMITS.maxRangeDays) return { ok: false };
	return { ok: true, range: { startDate, endDate }, days };
}

/** The range of the same number of days that ends where this one starts. */
export function previousRange(range: LocalDateRange): LocalDateRange {
	const days = daysBetween(range.startDate, range.endDate);
	return {
		startDate: addDays(range.startDate, -days),
		endDate: range.startDate,
	};
}
