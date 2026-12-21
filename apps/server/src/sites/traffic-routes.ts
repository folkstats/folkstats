import { errorBodySchema, TRAFFIC_RULE_ACTIONS } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import type { DropHealth } from "../drops.js";
import { sendError } from "../errors.js";
import type { EventStore } from "../store/event-store.js";
import type { SiteStore } from "../store/site-store.js";
import type { TrafficCountStore } from "../store/traffic-count-store.js";
import { healthOf, rangeOf, rangeQuery } from "./drops-routes.js";

/**
 * The traffic rules of a site and what each counted (#114). A browser event
 * a rule marks `internal` is not stored and is counted by UTC day and the
 * rule's name instead. This route reads the rules in force from the site's
 * settings and the counts from the store. The rules are written with the
 * site's `traffic_rules` setting, through `PATCH /v1/sites/{id}` or the
 * config file.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const ruleName = z
	.string()
	.describe(
		"The rule's name, which the operator chose. Never text from a request.",
	);

const shareSchema = z
	.number()
	.nullable()
	.describe(
		"The rule's count over `total` and `stored_events` together, from 0 to 1, rounded to four places, or null when there were none. The count holds page views, custom events and identifies, and `stored_events` page views and custom events only, so a share reads a little high when internal traffic sends identifies. A rule with a large share is taking most of the site's traffic, which is worth a look, because what it matched is gone for good.",
	);

const trafficRulesSchema = z
	.object({
		site_id: z.uuid(),
		from: z.string().describe("The first UTC day of the range."),
		to: z.string().describe("The last UTC day of the range."),
		total: z
			.number()
			.int()
			.describe(
				"Every browser page view, custom event and identify of the range that a rule marked `internal`. It includes anything any sender chose to send with the site's marker or with a user agent that holds a rule's token, since both are public. An identify is counted here and has no stored counterpart in `stored_events`, so on a site whose internal traffic signs in often a share reads a little high.",
			),
		stored_events: z
			.number()
			.int()
			.describe(
				"The site's stored events over the same UTC days that a rule could have judged, which are its page views and custom events from a browser and the page requests its server reported (#89), every origin but its server events. A rule's `share` is measured against these and `total` together.",
			),
		stored_declared_bots: z
			.number()
			.int()
			.describe(
				"Those of `stored_events` stored as declared crawlers under `keep` (#213), including earlier settings in this UTC window. These also contribute to the independent declared bot counter.",
			),
		stored_browser_events: z
			.number()
			.int()
			.describe(
				"Those of `stored_events` that came from a browser, which are the tracker's page views and custom events, and a page that the script sent after the site's server reported it (#273). The rest are page requests the site's server reported (#89). An address rule on the address of a proxy that the server does not trust can take every browser event while the reports, which carry each visitor's own address, are still stored, so `doctor` judges a range by this count and not by `stored_events`.",
			),
		total_share: shareSchema.describe(
			"Every rule together, `total` over `total` and `stored_events`, from 0 to 1, rounded to four places, or null when there were none. Many rules that each take a little can take a lot together, so this is the number to read first.",
		),
		rules: z
			.array(
				z.object({
					name: ruleName,
					action: z.enum(TRAFFIC_RULE_ACTIONS),
					user_agent: z
						.string()
						.optional()
						.describe("The user agent token, for a rule on one."),
					address: z
						.string()
						.optional()
						.describe(
							"The address or range in its normalised form, for a rule on one.",
						),
					server_marker: z
						.string()
						.optional()
						.describe("The marker of a server event rule."),
					marker: z
						.string()
						.optional()
						.describe("The marker, for a rule on one."),
					count: z
						.number()
						.int()
						.describe(
							"The events of the range counted under this rule's name, 0 for none.",
						),
					share: shareSchema,
				}),
			)
			.describe(
				"The site's rules in force, in the order ingest checks them, each with what it counted over the range.",
			),
		retired: z
			.array(
				z.object({
					rule: ruleName,
					count: z.number().int(),
					share: shareSchema,
				}),
			)
			.describe(
				"Counts of the range under a name that no rule of the site holds now, because the rule was renamed or removed, most first.",
			),
		days: z
			.array(
				z.object({
					day: z.string().describe("A UTC day, `YYYY-MM-DD`."),
					rule: ruleName,
					count: z.number().int(),
				}),
			)
			.describe(
				"The counts by day and rule, oldest day first. A day and rule with none is left out.",
			),
		trusts_proxies: z
			.boolean()
			.describe(
				"True when the server process that answered names at least one trusted proxy in `METRICS_TRUSTED_PROXIES` (#273). Without one, every request of an install behind a reverse proxy or Docker's published port arrives from the proxy's or the gateway's address, which is private or loopback, so an address rule on such a range matches every request. It says nothing about which proxies or how many, and never holds an address. With more than one process, each answers for itself.",
			),
		counter: z
			.object({
				since: z
					.string()
					.describe(
						"When this counter started, which is when its server process started.",
					),
				complete: z
					.boolean()
					.describe(
						"True when no count was lost and the last write of the counts went through. When it is false the counts above are short.",
					),
				failing: z
					.boolean()
					.describe(
						"True when the last write of the counts failed and none has worked since. The counts are held in memory for the next write.",
					),
				failed_writes: z
					.number()
					.int()
					.describe("Writes of the counts that failed since `since`."),
				last_failed_at: z
					.string()
					.nullable()
					.describe("When the last write of the counts failed, or null."),
				lost: z
					.number()
					.int()
					.describe(
						"Events since `since` that are in no count, because the counter held its most rows while writes failed.",
					),
			})
			.nullable()
			.describe(
				"What the traffic counter of the server process that answered knows of its own failures. Null when the process keeps no counter, and then nothing is counted. With more than one process, each has its own.",
			),
	})
	.meta({ id: "TrafficRules" });

export const siteTrafficRulesRoute = createRoute({
	method: "get",
	path: "/sites/{id}/traffic-rules",
	summary: "Show a site's traffic rules and what each counted",
	description:
		"The site's traffic rules in force, and the browser events each marked `internal` over a range of UTC days, for one site, archived or not (#114). Such an event is not stored, makes no visitor and no session, and is in no report. Counts arrive within a few seconds. The rules are written with the site's `traffic_rules` setting. Needs the owner's session, or an API key with the `read` scope. A key restricted to another site gets 404.",
	request: {
		params: z.object({
			id: z.uuid().describe("The site's id, a UUID made by the database."),
		}),
		query: rangeQuery,
	},
	responses: {
		200: {
			description: "The site's rules and their counts over the range.",
			content: { "application/json": { schema: trafficRulesSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"A day that is not `YYYY-MM-DD` or not in the years 2000 to 2100, `from` after `to`, or a range over 366 days. `fields` names `from` or `to`.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse("An API key without the `read` scope."),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

export function mountTrafficRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: {
		sites: SiteStore;
		traffic: TrafficCountStore;
		/** The count of the site's events a rule could have judged (recheck of #114). */
		events: Pick<EventStore, "countJudgedEvents">;
		now: () => Date;
		/** What the counter knows of its own failures, or null with no counter. */
		health: () => DropHealth | null;
		/** Whether this process names a trusted proxy (#273). Never which. */
		trustsProxies: boolean;
	},
) {
	v1.openapi(siteTrafficRulesRoute, async (c) => {
		const range = rangeOf(c.req.valid("query"), deps.now());
		if ("field" in range) {
			return sendError(c, "validation_failed", [range.field]);
		}
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const counts = await deps.traffic.listTrafficCounts({
			siteId: site.id,
			...range,
		});
		const counted = new Map(counts.rules.map((row) => [row.rule, row.count]));
		const inForce = new Set(
			site.settings.traffic_rules.map((rule) => rule.name),
		);
		// The UTC days of the range, the day after the last as the end.
		const {
			judged: stored,
			browser,
			declared,
		} = await deps.events.countJudgedEvents({
			siteId: site.id,
			from: new Date(`${range.from}T00:00:00.000Z`),
			to: new Date(Date.parse(`${range.to}T00:00:00.000Z`) + 86_400_000),
		});
		const total = counts.rules.reduce((sum, row) => sum + row.count, 0);
		const all = total + stored;
		const share = (count: number) =>
			all === 0 ? null : Math.round((count / all) * 10_000) / 10_000;
		return c.json(
			{
				site_id: site.id,
				from: range.from,
				to: range.to,
				total,
				stored_events: stored,
				stored_declared_bots: declared,
				stored_browser_events: browser,
				total_share: share(total),
				rules: site.settings.traffic_rules.map((rule) => {
					const count = counted.get(rule.name) ?? 0;
					return { ...rule, count, share: share(count) };
				}),
				retired: counts.rules
					.filter((row) => !inForce.has(row.rule))
					.map((row) => ({ ...row, share: share(row.count) })),
				days: counts.days,
				trusts_proxies: deps.trustsProxies,
				counter: healthOf(deps.health()),
			},
			200,
		);
	});
}
