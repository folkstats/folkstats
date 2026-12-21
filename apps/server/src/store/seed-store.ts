import type { Site } from "./site-store.js";

/**
 * What the demo data commands (#19) need beyond the ordinary stores. The
 * Postgres implementations are `PgEventStore` and `PgSiteStore`, so event
 * data is still only read and written through the EventStore implementation.
 * They are separate interfaces so that the ordinary `EventStore` and
 * `SiteStore`, and every fake of them, stay as they are.
 */

/** What a reset removed. Counts only. */
export interface DemoDeletion {
	sites: number;
	hostnames: number;
	sessions: number;
	events: number;
	/** Revenue rows (#14). Their customers go with them and are not counted. */
	revenueEvents: number;
}

/**
 * A month needs a partition and the default partition already holds rows for
 * it. Postgres cannot make the partition until they are moved. The error names
 * the month and the number of rows, and never a row.
 */
export class PartitionStrayRowsError extends Error {
	override name = "PartitionStrayRowsError";
	constructor(
		readonly month: string,
		readonly rows: number,
	) {
		super(
			`The default partition of events holds ${rows} row(s) for ${month}. Move or delete them before a partition for that month can be made.`,
		);
	}
}

export interface SeedStore {
	/**
	 * Makes sure a monthly partition exists for every UTC month that holds any
	 * part of the span from `from` to `to`, `to` excluded. It uses the names and
	 * bounds of migration 0004. It is safe to repeat, and two callers at once
	 * make each partition once. It throws a `PartitionStrayRowsError`, having
	 * made nothing, when the default partition holds a row of a month it would
	 * make. Returns the months it made, as `YYYY-MM`.
	 *
	 * The `partitions_ahead` job (#63) calls it every day for the current month
	 * and the three after it, with `lockTimeoutMs`. Making a partition takes
	 * an AccessExclusiveLock on `events`, and every insert queues behind a
	 * statement that waits for it, so a live server gives up after that long
	 * (Postgres error 55P03) rather than stall ingest. With the lock held it
	 * scans the default partition, which `statementTimeoutMs` bounds (57014).
	 * Seeding passes neither.
	 */
	ensurePartitions(
		from: Date,
		to: Date,
		options?: { lockTimeoutMs?: number; statementTimeoutMs?: number },
	): Promise<string[]>;
	/** Which of these sites hold an event or a session. */
	sitesWithEvents(siteIds: string[]): Promise<string[]>;
	/**
	 * In one transaction, deletes every demo site, its host names, its
	 * sessions, its events and its revenue rows and customers (#14), and
	 * nothing else. Rows are deleted, never a
	 * partition dropped. Returns what it removed.
	 */
	deleteDemoSites(): Promise<DemoDeletion>;
}

/** A demo site as the commands give it. Every value comes from the seed. */
export interface NewDemoSite {
	trafficRules?: Site["settings"]["traffic_rules"];
	id: string;
	slug: string;
	name: string;
	siteKey: string;
	hostnames: string[];
	timeZone: string;
	baseCurrency: string;
	createdAt: Date;
}

export interface SeedSiteStore {
	/** Makes a site marked as demo data, with the id, the key and the time given. */
	createDemo(input: NewDemoSite): Promise<Site>;
	findBySlug(slug: string): Promise<Site | null>;
}
