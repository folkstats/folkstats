import type pg from "pg";
import { generateSiteKey } from "../sites/site-key.js";

/** An upgrade fixture needs a site before 0050, when the current site
 * store cannot run. Only use the original 0002 columns. */
export async function insertLegacySite(pool: pg.Pool, slug: string) {
	const {
		rows: [site],
	} = await pool.query<{ id: string }>(
		"insert into sites (slug,name,site_key,time_zone,base_currency) values ($1,$1,$2,'UTC','USD') returning id",
		[slug, generateSiteKey()],
	);
	if (!site) throw new Error("Missing upgrade fixture.");
	return site;
}
