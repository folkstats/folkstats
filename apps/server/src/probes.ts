import type pg from "pg";
import type { Probes } from "./app.js";

/**
 * The two questions /health asks. Each answers true or false. An error from
 * the driver or the network is never passed on, because it can carry a
 * connection string or an address. The database question uses the server's
 * own pool.
 */
export function createProbes(pool: pg.Pool, dashboardOrigin: string): Probes {
	return {
		database: async () => {
			await pool.query("select 1");
			return true;
		},
		dashboard: async () => {
			// A file the dashboard serves with no code. The first page asks this
			// server's API for every site and its summary, and a check every ten
			// seconds must not make the database do that (#157).
			const res = await fetch(`${dashboardOrigin}/up.txt`, {
				method: "HEAD",
				redirect: "manual",
				signal: AbortSignal.timeout(1_500),
			});
			return res.status < 500;
		},
	};
}
