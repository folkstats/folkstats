import {
	cleanUrl,
	privacyPathAllowed,
	searchPropertyHost,
} from "@folkstats/core";
import type pg from "pg";
import { locked, ScopeError } from "../store/pg-search-console.js";
import { type Slice, shift } from "./analytics.js";

export type SearchDay = Slice & {
	site_id: string;
	connection_id: string;
	property: string;
	source: "google_search_console";
	search_type: "web";
	day: string;
	fetched_at: string;
};
export async function loadSearchDays(
	pool: pg.Pool,
	id: string,
	from: string,
	to: string,
) {
	return locked(pool, id, async (db, s) => {
		const row = s.row,
			property = s.property;
		if (
			!row ||
			!property ||
			!s.valid ||
			row.state !== "connected" ||
			from > to ||
			shift(from, 485) < to
		)
			throw new ScopeError();
		// A failed refresh may leave individually complete days from different
		// attempts. Never make them look like one complete period.
		const pending = await db.query(
			"select from search_runs where site_id=$1 and connection_id=$2 and pending && daterange($3,$4,'[]')",
			[id, row.connection_id, from, to],
		);
		if (pending.rowCount) throw new ScopeError();
		const root = searchPropertyHost(property);
		if (!root) throw new ScopeError();
		const data = await db.query<SearchDay>(
			`select site_id,connection_id,property,source,search_type,day::text,scope,aggregation,coverage,
 to_char(fetched_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as fetched_at,total,pages,redacted,capped
 from search_days where site_id=$1 and connection_id=$2 and property=$3 and day between $4 and $5 order by day,scope`,
			[id, row.connection_id, property, from, to],
		);
		for (const day of data.rows) {
			const count = day.pages.length;
			day.pages = day.pages.filter(({ host, path }) => {
				if (!s.hosts.includes(host) || !privacyPathAllowed(path)) return false;
				if (
					property.startsWith("sc-domain:")
						? host !== root && !host.endsWith(`.${root}`)
						: host !== root || !path.startsWith(new URL(property).pathname)
				)
					return false;
				return (
					cleanUrl(`https://${host}${path}`, { excludedPaths: s.excluded })
						?.excluded === false
				);
			});
			day.redacted += count - day.pages.length;
		}
		return { connection_id: row.connection_id, property, days: data.rows };
	});
}
