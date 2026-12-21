/**
 * The stored counts of the traffic rules (#114). One row for each site, UTC
 * day and rule name, with a count. The rule's name is the operator's own,
 * checked by the schema in `packages/core/src/site.ts`. No user agent,
 * address, marker, path, hash or visitor id is stored. See "Storage" in
 * docs/architecture.md.
 */

export interface TrafficCountRow {
	siteId: string;
	/** The UTC day, `YYYY-MM-DD`. */
	day: string;
	rule: string;
	count: number;
}

export interface TrafficCountQuery {
	siteId: string;
	/** The first and the last UTC day, both included, `YYYY-MM-DD`. */
	from: string;
	to: string;
}

export interface TrafficCounts {
	/** By rule over the range, most first. */
	rules: { rule: string; count: number }[];
	/** By day and rule, oldest day first. */
	days: { day: string; rule: string; count: number }[];
}

export interface TrafficCountStore {
	/**
	 * Adds each row's count to the stored count of its site, day and rule, in
	 * one statement. A row of a site that no longer exists is skipped.
	 */
	addTrafficCounts(rows: TrafficCountRow[]): Promise<void>;
	listTrafficCounts(query: TrafficCountQuery): Promise<TrafficCounts>;
}
