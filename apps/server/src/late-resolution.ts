import { ATTRIBUTION_STATES, errorBodySchema } from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { AppEnv } from "./app.js";
import { sendError, sendPrivacyRefusal } from "./errors.js";
import { describeError, type Logger } from "./log.js";
import { HOLD_REASONS } from "./refund-scale.js";
import {
	type LateResolutionStore,
	RecomputeTooLong,
	type ResolveCounts,
	type RevenueStore,
	type SettleCursor,
} from "./store/revenue-store.js";
import type { SiteStore } from "./store/site-store.js";

/**
 * Late resolution (#24). Money can arrive before its story, so a row that is
 * not attributed is resolved again in three ways, each through the same
 * rules as a first resolve (`store/pg-revenue-store.ts`).
 *
 * 1. On a link. After an identify or a payment links a session to a user,
 *    the site's rows of that user and that session, and the money that
 *    copies from them, are resolved again (`afterLink`).
 * 2. On a schedule. The job `late_resolution` resolves again, every hour, the
 *    rows each site received inside its settle window
 *    (`attribution_settle_days`), and gives a state to rows stored before
 *    states existed. It also ends the hold of a first invoice that kept its
 *    own checkout session aside for a checkout that never came (#277), and
 *    resolves it on that session.
 * 3. On an explicit recompute. `POST /v1/sites/{id}/revenue/recompute`
 *    resolves every row of the site that is not attributed, and writes only
 *    with `confirm: true`.
 *
 * None of them ever changes a row that is attributed. What stays unexplained
 * is one of three kinds, and `GET /v1/sites/{id}/revenue/states` counts the
 * rows of each, as sums over the stored rows.
 *
 * Nothing here logs an id of a visitor, a user or a payment. A line names the
 * job or the event and counts.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Rows resolved again in one transaction of the pass. */
export const SETTLE_BATCH_SIZE = 200;
/**
 * Rows one run of the pass looks at, over every site. The next run goes on
 * from the site after the last one this run finished, so no site waits
 * behind a busy one for more than a few runs.
 */
export const SETTLE_MAX_ROWS = 10_000;
/**
 * How long a recompute may run before it stops and writes nothing. Below the
 * CLI's wait of 10 seconds for an answer, with room for one lock's wait, so
 * the command always hears how it ended.
 */
export const RECOMPUTE_DEADLINE_MS = 6_000;
/** The most sites one run of the pass lists. */
const MAX_SITES = 10_000;
/**
 * The rows with no state first, then the rows whose hold of a checkout
 * session ended (#277), whatever the settle window, then the rows of the
 * settle window.
 */
const PARTS = ["no_state", "held", "window"] as const;

interface Resume {
	siteId: string;
	part: (typeof PARTS)[number];
	after: SettleCursor | null;
}

export interface SettleRun extends ResolveCounts {
	/** False when the run stopped at its row limit before the last site. */
	complete: boolean;
}

export interface LateResolution {
	/**
	 * Resolves again after a link (trigger 1), in one transaction that ends
	 * within `LINK_DEADLINE_MS` (3 s), which is the most it adds to an
	 * identify. It never throws. A failure is logged with its class and code
	 * only, and the identify answers as before. The pass retries a row the
	 * failure left only while the row is inside its settle window. A row
	 * received before it waits for the next link of its user or for the
	 * recompute, which an operator runs when the log shows
	 * `late_resolution_failed`.
	 */
	afterLink(link: {
		siteId: string;
		userId: string;
		sessionId: string;
		at: Date;
	}): Promise<void>;
	/**
	 * One run of the scheduled pass (trigger 2), at the clock's `now`. Its
	 * job is `late_resolution` in `jobs/schedules.ts`.
	 */
	settle(run: {
		now: Date;
		batchSize?: number;
		maxRows?: number;
	}): Promise<SettleRun>;
}

export interface LateResolutionOptions {
	sites: Pick<SiteStore, "get" | "list">;
	store: LateResolutionStore;
	logger: Logger;
}

export function createLateResolution(
	options: LateResolutionOptions,
): LateResolution {
	const { sites, store, logger } = options;
	/**
	 * Where the last run stopped at its row limit, so the next run goes on
	 * from there and every row of every site has its turn. Kept in memory, so a
	 * restart starts from the first site again, which only costs time.
	 */
	let resume: Resume | null = null;

	const settle: LateResolution["settle"] = async (run) => {
		const batchSize = run.batchSize ?? SETTLE_BATCH_SIZE;
		const maxRows = run.maxRows ?? SETTLE_MAX_ROWS;
		const all = (
			await sites.list({
				sort: "created_at",
				direction: "asc",
				includeArchived: true,
				limit: MAX_SITES,
			})
		).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
		const from = resume;
		const start =
			from === null
				? 0
				: Math.max(
						0,
						all.findIndex((site) => site.id >= from.siteId),
					);
		const order = [...all.slice(start), ...all.slice(0, start)];
		let examined = 0;
		let changed = 0;
		for (const site of order) {
			if (site.settings.analytics_mode !== "extended") continue;
			const here = from !== null && site.id === from.siteId ? from : null;
			const since = new Date(
				run.now.getTime() - site.settings.attribution_settle_days * DAY,
			);
			const parts =
				here === null ? PARTS : PARTS.slice(PARTS.indexOf(here.part));
			for (const part of parts) {
				let after = here !== null && part === here.part ? here.after : null;
				do {
					if (examined >= maxRows) {
						resume = { siteId: site.id, part, after };
						return { examined, changed, complete: false };
					}
					const batch = await store.settleBatch({
						siteId: site.id,
						part,
						since,
						after,
						batchSize,
						lookbackDays: site.settings.attribution_lookback_days,
						at: run.now,
					});
					examined += batch.examined;
					changed += batch.changed;
					after = batch.next;
				} while (after !== null);
			}
		}
		resume = null;
		return { examined, changed, complete: true };
	};

	return {
		async afterLink(link) {
			try {
				const site = await sites.get(link.siteId);
				if (site?.settings.analytics_mode !== "extended") return;
				await store.afterLink({
					siteId: site.id,
					userId: link.userId,
					sessionId: link.sessionId,
					lookbackDays: site.settings.attribution_lookback_days,
					at: link.at,
				});
			} catch (error) {
				logger.log({
					level: "warn",
					event: "late_resolution_failed",
					...describeError(error),
				});
			}
		},
		settle,
	};
}

const requestIdHeader = z.object({
	"x-request-id": z.string().describe("Made by the server for each request."),
});

const errorResponse = (description: string) => ({
	description,
	content: { "application/json": { schema: errorBodySchema } },
	headers: requestIdHeader,
});

const siteParam = z.object({
	id: z.uuid().describe("The site's id, a UUID made by the database."),
});

const stateSchema = z
	.enum(ATTRIBUTION_STATES)
	.describe(
		"`attributed` when a first touch was found or copied. Otherwise one of the three kinds of unexplained money, decided in this order. `before_install` when the payer's first money moved before the earliest stored time of an event of the site, `no_web_session` when the money resolved to an account that had no session at or before it, and `unattributed` for everything else.",
	);

const statesSchema = z
	.object({
		site_id: z.uuid().describe("The site."),
		livemode: z.boolean().describe("True for live money, false for test."),
		states: z
			.array(
				z.object({
					state: stateSchema,
					rows: z
						.number()
						.int()
						.describe(
							"How many revenue rows of the site and mode are in this state, counted over the stored rows.",
						),
				}),
			)
			.describe(
				"All four states, always in this order, with zero for a state that holds no row. Each is a count over the stored rows and never what is left of a total, so the four add up to every row. A row stored before states existed counts as `unattributed` until the hourly pass gives it a state.",
			),
		held: z
			.array(
				z.object({
					reason: z
						.enum(HOLD_REASONS)
						.describe(
							"Why the refunds wait (#265). `no_payment` when neither the named payment nor a link to a stored invoice is here. `several_payments` when the payment intent paid several invoices and the refund cannot be assigned to one. `no_figures` when the payment is stored without its total with tax, such as one stored before #265, which `POST /v1/revenue` can give by sending the payment again with `amount_with_tax_minor`. `currency_differs` when the payment is in another currency, which is never converted.",
						),
					rows: z
						.number()
						.int()
						.describe("How many refunds wait for this reason."),
					oldest_received_at: z.iso
						.datetime()
						.describe(
							"When the server received the oldest of them, so a wait is seen to age.",
						),
				}),
			)
			.describe(
				"Refunds from a provider that wait for their payment's figures before they can be stored (#265), by reason, a reason with none left out. They are not revenue rows yet, so no report or state counts them, and none is dropped. Each is stored, scaled by its payment's figures, in the transaction that stores its payment with them. The reason is worked out from the stored rows as it is read.",
			),
	})
	.meta({ id: "RevenueStates" });

const recomputeAnswer = z
	.object({
		site_id: z.uuid().describe("The site."),
		applied: z
			.boolean()
			.describe(
				"True when the rows were written. False for a run without `confirm`, which wrote nothing.",
			),
		examined: z
			.number()
			.int()
			.describe(
				"Revenue rows of the site, live and test, that were not attributed and were resolved again.",
			),
		changed: z
			.number()
			.int()
			.describe(
				"Of those, the rows whose state, basis or touches changed, or would change without `confirm`.",
			),
	})
	.meta({ id: "RevenueRecompute" });

export const revenueStatesRoute = createRoute({
	method: "get",
	path: "/sites/{id}/revenue/states",
	summary: "Count a site's revenue rows in each attribution state",
	description:
		"Only Extended analytics has transaction states. How many revenue rows of one site, live or test, are attributed and how many are in each of the three kinds of unexplained money (#24), and how many refunds wait for their payment's figures and why (#265). Every row is in exactly one state. The answer holds counts only, never a row, an amount or a touch. The money in each state is reported by the revenue reports (#65). Needs the owner's session, or an API key with the `read` scope. A key restricted to another site gets 404.",
	request: {
		params: siteParam,
		query: z.object({
			mode: z
				.enum(["live", "test"])
				.optional()
				.describe("`live` money, the default, or `test` money."),
		}),
	},
	responses: {
		200: {
			description: "The rows of each state.",
			content: { "application/json": { schema: statesSchema } },
			headers: requestIdHeader,
		},
		400: errorResponse("A `mode` that is not `live` or `test`."),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `read` scope.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
	},
});

export const revenueRecomputeRoute = createRoute({
	method: "post",
	path: "/sites/{id}/revenue/recompute",
	summary: "Resolve a site's unexplained money again",
	description: `Only Extended analytics can recompute attribution. Resolves again every revenue row of one site, live and test, that is not attributed, through the same rules as when it was stored, with no settle window (#24). A row that is attributed is never changed, so this never moves money that reports already counted. Without \`confirm\`, or with it false, the run is made in a transaction that is rolled back, so it writes nothing and answers how many rows it would change. With \`confirm: true\` the same run is committed. The rows it resolves and their customers stay locked while it runs, so a revenue event about one of them waits. It stops after ${RECOMPUTE_DEADLINE_MS / 1000} seconds and writes nothing. The answer holds counts only. Needs the owner's session with its CSRF token, or an API key with the \`manage\` scope. A key restricted to another site gets 404.`,
	request: {
		params: siteParam,
		body: {
			required: false,
			content: {
				"application/json": {
					schema: z
						.object({
							confirm: z
								.boolean()
								.optional()
								.describe(
									"True to write. Left out or false, nothing is written.",
								),
						})
						.strict(),
				},
			},
		},
	},
	responses: {
		200: {
			description: "What the recompute looked at and changed, or would change.",
			content: { "application/json": { schema: recomputeAnswer } },
			headers: requestIdHeader,
		},
		400: errorResponse(
			"The body could not be read or holds a key other than `confirm`, or `confirm` is not a boolean. Nothing is written.",
		),
		401: errorResponse(
			"No live session of the owner and no live API key. Sign in first (#47), or send a key (#55).",
		),
		403: errorResponse(
			"Unavailable in Privacy mode. An API key without the `manage` scope, or the owner's cookie without its CSRF token. Nothing is written.",
		),
		404: errorResponse(
			"No site has this id, or an API key restricted to another site asked for it.",
		),
		500: errorResponse("An unexpected error. Every route can answer this."),
		503: errorResponse(
			"A row or a customer stayed locked by other work for too long. Nothing is written. Try again in a moment.",
		),
		504: errorResponse(
			`The recompute ran past ${RECOMPUTE_DEADLINE_MS / 1000} seconds and was stopped. Nothing is written.`,
		),
	},
});

/** A driver code of a statement that ran out of time, or a wait for a lock that did. */
function timedOut(error: unknown): "query_timeout" | "busy" | null {
	if (error instanceof RecomputeTooLong) return "query_timeout";
	const code =
		error !== null && typeof error === "object"
			? (error as { code?: unknown }).code
			: undefined;
	if (code === "57014") return "query_timeout";
	if (code === "55P03") return "busy";
	return null;
}

export function mountLateResolutionRoutes(
	v1: OpenAPIHono<AppEnv>,
	deps: {
		sites: Pick<SiteStore, "get">;
		store: LateResolutionStore;
		/** The refunds that wait for their payment (#265). */
		held: Pick<RevenueStore, "countHeld">;
		now: () => Date;
	},
): void {
	v1.openapi(revenueStatesRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const livemode = (c.req.valid("query").mode ?? "live") === "live";
		const states = await deps.store.countStates(site.id, livemode);
		const held = await deps.held.countHeld(site.id, livemode);
		return c.json(
			{
				site_id: site.id,
				livemode,
				states,
				held: held.map((count) => ({
					reason: count.reason,
					rows: count.rows,
					oldest_received_at: count.oldestReceivedAt.toISOString(),
				})),
			},
			200,
		);
	});

	v1.openapi(revenueRecomputeRoute, async (c) => {
		const site = await deps.sites.get(c.req.valid("param").id);
		if (site === null) return sendError(c, "not_found");
		if (site.settings.analytics_mode !== "extended")
			return sendPrivacyRefusal(c);
		const apply = c.req.valid("json")?.confirm === true;
		try {
			const counts = await deps.store.recompute({
				siteId: site.id,
				apply,
				lookbackDays: site.settings.attribution_lookback_days,
				at: deps.now(),
				deadlineMs: RECOMPUTE_DEADLINE_MS,
			});
			return c.json(
				{
					site_id: site.id,
					applied: apply,
					examined: counts.examined,
					changed: counts.changed,
				},
				200,
			);
		} catch (error) {
			const code = timedOut(error);
			if (code !== null) return sendError(c, code);
			throw error;
		}
	});
}
