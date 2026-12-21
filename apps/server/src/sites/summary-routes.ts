import { analyticsModeSchema, errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { onlySiteOf } from "../auth/access.js";
import { minorUnitDigits, minorUnitDigitsSchema } from "../query/currency.js";
import { freshnessBody, freshnessSchema, guarded } from "../query/routes.js";
import type {
	EventStore,
	SiteActivity,
	SiteNet,
} from "../store/event-store.js";
import type { Site, SiteStore } from "../store/site-store.js";

/**
 * The summary of every site (#118), `GET /v1/sites/summary`. It is the one
 * request the Sites page makes, so the page does not call the API once for
 * each site.
 *
 * It sits behind the owner's session (#47) or an API key with `read` (#55).
 * The owner and a key for every site get every site. A key restricted to one
 * site gets that site and no other, and the store call, which takes the set
 * of sites it may read as its one argument, is given that one.
 *
 * There is no visitor total across sites, in any field. A visitor id is made
 * for one site and one day, so one person on two sites is two ids, and
 * nothing follows a person from one site to another. A sum of the sites'
 * visitors would count that person twice and would say something the data
 * cannot. Page views can be added, so those are totalled.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const ACCESS_NOTE =
	"Needs the owner's session, or an API key with the `read` scope in `Authorization: Bearer`. The owner and a key for every site get every site of the install. A key restricted to one site gets that site and no other, and `totals` counts that site only.";

/** The most sites one answer holds. An install tracks a few dozen. */
export const MAX_SUMMARY_SITES = 1000;

export const SUMMARY_SORTS = ["visitors", "name", "last_event"] as const;
type SummarySort = (typeof SUMMARY_SORTS)[number];

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const countsSchema = z.object({
	visitors: z
		.number()
		.int()
		.describe(
			"Distinct visitor ids among the events received in the window. An event with no visitor id adds none. A visitor id lasts one day, because the salt that makes it changes each day, so one person on either side of that change is two. It is not a count of people, and it is for this site only.",
		),
	pageviews: z
		.number()
		.int()
		.describe("Page view events received in the window."),
});

const hourSchema = countsSchema.extend({
	start: z.iso
		.datetime()
		.describe("The start of a whole hour of the clock in UTC."),
});

const netSchema = z.array(
	z.object({
		currency: z.string(),
		minor_unit_digits: minorUnitDigitsSchema,
		net_minor: z
			.number()
			.int()
			.nullable()
			.describe(
				"Live net in minor units. Null when the sum is too large to represent exactly.",
			),
	}),
);
const money = (entries: SiteNet[]) =>
	entries.map(({ currency, netMinor }) => ({
		currency,
		minor_unit_digits: minorUnitDigits(currency),
		net_minor: netMinor,
	}));

const summarySiteSchema = z
	.object({
		id: z.uuid(),
		analytics_mode: analyticsModeSchema,
		name: z.string().describe("Text the owner wrote. Show it as text."),
		slug: z.string(),
		hostname: z
			.string()
			.describe(
				"The first of the site's host names, the one the owner gave first.",
			),
		archived_at: z.iso.datetime().nullable(),
		pinned: z.boolean(),
		revenue: z
			.object({ last_24h: netSchema, previous_24h: netSchema })
			.nullable()
			.describe(
				"Null in Privacy mode or without a live webhook or stored live money. Otherwise net by occurrence time, with refunds and disputes subtracted and reversals added. Base currency first, including zero. Settled amounts count only when settled in the base currency.",
			),
		last_24h: countsSchema.describe("The window, `since` to `until`."),
		previous_24h: countsSchema.describe(
			"The 24 hours just before the window, `previous_since` to `since`.",
		),
		hourly: z
			.array(hourSchema)
			.describe(
				"Always 24 points, oldest first, cut on whole hours of the clock in UTC. The last point is the hour in progress, counted up to `until`. The first point starts on the whole hour 23 hours before that one, so the points can start up to an hour after `since` and their page views can add up to a little less than `last_24h`.",
			),
		freshness: freshnessSchema,
	})
	.meta({ id: "SiteSummaryRow" });

const summaryResponseSchema = z
	.object({
		since: z.iso
			.datetime()
			.describe("The start of the window, 24 hours before `until`."),
		until: z.iso
			.datetime()
			.describe("The end of the window, not included. The server's clock."),
		previous_since: z.iso
			.datetime()
			.describe("The start of the 24 hours before the window."),
		sites: z.array(summarySiteSchema),
		totals: z
			.object({
				pageviews: z
					.number()
					.int()
					.describe(
						"Page views in the window, summed over the sites in this answer.",
					),
				previous_pageviews: z
					.number()
					.int()
					.describe("Page views in the 24 hours before, over the same sites."),
			})
			.describe(
				"What can honestly be added over the sites in this answer, which is page views. There is no visitor total, because a visitor id is made for one site and one day, so one person on two sites would be counted twice and nothing follows a person from one site to another.",
			),
	})
	.meta({ id: "SitesSummary" });

const summaryQuerySchema = z.object({
	q: z
		.string()
		.max(100)
		.optional()
		.describe(
			"Search text, matched anywhere in the name, the slug and the host names, without regard to case, the same as the list of sites. Plain text. Characters such as % and _ mean themselves.",
		),
	sort: z
		.enum(SUMMARY_SORTS)
		.default("visitors")
		.describe(
			"`visitors` sorts by visitors in the window, `name` by name without regard to case and `last_event` by the time of the latest event. Ties are broken by name and then by id. A site that never received an event comes last in `last_event`, in either direction.",
		),
	direction: z
		.enum(["asc", "desc"])
		.optional()
		.describe(
			"Left out, it is `desc` for `visitors` and `last_event` (most first) and `asc` for `name`.",
		),
	include_archived: z
		.enum(["true", "false"])
		.default("false")
		.describe("Archived sites are left out unless this is true."),
});

export const summarySitesRoute = createRoute({
	method: "get",
	path: "/sites/summary",
	summary: "Summary of every site",
	description: `One row for each site, in one request: name, slug, main host name, whether it is archived or pinned, visitors, page views and live net revenue by currency in the last 24 hours and in the 24 hours before, 24 hourly points for a small graph, and the freshness block that the query routes carry, worked out with the site's own \`stale_after_minutes\`. \`totals\` adds page views over the sites in the answer. There is no visitor total across sites, in any field, and a client must not add the rows' visitors up: a visitor id is made for one site and one day, so one person on two sites is two ids. Pinned sites come first whatever the sort, and the sort orders the pinned sites among themselves and the others among themselves. The window is the 24 hours that end at the server's clock (\`since\` to \`until\`) and the 24 hours before it, and the hourly points are cut on whole hours of the clock in UTC, so they do not follow a site's time zone. The traffic figures are read from the events a site received, through the query pool, under the same time limit as the query routes. They count people only, the default of every report (#249), and the summary takes no filter on the kind of actor yet. The answer holds at most ${MAX_SUMMARY_SITES} sites. ${ACCESS_NOTE}`,
	request: { query: summaryQuerySchema },
	responses: {
		200: {
			description: "The summary.",
			content: { "application/json": { schema: summaryResponseSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The request does not match the schema. `fields` names schema fields only.",
		),
		503: errorResponse(
			"Every connection the query routes may use is in use. Nothing was run. Try again in a moment.",
		),
		504: errorResponse("The read ran past its time limit and was stopped."),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse("An API key without the `read` scope."),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

export interface SummaryDeps {
	sites: SiteStore;
	store: EventStore;
	now: () => Date;
}

/** The names of two sites, without regard to case. Code units, never a locale. */
function byName(a: Site, b: Site): number {
	const x = a.name.toLowerCase();
	const y = b.name.toLowerCase();
	if (x !== y) return x < y ? -1 : 1;
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Pinned first, then the sort, with ties by name and id. A site that never
 * received an event is last in `last_event`, whichever way it goes.
 */
export function orderSites(
	rows: { site: Site; activity: SiteActivity }[],
	sort: SummarySort,
	direction: "asc" | "desc",
): { site: Site; activity: SiteActivity }[] {
	const sign = direction === "asc" ? 1 : -1;
	return [...rows].sort((a, b) => {
		const pinned =
			Number(b.site.pinnedAt !== null) - Number(a.site.pinnedAt !== null);
		if (pinned !== 0) return pinned;
		if (sort === "visitors") {
			const diff = a.activity.current.visitors - b.activity.current.visitors;
			if (diff !== 0) return sign * diff;
		} else if (sort === "last_event") {
			const x = a.activity.lastEventAt;
			const y = b.activity.lastEventAt;
			if (x === null && y !== null) return 1;
			if (y === null && x !== null) return -1;
			if (x !== null && y !== null && x.getTime() !== y.getTime()) {
				return sign * (x.getTime() - y.getTime());
			}
		} else {
			const diff = byName(a.site, b.site);
			if (diff !== 0) return sign * diff;
		}
		return byName(a.site, b.site);
	});
}

export function mountSummaryRoutes(v1: OpenAPIHono<AppEnv>, deps: SummaryDeps) {
	v1.openapi(summarySitesRoute, async (c) => {
		const query = c.req.valid("query");
		// The sites this call may read. A key restricted to a site reads that
		// one (#55). The owner and a key for every site read every site found.
		const only = onlySiteOf(c);
		const found = await deps.sites.list({
			...(only === null ? {} : { onlyId: only }),
			...(query.q === undefined ? {} : { search: query.q }),
			sort: "name",
			direction: "asc",
			includeArchived: query.include_archived === "true",
			limit: MAX_SUMMARY_SITES,
		});
		const now = deps.now();
		const answer = await guarded(c, async () => {
			const result = await deps.store.siteActivity({
				revenueSiteIds: found
					.filter((site) => site.settings.analytics_mode === "extended")
					.map((site) => site.id),
				siteIds: found.map((site) => site.id),
				now,
			});
			const activityOf = new Map(
				result.activities.map((activity) => [activity.siteId, activity]),
			);
			const rows = found.flatMap((site) => {
				const activity = activityOf.get(site.id);
				return activity === undefined ? [] : [{ site, activity }];
			});
			const direction =
				query.direction ?? (query.sort === "name" ? "asc" : "desc");
			const ordered = orderSites(rows, query.sort, direction);
			const iso = (date: Date) => date.toISOString();
			return {
				since: iso(result.since),
				until: iso(result.until),
				previous_since: iso(result.previousSince),
				sites: ordered.map(({ site, activity }) => ({
					id: site.id,
					analytics_mode: site.settings.analytics_mode,
					name: site.name,
					slug: site.slug,
					hostname: site.hostnames[0] ?? "",
					archived_at: site.archivedAt === null ? null : iso(site.archivedAt),
					pinned: site.pinnedAt !== null,
					revenue:
						site.settings.analytics_mode !== "extended" ||
						activity.revenue === null
							? null
							: {
									last_24h: money(activity.revenue.current),
									previous_24h: money(activity.revenue.previous),
								},
					last_24h: activity.current,
					previous_24h: activity.previous,
					hourly: activity.hourly.map((point) => ({
						start: iso(point.start),
						visitors: point.visitors,
						pageviews: point.pageviews,
					})),
					freshness: freshnessBody(site, activity.lastEventAtByKind, now),
				})),
				totals: {
					pageviews: rows.reduce(
						(n, row) => n + row.activity.current.pageviews,
						0,
					),
					previous_pageviews: rows.reduce(
						(n, row) => n + row.activity.previous.pageviews,
						0,
					),
				},
			};
		});
		if (answer instanceof Response) return answer as never;
		return c.json(answer, 200);
	});
}
