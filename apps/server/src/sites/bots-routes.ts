import {
	DECLARED_BOT_MODES,
	errorBodySchema,
	privacyPathAllowed,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "../app.js";
import { BOT_PATH_CAP } from "../bots/counter.js";
import { BOT_GROUPS, BOT_RULES, EMPTY_USER_AGENT } from "../bots/rules.js";
import type { DropHealth } from "../drops.js";
import { sendError } from "../errors.js";
import type { BotCountStore } from "../store/bot-count-store.js";
import type { SiteStore } from "../store/site-store.js";
import { healthOf, rangeOf, rangeQuery } from "./drops-routes.js";

/**
 * The counts of declared bots (#57). On a site whose `declared_bots` setting
 * is `count`, ingest stores no event for a declared bot and counts it by UTC
 * day, bot and path instead. Keep also counts permitted events. A bot's name and
 * group come from the rules file, never from a request. On a site set to
 * `drop` the bots are counted as the drop reason `declared_bot` in
 * `GET /v1/sites/{id}/drops`, and not here.
 */

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

/** The rows of `paths` when no limit is given, and the most a request may ask. */
export const DEFAULT_BOT_PATHS = 100;
export const MAX_BOT_PATHS = 1_000;

/** Every name the rules file can give, the empty user agent's included. */
const BOT_NAMES: readonly string[] = [
	...BOT_RULES.rules.map((rule) => rule.name),
	EMPTY_USER_AGENT,
];
const GROUP_OF = new Map<string, (typeof BOT_GROUPS)[number]>([
	...BOT_RULES.rules.map((rule) => [rule.name, rule.group] as const),
	[EMPTY_USER_AGENT, "empty"],
]);

const querySchema = rangeQuery.extend({
	bot: z
		.string()
		.refine((value) => BOT_NAMES.includes(value))
		.optional()
		.describe(
			"Only this bot, by its name in the rules file, such as `GPTBot`. A name the rules file does not hold is refused.",
		),
	limit: z
		.string()
		.regex(/^[0-9]{1,4}$/)
		.refine((value) => Number(value) >= 1 && Number(value) <= MAX_BOT_PATHS)
		.optional()
		.describe(
			`The most rows of \`paths\`, from 1 to ${MAX_BOT_PATHS}. Default ${DEFAULT_BOT_PATHS}.`,
		),
});

const botName = z
	.string()
	.describe("The bot's name from the rules file. Never text from a request.");

const groupSchema = z
	.enum(BOT_GROUPS)
	.nullable()
	.describe(
		"The bot's group in the running rules file: `search`, `ai`, `preview`, `seo`, `monitor`, `archive`, `feed`, `ads`, or `empty` for a request with no user agent. Null for a name that a later version of the rules file no longer holds.",
	);

const botsSchema = z
	.object({
		site_id: z.uuid(),
		from: z.string().describe("The first UTC day of the range."),
		to: z.string().describe("The last UTC day of the range."),
		declared_bots: z
			.enum(DECLARED_BOT_MODES)
			.describe(
				"The site's setting in force. With `drop` nothing new is counted here, and the bots are counted as the drop reason `declared_bot` instead.",
			),
		rules_version: z
			.number()
			.int()
			.describe("The version of the rules file this server runs."),
		path_cap: z
			.number()
			.int()
			.describe(
				"The most distinct paths one server process counts for one bot, the site and one UTC day. The rest are the bot's row with a null path. With more than one server process a bot can hold up to this many paths for each process.",
			),
		total: z.number().int().describe("Every counted event of the range."),
		bots: z
			.array(
				z.object({ bot: botName, group: groupSchema, count: z.number().int() }),
			)
			.describe("The counts of the range by bot, most first."),
		days: z
			.array(
				z.object({
					day: z.string().describe("A UTC day, `YYYY-MM-DD`."),
					bot: botName,
					count: z.number().int(),
				}),
			)
			.describe("The counts by day and bot, oldest day first."),
		paths: z
			.array(
				z.object({
					bot: botName,
					path: z
						.string()
						.nullable()
						.describe(
							"The cleaned path, with no query, or null for the paths past the cap and the events that named no page, counted together. A path is written by whoever sent the request, so show it as text.",
						),
					count: z.number().int(),
				}),
			)
			.describe("The counts of the range by bot and path, most first."),
		paths_complete: z
			.boolean()
			.describe(
				"True when every bot and path of the range is in `paths`, and false when `limit` cut it short.",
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
				"What the bot counter of the server process that answered knows of its own failures. Null when the process keeps no counter, and then nothing is counted. With more than one process, each has its own.",
			),
	})
	.meta({ id: "Bots" });

export const siteBotsRoute = createRoute({
	method: "get",
	path: "/sites/{id}/bots",
	summary: "Show the declared bots counted for a site, by bot, day and path",
	description: `The events of declared bots that ingest counted, including permitted requests in keep mode, for one site, archived or not (#57). A declared bot is one whose user agent names it from the rules file, or a request with no user agent. A bot that hides what it is counts as a person and is not here, and on the browser path only a bot that runs the script is seen. In Privacy mode only public paths are shown, and paths_complete is false if a label was withheld. Counts arrive within a few seconds. Needs the owner's session, or an API key with the \`read\` scope. A key restricted to another site gets 404.`,
	request: {
		params: z.object({
			id: z.uuid().describe("The site's id, a UUID made by the database."),
		}),
		query: querySchema,
	},
	responses: {
		200: {
			description: "The site's counts over the range.",
			content: { "application/json": { schema: botsSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"A day that is not `YYYY-MM-DD` or not in the years 2000 to 2100, `from` after `to`, a range over 366 days, a bot the rules file does not name, or a limit out of bounds. `fields` names `from`, `to`, `bot` or `limit`.",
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

export function mountBotRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: {
		sites: SiteStore;
		bots: BotCountStore;
		now: () => Date;
		/** What the counter knows of its own failures, or null with no counter. */
		health: () => DropHealth | null;
	},
) {
	v1.openapi(siteBotsRoute, async (c) => {
		const query = c.req.valid("query");
		const range = rangeOf(query, deps.now());
		if ("field" in range) {
			return sendError(c, "validation_failed", [range.field]);
		}
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		const counts = await deps.bots.listBotCounts({
			siteId: site.id,
			...range,
			...(query.bot === undefined ? {} : { bot: query.bot }),
			pathLimit:
				query.limit === undefined ? DEFAULT_BOT_PATHS : Number(query.limit),
		});
		const paths =
			site.settings.analytics_mode === "extended"
				? counts.paths
				: counts.paths.filter(
						({ path }) => path === null || privacyPathAllowed(path),
					);
		return c.json(
			{
				site_id: site.id,
				from: range.from,
				to: range.to,
				declared_bots: site.settings.declared_bots,
				rules_version: BOT_RULES.version,
				path_cap: BOT_PATH_CAP,
				total: counts.bots.reduce((sum, row) => sum + row.count, 0),
				bots: counts.bots.map((row) => ({
					bot: row.bot,
					group: GROUP_OF.get(row.bot) ?? null,
					count: row.count,
				})),
				days: counts.days,
				paths,
				paths_complete:
					counts.pathsComplete && paths.length === counts.paths.length,
				counter: healthOf(deps.health()),
			},
			200,
		);
	});
}
