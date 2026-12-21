/**
 * The names and bounds of the monthly partitions of `events`. Pure, so a
 * test can drive it without a database. Months are calendar months in UTC,
 * the same as migration 0004.
 */

/** The first instant, in UTC, of the month `offset` months from the one that holds `at`. */
function monthStart(at: Date, offset: number): Date {
	return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + offset, 1));
}

/**
 * The month that holds `now` and the `monthsAhead` months after it, as the
 * first instant of each. A negative or fractional count reads as zero.
 */
export function monthsFrom(now: Date, monthsAhead: number): Date[] {
	const extra = Math.max(0, Math.floor(monthsAhead));
	return Array.from({ length: extra + 1 }, (_, i) => monthStart(now, i));
}

const two = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM`. */
export function monthLabel(month: Date): string {
	return `${month.getUTCFullYear()}-${two(month.getUTCMonth() + 1)}`;
}

/** The partition's table name, `events_YYYY_MM`. */
export function partitionName(month: Date): string {
	return `events_${month.getUTCFullYear()}_${two(month.getUTCMonth() + 1)}`;
}

/**
 * The months, as the first instant of each, that hold any part of the span
 * from `from` to `to`, `to` excluded. Empty when `to` is not after `from`.
 */
export function monthsBetween(from: Date, to: Date): Date[] {
	if (!(to.getTime() > from.getTime())) return [];
	const last = monthStart(new Date(to.getTime() - 1), 0).getTime();
	const months: Date[] = [];
	for (let i = 0; ; i++) {
		const month = monthStart(from, i);
		if (month.getTime() > last) return months;
		months.push(month);
	}
}

/**
 * The first instant of the month and of the month after it. They are the
 * bounds migration 0004 gives a partition.
 */
export function monthBounds(month: Date): { from: Date; to: Date } {
	return { from: monthStart(month, 0), to: monthStart(month, 1) };
}
