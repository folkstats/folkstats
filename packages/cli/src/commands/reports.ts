import { type components, validLiveCountries } from "@folkstats/api-client";
import {
	eventNameSchema,
	funnelSlugSchema,
	isUserId,
	MAX_PROPERTY_VALUE_LENGTH,
	privacyValueAllowed,
	propertyKeySchema,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import {
	displayText,
	label,
	nextPage,
	oneOf,
	page,
	range,
	selectedKinds,
	trafficFilters,
	untrusted,
	withText,
	word,
} from "../query-input.js";
import { findSite } from "./sites.js";

type Schema = components["schemas"];
type Metrics = Schema["QueryMetrics"];
type Evidence = Schema["HistoryEvidence"];
type Metric = keyof Metrics;
const show = (ctx: CommandContext) => ctx.values["include-untrusted"] === true;
const numberText = (value: number | null | undefined) =>
	value == null ? "unavailable" : String(value);
function limit(ctx: CommandContext, fallback = 25, max = 100) {
	const value =
		word(ctx, "limit") === undefined ? fallback : page(ctx, "limit", max);
	if (!value) throw new UsageError("--limit must be at least 1.");
	return value;
}
function pagination(ctx: CommandContext) {
	const offset =
		word(ctx, "offset") === undefined ? 0 : page(ctx, "offset", 999);
	const size = limit(ctx);
	if (offset + size > 1000)
		throw new UsageError("--offset and --limit together must be at most 1000.");
	return { limit: size, offset };
}
async function target(ctx: CommandContext) {
	const api = ctx.api();
	const { id } = await findSite(api, ctx.positionals[0] ?? "", "The site");
	return { api, params: { path: { id } } };
}
function traffic(ctx: CommandContext) {
	const history = oneOf(
		word(ctx, "history") ?? "native",
		["native", "imported", "combined"] as const,
		"--history",
	);
	const filters = trafficFilters(ctx);
	for (const [flag, key] of [
		["page-id", "page_id"],
		["link-id", "link_id"],
	] as const) {
		const value = word(ctx, flag);
		if (value === undefined) continue;
		if (!privacyValueAllowed(key, value))
			throw new UsageError("Expected a public page or link code.");
		filters.push({
			dimension: "event_property",
			property_key: key,
			operator: "eq",
			value,
		});
	}
	return { range: range(ctx), filters, history };
}
function checkHistory(mode: Evidence["mode"], history: Evidence | undefined) {
	if ((mode !== "native" || history !== undefined) && history?.mode !== mode)
		throw new Failure(
			"The server did not supply coverage for the requested history mode. Check the server version.",
		);
}
function evidence(history: Evidence | undefined, include: boolean) {
	if (!history) return;
	return { ...history, source: withText(include, history.source) };
}
function showEvidence(
	ctx: CommandContext,
	history: ReturnType<typeof evidence>,
) {
	if (!history) return;
	ctx.io.out(
		fields([
			["history", history.mode],
			["source", displayText(history.source)],
			["cutoff", history.cutoff ?? "none"],
			["API", history.api ?? "none"],
			["revision", history.dataset_id ?? "none"],
		]),
	);
	if ("allocation" in history && history.allocation === "mapped_only")
		ctx.io.out("mapped_only. Only mapped traffic is included.");
	if (history.days.length)
		ctx.io.out(
			table(
				["DAY", "ORIGIN", "REPORT", "COVERAGE", "PRIOR IMPORTS", "REASON"],
				history.days.map((day) => [
					day.date,
					day.origin,
					day.report ?? "",
					day.coverage,
					day.imports ?? "",
					day.reason ?? "",
				]),
			),
		);
	if (history.components.length)
		ctx.io.out(
			table(
				["ORIGIN", "FROM", "TO", "METRICS"],
				history.components.map((part) => [
					part.origin,
					part.from_date,
					part.to_date,
					JSON.stringify(part.metrics),
				]),
			),
		);
	if (history.unsupported.length)
		ctx.io.out(
			table(
				["METRIC", "UNAVAILABLE REASON"],
				history.unsupported.map((entry) => [entry.metric, entry.reason]),
			),
		);
}
function printMetrics(
	ctx: CommandContext,
	data: Schema["TotalsAnswer"] | Schema["TimeSeriesAnswer"],
	metrics: Metric[],
) {
	const { comparison, ...main } = data;
	const goals = ctx.values.conversions === true;
	const project = <T extends { history?: Evidence }>(part: T) => ({
		...part,
		history: evidence(part.history, show(ctx)),
	});
	if (ctx.json)
		return printJson(ctx.io, {
			...project(main),
			...(comparison && { comparison: project(comparison) }),
		});
	for (const block of [main, comparison]) {
		if (!block) continue;
		ctx.io.out(
			fields([
				[
					block === main ? "range" : "comparison",
					`${block.range.from_date} to ${block.range.to_date}`,
				],
			]),
		);
		const points =
			"points" in block
				? block.points
				: [
						{
							label: "Total",
							metrics: block.metrics,
							conversions: block.conversions,
						},
					];
		ctx.io.out(
			table(
				[
					"PERIOD",
					...metrics.map((m) => m.toUpperCase()),
					...(goals ? ["CONVERTED", "RATE"] : []),
				],
				points.map((row) => [
					row.label,
					...metrics.map((metric) => numberText(row.metrics[metric])),
					...(goals
						? [
								numberText(row.conversions?.visitors),
								numberText(row.conversions?.rate),
							]
						: []),
				]),
			),
		);
		showEvidence(ctx, evidence(block.history, show(ctx)));
	}
}
export async function queryLive(ctx: CommandContext) {
	const byCountry = ctx.values.countries === true;
	const kinds =
		word(ctx, "kind") === undefined ? undefined : selectedKinds(ctx).join(",");
	const { api, params } = await target(ctx);
	const data = await answer(
		api.GET("/v1/sites/{id}/query/live", {
			params: {
				...params,
				query: {
					...(byCountry && { countries: "true" as const }),
					...(kinds && { kinds }),
				},
			},
		}),
	);
	if (
		data.site_id !== params.path.id ||
		data.window_seconds !== 300 ||
		!Number.isSafeInteger(data.visitors) ||
		data.visitors < 0 ||
		Date.parse(data.until) - Date.parse(data.since) !== 300000
	)
		throw new Failure("The server did not supply a valid Live count.");
	if (byCountry && !validLiveCountries(data.countries, data.visitors))
		throw new Failure(
			"The Live country breakdown is unavailable or incomplete. Check the server version.",
		);
	const rows = byCountry
		? data.countries?.map(({ country, visitors, recent }) => ({
				country,
				visitors,
				recent,
			}))
		: undefined;
	if (ctx.json)
		return printJson(ctx.io, {
			site_id: data.site_id,
			visitors: data.visitors,
			window_seconds: data.window_seconds,
			since: data.since,
			until: data.until,
			freshness: data.freshness,
			countries: rows,
			...(byCountry && { country_lookup: data.country_lookup }),
		});
	ctx.io.out(
		fields([
			["Visitors in 5 minutes", String(data.visitors)],
			["As of", data.until],
		]),
	);
	if (rows?.length)
		ctx.io.out(
			table(
				["COUNTRY", "VISITORS", "ACTIVE IN LAST 15S"],
				rows.map((row) => [
					row.country ?? "Unknown",
					String(row.visitors),
					String(row.recent),
				]),
			),
		);
}

export async function queryOverview(ctx: CommandContext) {
	const defaults = word(ctx, "link-id")
		? "events"
		: word(ctx, "page-id")
			? "pageviews"
			: "visitors,pageviews,sessions";
	const metrics = (word(ctx, "metrics") ?? defaults)
		.split(",")
		.map((key) =>
			oneOf(
				key,
				[
					"visitors",
					"pageviews",
					"events",
					"sessions",
					"bounce_rate",
					"avg_session_duration",
					"views_per_session",
				] as const,
				"--metrics",
			),
		);
	if (new Set(metrics).size !== metrics.length)
		throw new UsageError("Choose each metric once.");
	if (
		ctx.values.conversions === true &&
		(!metrics.includes("visitors") ||
			["combined", "imported"].includes(word(ctx, "history") ?? ""))
	)
		throw new UsageError("--conversions requires visitors and native data.");
	const body = {
		...traffic(ctx),
		...(ctx.values.conversions === true && { conversions: true }),
		metrics,
		compare: ctx.values.compare === true,
	};
	const raw = word(ctx, "interval");
	const interval =
		raw === undefined
			? undefined
			: oneOf(raw, ["day", "hour"] as const, "--interval");
	const { api, params } = await target(ctx);
	const data =
		interval === undefined
			? await answer(api.POST("/v1/sites/{id}/query/totals", { params, body }))
			: await answer(
					api.POST("/v1/sites/{id}/query/timeseries", {
						params,
						body: { ...body, interval },
					}),
				);
	checkHistory(body.history, data.history);
	if (body.compare || data.comparison)
		checkHistory(body.history, data.comparison?.history);
	printMetrics(ctx, data, metrics);
}

type Dimension = Schema["BreakdownQuery"]["dimension"];
const sourceDims = [
	"channel",
	"source",
	"utm_campaign",
	"referrer_host",
] as const;
const pageDims = ["page_path", "landing_page", "exit_page"] as const;
function trustedName(
	name: string | null,
	declared: boolean | null | undefined,
) {
	return declared === true && eventNameSchema.safeParse(name).success;
}
async function breakdown(ctx: CommandContext, dimension: Dimension) {
	const choices: Metric[] =
		dimension === "event_name"
			? ["events", "visitors"]
			: ["visitors", "pageviews"];
	const metric = word(ctx, "metric");
	const metrics =
		metric === undefined ? choices : [oneOf(metric, choices, "--metric")];
	const details = dimension === "event_name" && ctx.values.details === true;
	const body = {
		...traffic(ctx),
		...pagination(ctx),
		dimension,
		metrics,
		...(details && { event_details: true }),
	};
	if (details && (!show(ctx) || !ctx.json || body.history !== "native"))
		throw new UsageError(
			"--details needs native history, --json and --include-untrusted.",
		);
	const { api, params } = await target(ctx);
	const data = await answer(
		api.POST("/v1/sites/{id}/query/breakdown", { params, body }),
	);
	checkHistory(body.history, data.history);
	const history = evidence(data.history, show(ctx));
	const rows = data.rows.flatMap((raw, index) => {
		const { details: summary, ...rest } = raw;
		const row = {
			...rest,
			rank: body.offset + index + 1,
			...(details &&
				summary && {
					details: {
						actors: summary.actors,
						properties: summary.properties.map((property) => ({
							key: untrusted(property.key),
							count: property.count,
							values: property.values.map((item) => ({
								value: untrusted(item.value),
								count: item.count,
							})),
						})),
					},
				}),
		};
		if (dimension === "event_name") {
			if (row.value === null) return [];
			if (trustedName(row.value, row.declared)) return [row];
			if (!show(ctx)) return [];
		}
		return [{ ...row, value: label(dimension, row.value, show(ctx)) }];
	});
	if (ctx.json) return printJson(ctx.io, { ...data, rows, history });
	if (rows.length)
		ctx.io.out(
			table(
				[
					"RANK",
					dimension.toUpperCase(),
					...metrics.map((m) => m.toUpperCase()),
				],
				rows.map((row) => [
					String(row.rank),
					displayText(row.value),
					...metrics.map((m) => numberText(row.metrics[m])),
				]),
			),
		);
	else
		ctx.io.out(
			history?.unsupported.length
				? "Ranking unavailable."
				: "No visible rows on this page.",
		);
	if (!show(ctx) && dimension !== "channel")
		ctx.io.out(
			"Visitor labels and undeclared events are hidden. Use --include-untrusted to inspect them.",
		);
	if (data.has_more) ctx.io.out(nextPage(body));
	showEvidence(ctx, history);
}
export function querySources(ctx: CommandContext) {
	return breakdown(
		ctx,
		oneOf(word(ctx, "by") ?? "channel", sourceDims, "--by"),
	);
}
export function queryPages(ctx: CommandContext) {
	return breakdown(
		ctx,
		oneOf(word(ctx, "by") ?? "page_path", pageDims, "--by"),
	);
}
export function queryEvents(ctx: CommandContext) {
	return breakdown(ctx, "event_name");
}

const percent = (value: number | null) =>
	value === null ? "unavailable" : `${(100 * value).toFixed(1)}%`;
export async function queryFunnel(ctx: CommandContext) {
	const parsed = funnelSlugSchema.safeParse(ctx.positionals[1]);
	if (!parsed.success) throw new UsageError("Give a valid funnel slug.");
	const raw = word(ctx, "by");
	const dimension =
		raw === undefined
			? undefined
			: oneOf(
					raw,
					[
						...sourceDims,
						"landing_page",
						"exit_page",
						"country",
						"device",
						"browser",
						"os",
					] as const,
					"--by",
				);
	const body = {
		slug: parsed.data,
		range: range(ctx),
		filters: trafficFilters(ctx),
		...pagination(ctx),
		...(dimension && { dimension }),
	};
	const { api, params } = await target(ctx);
	const result = await answer(
		api.POST("/v1/sites/{id}/query/funnel", { params, body }),
	);
	const rows = result.rows.map((row) => ({
		...row,
		value: label(dimension ?? "", row.value, show(ctx)),
	}));
	if (ctx.json) return printJson(ctx.io, { ...result, rows });
	const lines = (group: string, steps: typeof result.steps) =>
		steps.map((step, i) => [
			group,
			String(i + 1),
			String(step.actors),
			percent(step.conversion),
			numberText(step.drop_off),
			numberText(step.median_seconds),
		]);
	ctx.io.out(
		fields([
			["counts", result.counting_unit],
			["overall", percent(result.overall_conversion)],
		]),
	);
	ctx.io.out(
		table(
			["GROUP", "STEP", "REACHED", "CONVERSION", "DROP OFF", "MEDIAN SECONDS"],
			[
				...lines("Total", result.steps),
				...rows.flatMap((row, i) =>
					lines(
						`${String(body.offset + i + 1)} ${displayText(row.value)}`,
						row.steps,
					),
				),
			],
		),
	);
	if (result.has_more) ctx.io.out(nextPage(body));
}

export async function queryVisitors(ctx: CommandContext) {
	const filters: Schema["ActorsQuery"]["filters"] = [];
	if (word(ctx, "kind") !== undefined)
		filters.push({
			dimension: "kind",
			operator: "in",
			values: selectedKinds(ctx),
		});
	const cursor = word(ctx, "cursor");
	const body: Schema["ActorsQuery"] = {
		range: range(ctx),
		limit: limit(ctx),
		filters,
		sort: "last_seen",
		direction: "desc",
		...(cursor && { cursor }),
	};
	const { api, params } = await target(ctx);
	const result = await answer(
		api.POST("/v1/sites/{id}/query/actors", { params, body }),
	);
	// Actor cursors contain the last actor in reversible form. Never
	// disclose the cursor if the operator did not ask for visitor text.
	const next = withText(show(ctx), result.next_cursor);
	const rows = result.rows.map(
		({
			actor,
			type,
			kind,
			first_seen,
			last_seen,
			sessions,
			shared,
			bot_reasons,
			first_source,
		}) => ({
			actor: withText(show(ctx), actor),
			type,
			kind,
			first_seen,
			last_seen,
			sessions,
			shared,
			bot_reasons,
			first_source: first_source && {
				channel: first_source.channel,
				source: withText(show(ctx), first_source.source),
			},
		}),
	);
	if (ctx.json)
		return printJson(ctx.io, {
			...result,
			rows,
			next_cursor: next,
			has_more: result.next_cursor !== null,
		});
	ctx.io.out(
		table(
			[
				"ACTOR",
				"TYPE",
				"KIND",
				"SESSIONS",
				"FIRST SEEN",
				"LAST SEEN",
				"CHANNEL",
				"SOURCE",
				"SHARED",
			],
			rows.map((row) => [
				displayText(row.actor),
				row.type,
				row.kind,
				String(row.sessions),
				row.first_seen,
				row.last_seen,
				row.first_source?.channel ?? "",
				row.first_source ? displayText(row.first_source.source) : "",
				String(row.shared),
			]),
		),
	);
	if (result.next_cursor)
		ctx.io.out(
			fields([
				[
					"next cursor",
					next ? displayText(next) : "hidden, use --include-untrusted",
				],
			]),
		);
}

type Session = Schema["JourneySession"];
type Event = Schema["JourneyStep"] | Schema["JourneyServerEvent"];
function projectEvent(event: Event, include: boolean) {
	const page = "type" in event && event.type === "pageview";
	const declared = !page && trustedName(event.name, event.declared);
	if (!page && !declared && !include) return [];
	const properties = event.properties.flatMap(
		({ key, value, declared: marked }) => {
			if (!propertyKeySchema.safeParse(key).success) return [];
			if (
				typeof value === "string"
					? value.length > MAX_PROPERTY_VALUE_LENGTH
					: typeof value !== "boolean" && !Number.isFinite(value)
			)
				return [];
			const trusted = (page || declared) && marked === true;
			if (!trusted && !include) return [];
			return [
				{
					key: trusted ? key : untrusted(key),
					declared: trusted,
					value: typeof value === "string" ? withText(include, value) : value,
				},
			];
		},
	);
	return [
		{
			...("kind" in event
				? { kind: event.kind, actor_kind: event.actor_kind }
				: { type: event.type }),
			event_id: event.event_id,
			at: event.at,
			name: page ? null : declared ? event.name : withText(include, event.name),
			declared: page ? null : declared,
			path: withText(include, event.path),
			hostname: withText(include, event.hostname),
			properties,
		},
	];
}
function projectSession(session: Session, include: boolean) {
	const {
		kind,
		session_id,
		actor_kind,
		continued,
		started_at,
		ended_at,
		pageviews,
		events,
		channel,
		bot_reasons,
		automation,
		bot_rules_version,
		browser,
		browser_major,
		os,
		os_major,
		device,
		link,
	} = session;
	return {
		kind,
		session_id,
		actor_kind,
		continued,
		started_at,
		ended_at,
		pageviews,
		events,
		channel,
		bot_reasons,
		automation,
		bot_rules_version,
		browser,
		browser_major,
		os,
		os_major,
		device,
		link: link && {
			user: withText(include, link.user),
			proof: link.proof,
			linked_at: link.linked_at,
		},
		source: withText(include, session.source),
		referrer_host: withText(include, session.referrer_host),
		landing_page: withText(include, session.landing_page),
		utm_source: withText(include, session.utm_source),
		utm_medium: withText(include, session.utm_medium),
		utm_term: withText(include, session.utm_term),
		utm_campaign: withText(include, session.utm_campaign),
		utm_content: withText(include, session.utm_content),
		steps: session.steps.flatMap((step) => projectEvent(step, include)),
	};
}
export async function queryJourney(ctx: CommandContext) {
	const actor = ctx.positionals[1] ?? "";
	const isVisitor = /^[0-9a-f]{32}$/.test(actor);
	const type = oneOf(
		word(ctx, "type") ?? (isVisitor ? "visitor" : "user"),
		["visitor", "user"] as const,
		"--type",
	);
	if (type === "visitor" ? !isVisitor : !isUserId(actor))
		throw new UsageError("Give a valid actor ID for --type.");
	const kinds = selectedKinds(ctx);
	const cursor = word(ctx, "cursor");
	const body: Schema["JourneyQuery"] = {
		actor,
		type,
		limit: limit(ctx, 50, 200),
		mode: ctx.values.test === true ? "test" : "live",
		...(cursor && { cursor }),
	};
	const { api, params } = await target(ctx);
	const result = await answer(
		api.POST("/v1/sites/{id}/query/journey", { params, body }),
	);
	const include = show(ctx);
	// The server paginates all kinds together. Advance with its original
	// cursor, even when this page has no items of the requested kind.
	const items = [];
	for (const item of result.items) {
		if (item.kind === "revenue") {
			if (kinds.includes("person")) items.push(item);
			continue;
		}
		if (!kinds.includes(item.actor_kind)) continue;
		if (item.kind === "session") items.push(projectSession(item, include));
		else items.push(...projectEvent(item, include));
	}
	const traits = include
		? result.traits.map((t) => ({
				...t,
				key: untrusted(t.key),
				value: untrusted(t.value),
			}))
		: [];
	const data = {
		...result,
		actor: withText(include, result.actor),
		items,
		traits,
	};
	if (ctx.json) return printJson(ctx.io, data);
	ctx.io.out(
		fields([
			["actor type", data.type],
			["as of", data.as_of],
			["money", data.mode],
		]),
	);
	const lines: string[][] = [];
	// Keep the item label short. The final column is never padded.
	const details = (values: Record<string, unknown>) =>
		Object.entries(values)
			.filter(
				([, value]) => value !== undefined && value !== null && value !== "",
			)
			.map(([key, value]) => `${key} ${JSON.stringify(value)}`)
			.join(", ");
	const eventLine = (entry: ReturnType<typeof projectEvent>[number]) => {
		const name =
			"type" in entry && entry.type === "pageview"
				? "pageview"
				: displayText(entry.name);
		const props = entry.properties.map(
			(p) =>
				`${displayText(p.key)}=${p.value === undefined ? "hidden" : JSON.stringify(p.value)}`,
		);
		lines.push([
			entry.at,
			"type" in entry ? "step" : "server event",
			[name, ...props, details({ path: entry.path, host: entry.hostname })]
				.filter(Boolean)
				.join(" "),
		]);
	};
	for (const item of items) {
		if ("steps" in item) {
			const {
				channel,
				device,
				browser,
				source,
				referrer_host,
				landing_page,
				utm_source,
				utm_campaign,
				utm_medium,
				utm_content,
				utm_term,
			} = item;
			lines.push([
				item.started_at,
				item.continued ? "continued" : "session",
				details({
					kind: item.actor_kind,
					channel,
					device,
					browser,
					pages: item.pageviews,
					events: item.events,
					proof: item.link?.proof,
					user: item.link?.user,
					source,
					referrer_host,
					landing_page,
					utm_source,
					utm_campaign,
					utm_medium,
					utm_content,
					utm_term,
				}),
			]);
			for (const step of item.steps) eventLine(step);
		} else if ("properties" in item) eventLine(item);
		else
			lines.push([
				item.at,
				"money",
				details({
					type: item.type,
					amount_minor: item.amount_minor,
					currency: item.currency,
					state: item.attribution_state,
				}),
			]);
	}
	for (const trait of traits)
		lines.push([
			trait.updated_at,
			"trait",
			`${displayText(trait.key)}=${displayText(trait.value)}`,
		]);
	ctx.io.out(table(["TIME", "ITEM", "DETAIL"], lines));
	if (data.next_cursor) ctx.io.out(fields([["next cursor", data.next_cursor]]));
}
