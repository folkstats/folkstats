import { createHash } from "node:crypto";
import {
	errorBodySchema,
	previousSearchDays,
	type SearchReport,
	searchReportInput,
	searchReportSchema,
} from "@folkstats/core";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type pg from "pg";
import type { AppEnv } from "../app.js";
import { sendError } from "../errors.js";
import {
	type EventStore,
	QueryBusyError,
	QueryTimeoutError,
} from "../store/event-store.js";
import { locked, ScopeError } from "../store/pg-search-console.js";
import type { SearchEvidence } from "../store/pg-search-evidence.js";
import { type Metrics, PT, type Scope, today } from "./analytics.js";
import { loadSearchDays, type SearchDay } from "./sync.js";

type Period = SearchReport["current"];
type Page = SearchReport["pages"][number];
type Observation = {
	host: string;
	path: string;
	overall: Metrics[];
	generativeAi: Metrics[];
};
type Input = z.infer<typeof searchReportInput>;
const countDays = (from: string, to: string) =>
	(Date.parse(to) - Date.parse(from)) / 86400000 + 1;
function combine(rows: Metrics[]): Metrics | null {
	if (!rows.length) return null;
	const sum = (key: "clicks" | "impressions") => {
		let total = 0;
		for (const row of rows) {
			const n = row[key];
			if (n === null || !Number.isSafeInteger(total + n)) return null;
			total += n;
		}
		return total;
	};
	const clicks = sum("clicks"),
		impressions = sum("impressions");
	const ctr =
		clicks !== null && impressions && rows.every((r) => r.ctr !== null)
			? clicks / impressions
			: null;
	const position =
		impressions && rows.every((r) => r.position !== null)
			? rows.reduce((n, r) => n + (r.position ?? 0) * (r.impressions ?? 0), 0) /
				impressions
			: null;
	return { clicks, impressions, ctr, position };
}

function provider(data: SearchDay[], from: string, to: string) {
	const days = countDays(from, to),
		pages = new Map<string, Observation>();
	const summarize = (scope: Scope): Period["overall"] => {
		const rows = data.filter(
			(d) => d.scope === scope && d.day >= from && d.day <= to,
		);
		for (const d of rows) {
			for (const p of d.pages) {
				const key = p.host + p.path;
				const found: Observation = pages.get(key) ?? {
					host: p.host,
					path: p.path,
					overall: [],
					generativeAi: [],
				};
				found[scope].push(p);
				pages.set(key, found);
			}
		}
		const reported = rows.filter((d) => d.coverage === "reported");
		const aggregation = rows[0]?.aggregation ?? null;
		const consistent = rows.every((d) => d.aggregation === aggregation);
		return {
			days,
			reported: reported.length,
			unreported: rows.filter((d) => d.coverage === "unreported").length,
			unavailable: rows.filter((d) => d.coverage === "unavailable").length,
			missing: days - rows.length,
			through: reported.at(-1)?.day ?? null,
			redacted: rows.reduce((n, d) => n + d.redacted, 0),
			capped: rows.some((d) => d.capped),
			aggregation: consistent ? aggregation : null,
			total: consistent
				? combine(reported.flatMap((r) => (r.total ? [r.total] : [])))
				: null,
		};
	};
	return {
		from,
		to,
		pages,
		overall: summarize("overall"),
		generativeAi: summarize("generativeAi"),
	};
}

type Provider = ReturnType<typeof provider>;
type PageMeasures = Omit<
	Page["current"],
	"landings" | "conversions" | "revenue"
>;
function observation(window: Provider, key: string): PageMeasures {
	const data = window.pages.get(key);
	const observations = data?.overall.length ?? 0,
		ai_observations = data?.generativeAi.length ?? 0;
	const overall = combine(data?.overall ?? []),
		generativeAi = combine(data?.generativeAi ?? []);
	const comparable =
		observations === window.overall.days &&
		window.overall.reported === observations;
	const opportunity =
		!comparable ||
		overall?.impressions == null ||
		overall.clicks === null ||
		overall.ctr === null
			? "unknown"
			: overall.impressions < 100
				? "low_volume"
				: overall.clicks * 50 < overall.impressions
					? "low_ctr"
					: "other";
	return {
		overall,
		generativeAi,
		observations,
		ai_observations,
		opportunity,
	};
}
function ordered(
	current: Provider,
	prev: Provider | undefined,
	sort: SearchReport["sort"],
) {
	const all = new Map([...(prev?.pages ?? []), ...current.pages]);
	const qualified = (x: PageMeasures) =>
		x.opportunity === "low_ctr" || x.opportunity === "other";
	const ranked = Array.from(all, ([key, { host, path }]) => {
		const a = observation(current, key),
			b = prev && observation(prev, key);
		const change =
			b &&
			qualified(a) &&
			qualified(b) &&
			a.overall?.clicks != null &&
			b.overall?.clicks != null
				? a.overall.clicks - b.overall.clicks
				: null;
		const score = (a.overall ?? b?.overall)?.impressions ?? 0;
		const rank =
			sort === "gains"
				? change
				: sort === "losses"
					? change === null
						? null
						: -change
					: score;
		const keep =
			sort === "impressions" ||
			(sort === "opportunities"
				? a.opportunity === "low_ctr"
				: rank !== null && rank > 0);
		return {
			key,
			host,
			path,
			rank: rank ?? 0,
			keep,
			current: a,
			previous: b,
			click_change: change,
		};
	}).filter((x) => x.keep);
	return ranked.sort((a, b) => b.rank - a.rank || (a.key < b.key ? -1 : 1));
}

function difference(
	current: Period["overall"],
	previous: Period["overall"],
): Metrics | null {
	if (
		current.reported !== current.days ||
		previous.reported !== previous.days ||
		!current.aggregation ||
		current.aggregation !== previous.aggregation ||
		!current.total ||
		!previous.total
	)
		return null;
	const delta = (key: keyof Metrics) => {
		const a = current.total?.[key],
			b = previous.total?.[key];
		return a == null || b == null ? null : a - b;
	};
	return {
		clicks: delta("clicks"),
		impressions: delta("impressions"),
		ctr: delta("ctr"),
		position: delta("position"),
	};
}
async function binding(pool: pg.Pool, id: string) {
	return locked(pool, id, async (db, s) => {
		if (!s.valid || !s.row || s.row.state !== "connected")
			throw new ScopeError();
		return {
			grant: s.row.connection_id,
			generation: (
				await db.query<{ generation: string }>(
					"select generation from search_runs where site_id=$1 and connection_id=$2",
					[id, s.row.connection_id],
				)
			).rows[0]?.generation,
			revision: s.row.revision,
			stamp: s.stamp,
		};
	});
}
// A sealed digest can wait for budget or retry. Recheck the same local
// grant and retained generation without putting property names in mail.
export async function searchBinding(pool: pg.Pool, id: string) {
	return createHash("sha256")
		.update(JSON.stringify(await binding(pool, id)))
		.digest("hex");
}

// Use the report's returned-day aggregation, coverage and qualifying page
// comparisons. Never request native outcomes or payment evidence for mail.
export async function searchComparison(
	pool: pg.Pool,
	id: string,
	from: string,
	to: string,
) {
	const key = await searchBinding(pool, id);
	const previous = previousSearchDays(from, to);
	const loaded = await loadSearchDays(pool, id, previous.from, to);
	const current = provider(loaded.days, from, to);
	const past = provider(loaded.days, previous.from, previous.to);
	if (key !== (await searchBinding(pool, id))) throw new ScopeError();
	if (
		!difference(current.overall, past.overall) ||
		current.overall.through !== to
	)
		return null;
	return {
		key,
		previous,
		current: current.overall.total,
		past: past.overall.total,
		ai: difference(current.generativeAi, past.generativeAi)
			? current.generativeAi.total
			: null,
		pages: ordered(current, past, "impressions"),
	};
}
async function report(
	pool: pg.Pool,
	store: EventStore,
	id: string,
	input: Input,
	now: Date,
): Promise<SearchReport> {
	const { from, to, touch = "first", sort = "impressions", offset = 0 } = input;
	if (to >= today(now)) throw new ScopeError();
	const prev = input.compare ? previousSearchDays(from, to) : null;
	const before = await binding(pool, id);
	const loaded = await loadSearchDays(pool, id, prev?.from ?? from, to);
	if (loaded.connection_id !== before.grant) throw new ScopeError();
	const current = provider(loaded.days, from, to);
	const past = prev ? provider(loaded.days, prev.from, prev.to) : undefined;
	const ranked = ordered(current, past, sort);
	const labels = ranked.slice(offset, offset + 250);
	if (!store.searchEvidence) throw new QueryBusyError();
	const observed = await store.searchEvidence({
		id,
		labels,
		current: { from, to },
		previous: prev,
		touch,
		now,
	});
	if (!observed) throw new ScopeError(true);
	const a = observed.current,
		b = observed.previous;
	const window = (p: Provider, n: SearchEvidence["current"]) => ({
		...n.bounds,
		overall: p.overall,
		generativeAi: p.generativeAi,
	});
	const pages = labels.map(
		({ host, path, current, previous, click_change }, i) => {
			const live = a.outcomes[i],
				prior = b?.outcomes[i];
			if (!live) throw Error();
			return {
				host,
				path,
				current: { ...current, ...live },
				previous: previous && prior ? { ...previous, ...prior } : null,
				click_change,
			};
		},
	);
	const result: SearchReport = {
		site_id: id,
		mode: observed.mode,
		property: loaded.property,
		zone: PT,
		touch,
		current: window(current, a),
		previous: b && past ? window(past, b) : null,
		pages,
		omitted: ranked.length - pages.length,
		sort,
		offset,
		next_offset:
			ranked.length > offset + pages.length ? offset + pages.length : null,
		changes: past
			? {
					overall: difference(current.overall, past.overall),
					generativeAi: difference(current.generativeAi, past.generativeAi),
				}
			: null,
	};
	const after = await binding(pool, id);
	if (
		before.grant !== after.grant ||
		before.generation !== after.generation ||
		before.revision !== after.revision ||
		before.stamp !== after.stamp
	)
		throw new ScopeError();
	return result;
}

const response = <T extends z.ZodType>(schema: T, description: string) => ({
	description,
	content: { "application/json": { schema } },
	headers: z.object({ "x-request-id": z.string() }),
});
export function mountSearchReport(
	v1: OpenAPIHono<AppEnv>,
	pool: pg.Pool | undefined,
	store: EventStore,
	now: () => Date,
) {
	v1.openapi(
		createRoute({
			method: "post",
			path: "/sites/{id}/query/search-console",
			summary:
				"Compare stored Search Console web results with native Google organic sessions",
			description:
				"Read scope. Choose 1 to 31 completed inclusive Pacific days. Compare adds the immediately preceding equal number of days. Page through 250 exact public host/path pairs at a time with offset. Default order is impressions, using prior rows for absent pages. Sort gains or losses to select positive or negative click changes, opportunities to select low CTR. Returned days only. Below 100 impressions is low volume. CTR below 2% is low on a complete page sample. Click changes require both samples. No terms. No provider request. AI is a subset. Revenue uses first (default) or last attributed touch and live movement dates, with refunds and disputes deducted. No sales in Privacy. Earlier Privacy collectors could classify paid and AI referrals as organic before #447. Unresolved counts include labels outside this page set and attribution gaps.",
			request: {
				params: z.object({ id: z.uuid().toLowerCase() }),
				body: {
					required: true,
					content: { "application/json": { schema: searchReportInput } },
				},
			},
			responses: {
				200: response(searchReportSchema, "Aggregate report."),
				400: response(errorBodySchema, "Invalid query."),
				401: response(errorBodySchema, "Sign in."),
				403: response(errorBodySchema, "Missing permission."),
				404: response(errorBodySchema, "Unknown site."),
				409: response(errorBodySchema, "Unavailable grant or changed scope."),
				503: response(errorBodySchema, "Unavailable."),
				504: response(errorBodySchema, "Query timed out."),
			},
		}),
		async (c) => {
			c.header("cache-control", "private, no-store");
			if (!pool) return sendError(c, "busy");
			try {
				return c.json(
					await report(
						pool,
						store,
						c.req.valid("param").id,
						c.req.valid("json"),
						now(),
					),
					200,
				);
			} catch (error) {
				if (error instanceof ScopeError)
					return error.missing
						? sendError(c, "not_found")
						: sendError(c, "conflict");
				if (error instanceof QueryTimeoutError)
					return sendError(c, "query_timeout");
				if (error instanceof QueryBusyError) return sendError(c, "busy");
				throw error;
			}
		},
	);
}
