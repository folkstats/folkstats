import { DROP_REASONS, errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import type { DropHealth } from "../drops.js";
import { sendError } from "../errors.js";
import { addDays, isCalendarDate } from "../query/range.js";
import type { DropCount, DropStore } from "../store/drop-store.js";
import type { SiteStore } from "../store/site-store.js";

/**
 * The drop counters (#66). `POST /api/event` answers 202 to everything, and
 * what it refuses is counted by site, UTC day and reason. These routes read
 * the counts. `GET /v1/sites/{id}/drops` gives one site's, and
 * `GET /v1/drops` gives those that named no site, such as an unknown site
 * key, which belong to the install. A declared bot on a site set to `drop`
 * (#57) is counted here as `declared_bot`, and on one set to `count` in
 * `GET /v1/sites/{id}/bots`.
 *
 * The counts are written about once a second, so a drop shows up here within
 * a few seconds. A count holds a reason and a number and nothing from the
 * request that was dropped.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

/** The longest range one answer covers. */
export const MAX_DROP_DAYS = 366;
/** The range when none is given: the last 30 UTC days, today included. */
export const DEFAULT_DROP_DAYS = 30;

/** The first day a range can start on when none is given, as the query routes allow. */
const FIRST_DAY = "2000-01-01";

const dayParam = z
	.string()
	.refine(isCalendarDate)
	.optional()
	.describe("A UTC day, `YYYY-MM-DD`, in the years 2000 to 2100.");

export const rangeQuery = z.object({
	from: dayParam.describe(
		`The first UTC day, \`YYYY-MM-DD\`, included. Defaults to ${DEFAULT_DROP_DAYS - 1} days before \`to\`.`,
	),
	to: dayParam.describe(
		"The last UTC day, `YYYY-MM-DD`, included. Defaults to today in UTC.",
	),
});

const reasonSchema = z
	.enum(DROP_REASONS)
	.describe(
		'Why ingest dropped the events, one fixed word. See "Ingest limits" in docs/architecture.md for each.',
	);

const dropsSchema = z
	.object({
		site_id: z
			.uuid()
			.nullable()
			.describe("The site, or null for the drops that named no site."),
		from: z.string().describe("The first UTC day of the range."),
		to: z.string().describe("The last UTC day of the range."),
		total: z.number().int().describe("Every drop of the range."),
		reasons: z
			.array(z.object({ reason: reasonSchema, count: z.number().int() }))
			.describe(
				"The drops of the range by reason, most first. A reason with none is left out.",
			),
		days: z
			.array(
				z.object({
					day: z.string().describe("A UTC day, `YYYY-MM-DD`."),
					reason: reasonSchema,
					count: z.number().int(),
				}),
			)
			.describe(
				"The drops by day and reason, oldest day first. A day and reason with none is left out.",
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
						"True when no drop was lost and the last write of the counts went through. When it is false the counts above are short and say less than what was dropped.",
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
						"Drops since `since` that are in no count, because the counter held its most rows while writes failed.",
					),
			})
			.nullable()
			.describe(
				"What the drop counter of the server process that answered knows of its own failures. Null when the process keeps no counter, and then nothing is counted. With more than one process, each has its own.",
			),
	})
	.meta({ id: "Drops" });

const READ_NOTE =
	"Ingest answers 202 to every request and never tells the sender why one was dropped. Each drop is counted here instead, by UTC day and reason, within a few seconds. A count holds nothing from the request.";

const commonResponses = {
	400: errorResponse(
		"A day that is not `YYYY-MM-DD` or not in the years 2000 to 2100, `from` after `to`, or a range over 366 days. `fields` names `from` or `to`.",
	),
	401: errorResponse(
		"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
	),
	500: errorResponse("An unexpected error. Every route can answer this."),
};

export const siteDropsRoute = createRoute({
	method: "get",
	path: "/sites/{id}/drops",
	summary: "Show what ingest dropped for a site, by day and reason",
	description: `The events and identifies of one site that \`POST /api/event\` dropped, archived site or not. ${READ_NOTE} Needs the owner's session, or an API key with the \`read\` scope. A key restricted to another site gets 404.`,
	request: {
		params: z.object({
			id: z.uuid().describe("The site's id, a UUID made by the database."),
		}),
		query: rangeQuery,
	},
	responses: {
		200: {
			description: "The site's drops over the range.",
			content: { "application/json": { schema: dropsSchema } },
			headers: requestIdHeader,
		},
		...commonResponses,
		403: errorResponse("An API key without the `read` scope."),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
	},
});

export const installDropsRoute = createRoute({
	method: "get",
	path: "/drops",
	summary: "Show what ingest dropped that named no site",
	description: `The requests to \`POST /api/event\` that were dropped before they named a site the install holds, such as a body that is not JSON or an unknown site key. They belong to the install and to no site. ${READ_NOTE} Needs the owner's session, or an API key with the \`read\` scope that is not restricted to one site.`,
	request: { query: rangeQuery },
	responses: {
		200: {
			description: "The install's drops over the range.",
			content: { "application/json": { schema: dropsSchema } },
			headers: requestIdHeader,
		},
		...commonResponses,
		403: errorResponse(
			"An API key without the `read` scope, or one restricted to a site.",
		),
	},
});

/** The range asked for, or the field that is wrong. Both days are calendar days of 2000 to 2100. */
export function rangeOf(
	query: { from?: string | undefined; to?: string | undefined },
	now: Date,
): { from: string; to: string } | { field: "from" | "to" } {
	const to = query.to ?? now.toISOString().slice(0, 10);
	if (!isCalendarDate(to)) return { field: "to" };
	let from = query.from;
	if (from === undefined) {
		from = addDays(to, -(DEFAULT_DROP_DAYS - 1));
		// The default starts no earlier than the first day a range can hold.
		if (from < FIRST_DAY) from = FIRST_DAY;
	}
	const days =
		(Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
			86_400_000 +
		1;
	if (days < 1) return { field: "from" };
	if (days > MAX_DROP_DAYS) {
		return { field: query.from === undefined ? "to" : "from" };
	}
	return { from, to };
}

export const healthOf = (health: DropHealth | null) =>
	health === null
		? null
		: {
				since: health.since.toISOString(),
				complete: health.complete,
				failing: health.failing,
				failed_writes: health.failedWrites,
				last_failed_at: health.lastFailedAt?.toISOString() ?? null,
				lost: health.lost,
			};

function present(
	siteId: string | null,
	range: { from: string; to: string },
	days: DropCount[],
	health: DropHealth | null,
) {
	const byReason = new Map<string, number>();
	for (const row of days) {
		byReason.set(row.reason, (byReason.get(row.reason) ?? 0) + row.count);
	}
	const reasons = [...byReason]
		.map(([reason, count]) => ({ reason, count }))
		.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
	return {
		site_id: siteId,
		from: range.from,
		to: range.to,
		total: reasons.reduce((sum, row) => sum + row.count, 0),
		reasons: reasons as { reason: DropCount["reason"]; count: number }[],
		days,
		counter: healthOf(health),
	};
}

export function mountDropRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: {
		sites: SiteStore;
		drops: DropStore;
		now: () => Date;
		/** What the counter knows of its own failures, or null with no counter. */
		health: () => DropHealth | null;
	},
) {
	v1.openapi(siteDropsRoute, async (c) => {
		const range = rangeOf(c.req.valid("query"), deps.now());
		if ("field" in range) {
			return sendError(c, "validation_failed", [range.field]);
		}
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const days = await deps.drops.listDrops({ siteId: site.id, ...range });
		return c.json(present(site.id, range, days, deps.health()), 200);
	});

	v1.openapi(installDropsRoute, async (c) => {
		const range = rangeOf(c.req.valid("query"), deps.now());
		if ("field" in range) {
			return sendError(c, "validation_failed", [range.field]);
		}
		const days = await deps.drops.listDrops({ siteId: null, ...range });
		return c.json(present(null, range, days, deps.health()), 200);
	});
}
