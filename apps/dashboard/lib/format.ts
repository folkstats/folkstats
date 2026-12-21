/**
 * An ISO time as `2026-12-05 10:30 UTC`, or null when it is not a time. A
 * fixed format in UTC, so the server and the browser print the same text.
 */
export function formatUtc(iso: string): string | null {
	const time = new Date(iso);
	if (Number.isNaN(time.getTime())) return null;
	return `${time.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * An ISO time as `2026-11-23 18:45` in a time zone, the site's own, which the
 * API names with each answer. The text depends on the time and the zone and
 * on no clock, so every render prints the same. A zone this runtime does not
 * know gives the time in UTC with its name, and a value that is not a time
 * gives null.
 */
export function formatInZone(iso: string, timeZone: string): string | null {
	const time = new Date(iso);
	if (Number.isNaN(time.getTime())) return null;
	let parts: Intl.DateTimeFormatPart[];
	try {
		parts = new Intl.DateTimeFormat("en-CA", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}).formatToParts(time);
	} catch {
		return formatUtc(iso);
	}
	const part = (type: string) => parts.find((p) => p.type === type)?.value;
	return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
}

/** A whole number as text, the same in the table and in a chart. */
export function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

/** Text cut to a length, for an axis. The whole text stays in the data. */
export function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** A share from 0 to 1 as a whole percent, `45%`. */
export function formatPercent(rate: number): string {
	return `${Math.round(rate * 100)}%`;
}

/** A length of time in seconds as `45s`, `2m 14s` or `1h 5m`. */
export function formatDuration(seconds: number): string {
	const whole = Math.max(0, Math.round(seconds));
	if (whole < 60) return `${whole}s`;
	const minutes = Math.floor(whole / 60);
	if (minutes < 60) return `${minutes}m ${whole % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export type Change = {
	direction: "up" | "down" | "same" | "none";
	/** Words, never only an arrow or a colour. */
	text: string;
};

export const CHANGE_SUFFIX = " on the period before";

/**
 * How a number moved against the period before, in words. A count or a mean
 * moves by a share of what it was. A rate moves by points, because a share of
 * a share reads wrongly. Only two equal numbers are "No change", so a move
 * that rounds to nothing says "less than 1". A period before with nothing to
 * compare says that, and is never a percent of zero.
 */
export function describeChange(
	kind: "count" | "rate",
	now: number | null,
	before: number | null,
): Change {
	if (now === null)
		return { direction: "none", text: "No sessions in this range" };
	if (before === null)
		return { direction: "none", text: "No sessions in the period before" };
	if (now === before)
		return { direction: "same", text: `No change${CHANGE_SUFFIX}` };
	const direction = now > before ? "up" : "down";
	const word = direction === "up" ? "Up" : "Down";
	if (kind === "rate") {
		const points = Math.round(Math.abs(now - before) * 100);
		const size =
			points === 0
				? "less than 1 point"
				: `${points} ${points === 1 ? "point" : "points"}`;
		return { direction, text: `${word} ${size}${CHANGE_SUFFIX}` };
	}
	if (before === 0)
		return { direction, text: `${word} from none${CHANGE_SUFFIX}` };
	const share = Math.round((Math.abs(now - before) / before) * 100);
	return {
		direction,
		text: `${word} ${share === 0 ? "less than 1%" : `${share}%`}${CHANGE_SUFFIX}`,
	};
}
