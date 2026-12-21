import type { AnalyticsMode } from "@folkstats/core";
import type { ColumnType, Generated } from "kysely";

/**
 * The tables that hold sites. Sites are not event data, so this module is
 * not behind the EventStore and the import boundary test does not cover it.
 * Only the site store imports it.
 */
export interface SitesTable {
	id: Generated<string>;
	slug: string;
	name: string;
	/** Made by the server. Public. Not a secret and not authentication. */
	site_key: ColumnType<string, string, never>;
	analytics_mode: ColumnType<AnalyticsMode, AnalyticsMode, never>;
	time_zone: string;
	base_currency: string;
	settings: ColumnType<Record<string, unknown>, string, string>;
	archived_at: Date | null;
	/**
	 * True for a site that the demo data commands made (migration 0008). Only
	 * those commands write it, and no route can set or change it.
	 */
	is_demo: ColumnType<boolean, boolean | undefined, never>;
	/**
	 * The time of the site's latest synthetic test event (migration 0009), or
	 * null. Written only by the test event marks, never through the sites API.
	 */
	last_test_event_at: ColumnType<
		Date | null,
		Date | null | undefined,
		Date | null
	>;
	/**
	 * When the owner pinned the site to the top of the Sites page (migration
	 * 0010), or null. Written only by the pin routes, never by a create or a
	 * change, and it never touches `updated_at`.
	 */
	pinned_at: ColumnType<Date | null, never, Date | null>;
	/** The database stamps it, except for a demo site, which is given a time. */
	created_at: ColumnType<Date, Date | undefined, never>;
	updated_at: Date;
}

export interface SiteHostnamesTable {
	/** The primary key. One host name belongs to one site. */
	hostname: string;
	site_id: string;
	position: number;
}

export interface SiteDatabase {
	sites: SitesTable;
	site_hostnames: SiteHostnamesTable;
}
