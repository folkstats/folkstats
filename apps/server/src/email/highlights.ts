import { type EmailSettings, privacyPathAllowed } from "@folkstats/core";
import type pg from "pg";
import { addDays } from "../query/range.js";
import { searchBinding, searchComparison } from "../search-console/report.js";
import { listMarkers } from "../store/markers.js";
import type { Site } from "../store/site-store.js";
import type { DigestReads } from "./digest.js";

type Week = { from: string; to: string };
export type HighlightGrant = {
	search?: string;
	marker?: { id: string; revision: number; zone: string };
};

export async function validHighlights(
	pool: pg.Pool,
	id: string,
	settings: EmailSettings,
	grant: HighlightGrant,
) {
	if (
		grant.search &&
		(!settings.digest_search ||
			(await searchBinding(pool, id).catch(() => null)) !== grant.search)
	)
		return false;
	if (grant.marker) {
		if (!settings.digest_changes) return false;
		const { rows } = await pool.query(
			`select 1 from site_markers m join sites s on m.site_id=s.id
 where m.site_id=$1 and m.id=$2 and m.revision=$3 and m.occurred_at is not null and s.time_zone=$4`,
			[id, grant.marker.id, grant.marker.revision, grant.marker.zone],
		);
		if (!rows.length) return false;
	}
	return true;
}

const publicPath = (path: string) =>
	path.length <= 80 &&
	/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/.test(path) &&
	privacyPathAllowed(path);
const volume = (n: number | null | undefined) => n != null && n >= 100;
async function search(pool: pg.Pool, site: Site, week: Week) {
	// Leave the three newest dates for normal import lag. Never backfill
	// stale highlights by looking for an earlier window with enough data.
	const to = addDays(week.to, -3),
		from = addDays(to, -6);
	const data = await searchComparison(pool, site.id, from, to);
	if (!data) return;
	const { key, current, past, previous, ai, pages } = data;
	if (
		current?.clicks == null ||
		past?.clicks == null ||
		!volume(current.impressions) ||
		!volume(past.impressions)
	)
		return;
	const eligible = pages.filter(
		(row) => publicPath(row.path) && row.click_change !== null,
	);
	const page =
		eligible.find((row) => Math.abs(row.click_change ?? 0) >= 5) ??
		eligible.find((row) => row.current.opportunity === "low_ctr");
	if (!page && Math.abs(current.clicks - past.clicks) < 5) return;
	const lines = [
		`Google Search · Pacific dates ${from} through ${to} vs ${previous.from} through ${previous.to}`,
		`Clicks ${current.clicks} vs ${past.clicks} · Impressions ${current.impressions} vs ${past.impressions}`,
	];
	if (ai?.clicks != null && ai.impressions != null)
		lines.push(
			`AI subset · ${ai.clicks} clicks and ${ai.impressions} impressions`,
		);
	if (page) {
		const ctr = page.current.overall?.ctr;
		const opportunity =
			page.current.opportunity === "low_ctr" && ctr != null
				? ` · Low click-through rate ${(100 * ctr).toFixed(2)}%`
				: "";
		lines.push(
			`Page ${page.path} · Clicks ${page.current.overall?.clicks} vs ${page.previous?.overall?.clicks}${opportunity}`,
		);
	}
	return { lines, key };
}

async function change(
	deps: DigestReads,
	site: Site,
	previous: Week,
	now: Date,
) {
	// A change in the earlier week has had seven complete local dates
	// after it by this report. Use the first recorded change only.
	const found = await listMarkers(deps.pool, site.id, {
		...previous,
		limit: 1,
	});
	if ("error" in found || found.value.time_zone !== site.timeZone) return;
	const marker = found.value.markers[0];
	if (!marker) return;
	const result = await deps.store.markerComparison({
		siteId: site.id,
		marker: marker.id,
		revision: marker.revision,
		timeZone: site.timeZone,
		now,
		filters: [],
		kinds: ["person"],
		history: { mode: "native", explicitKind: true },
		funnel: null,
		countingUnit:
			site.settings.analytics_mode === "privacy" ? "session" : "actor",
		revenue: null,
	});
	if (typeof result === "string") return;
	const { before, after, warnings } = result;
	const key = { id: marker.id, revision: marker.revision, zone: site.timeZone };
	if (
		warnings.some((w) => w !== "overlap") ||
		before.visitors === null ||
		after.visitors === null
	)
		return {
			key,
			line: "Change comparison withheld. Coverage or sample size was insufficient.",
		};
	const kind = marker.category === "deployment" ? "Deployment" : "Change";
	const overlap = result.overlaps ? " Other changes overlap." : "";
	return {
		key,
		line: `${kind} on ${result.day} · Visitors ${before.visitors} before and ${after.visitors} after · ${before.from_date} to ${before.to_date} vs ${after.from_date} to ${after.to_date}. These counts do not establish cause.${overlap}`,
	};
}

export async function highlights(
	deps: DigestReads,
	site: Site,
	week: Week,
	previous: Week,
	now: Date,
) {
	const grant: HighlightGrant = {};
	const lines: string[] = [];
	if (site.settings.email?.digest_search) {
		const result = await search(deps.pool, site, week).catch(() => null);
		if (result) {
			lines.push(...result.lines);
			grant.search = result.key;
		}
	}
	if (site.settings.email?.digest_changes) {
		const result = await change(deps, site, previous, now).catch(() => null);
		if (result) {
			lines.push(result.line);
			if (result.key) grant.marker = result.key;
		}
	}
	return { grant, lines };
}
