import type { DropReason } from "@folkstats/core";

/**
 * The stored drop counts (#66). One row for each site, day and reason, with a
 * count. A drop that names no site, such as an unknown site key, is a row with
 * no site, which belongs to the install. Nothing from a request is stored,
 * only the reason. See "Storage" in docs/architecture.md.
 */

export interface DropRow {
	/** Null for a drop that named no site. */
	siteId: string | null;
	/** The UTC day of the drop, `YYYY-MM-DD`. */
	day: string;
	reason: DropReason;
	count: number;
}

export interface DropCount {
	day: string;
	reason: DropReason;
	count: number;
}

export interface DropQuery {
	/** One site, or null for the drops that named no site. */
	siteId: string | null;
	/** The first and the last UTC day, both included, `YYYY-MM-DD`. */
	from: string;
	to: string;
}

export interface DropStore {
	/**
	 * Adds each row's count to the stored count of its site, day and reason,
	 * in one statement. A row of a site that no longer exists is skipped.
	 */
	addDrops(rows: DropRow[]): Promise<void>;
	/** The counts of the range, by day and then by reason. */
	listDrops(query: DropQuery): Promise<DropCount[]>;
}
