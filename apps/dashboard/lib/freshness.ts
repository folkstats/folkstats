import type { FreshnessBlock } from "@/lib/api/server";

/** A diagnostic event alone cannot establish that tracking is set up. */
export function awaitingFirstEvent(block: FreshnessBlock): boolean {
	return block.state === "never" || block.last_event_at === null;
}

function plural(count: number, unit: string): string {
	return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * How long before `asOf` the time was, in words. Both times come from the
 * API, so the server's own clock and the page's clock never disagree and the
 * words are the same on every render. A time ahead of the clock is just now.
 */
export function ageWords(timestamp: string, asOf: string): string | null {
	const last = Date.parse(timestamp);
	const now = Date.parse(asOf);
	if (Number.isNaN(last) || Number.isNaN(now)) return null;
	const minutes = Math.floor(Math.max(0, now - last) / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${plural(minutes, "minute")} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${plural(hours, "hour")} ago`;
	return `${plural(Math.floor(hours / 24), "day")} ago`;
}
