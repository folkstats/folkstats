import {
	previousSearchDays,
	type SearchReport,
	searchReportInput,
	searchReportSchema,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { printJson, table, text } from "../output.js";
import { displayText, withText } from "../query-input.js";
import { findSite } from "./sites.js";

type Window = SearchReport["current"];
type Row = SearchReport["pages"][number]["current"];
type Metrics = Row["overall"];
const n = (x: number | null) => (x === null ? "?" : String(x));
const totals = (x: Metrics) =>
	x === null
		? "?"
		: [
				n(x.clicks),
				n(x.impressions),
				x.ctr === null ? "?" : `${(100 * x.ctr).toFixed(2)}%`,
				x.position?.toFixed(2) ?? "?",
			].join(" / ");
function summary(label: string, period: Window) {
	const { native } = period;
	const rows = [
		label +
			" " +
			period.from +
			" to " +
			period.to +
			" PT [" +
			period.start +
			", " +
			period.end +
			")",
	];
	for (const [name, x] of [
		["Google web", period.overall],
		["AI subset", period.generativeAi],
	] as const) {
		rows.push(
			name +
				" " +
				(x.aggregation ?? "unknown") +
				" " +
				totals(x.total) +
				" | through " +
				(x.through ?? "?") +
				" | " +
				x.reported +
				"/" +
				x.days +
				" days, " +
				x.unreported +
				" unreported, " +
				x.unavailable +
				" unavailable, " +
				x.missing +
				" missing, " +
				x.redacted +
				" hidden" +
				(x.capped ? ", capped" : ""),
		);
	}
	rows.push(
		"Native " +
			native.coverage +
			" | first retained pageview " +
			(native.first_event ?? "?") +
			" | " +
			(native.conversion_declared
				? "conversion declared"
				: "no conversion declared") +
			" | unresolved sessions " +
			n(native.unresolved_sessions) +
			" | revenue " +
			native.revenue +
			" | unresolved movements " +
			n(native.unresolved_movements),
	);
	return rows.join("\n");
}
function cells(label: string, row: Row, change: number | null) {
	const money =
		row.revenue
			?.map(
				(m) =>
					m.currency +
					" " +
					n(m.net_minor) +
					" (digits " +
					m.minor_unit_digits +
					")",
			)
			.join(", ") ?? "?";
	return [
		label,
		totals(row.overall),
		String(row.observations),
		totals(row.generativeAi),
		String(row.ai_observations),
		n(change),
		row.opportunity,
		n(row.landings),
		n(row.conversions),
		money,
	];
}
export async function querySearchConsole(ctx: CommandContext) {
	const { from, to, compare, touch } = ctx.values;
	const parsed = searchReportInput.safeParse({
		from,
		to,
		compare: compare === true,
		touch: touch ?? "first",
		sort: ctx.values.sort ?? "impressions",
		offset:
			ctx.values.offset === undefined
				? 0
				: typeof ctx.values.offset === "string" &&
						/^\d+$/.test(ctx.values.offset)
					? Number(ctx.values.offset)
					: -1,
	});
	if (!parsed.success)
		throw new UsageError(
			"Choose 1 to 31 Pacific dates with --from and --to and first or last for --touch.",
		);
	const api = ctx.api();
	const { id } = await findSite(api, ctx.positionals[0] ?? "", "site");
	const reply = searchReportSchema.safeParse(
		await answer(
			api.POST("/v1/sites/{id}/query/search-console", {
				params: { path: { id } },
				body: parsed.data,
			}),
		),
	);
	const data = reply.data;
	const expected = previousSearchDays(parsed.data.from, parsed.data.to);
	if (
		!data ||
		data.site_id !== id ||
		data.current.from !== from ||
		data.current.to !== to ||
		data.touch !== parsed.data.touch ||
		data.offset !== parsed.data.offset ||
		data.sort !== parsed.data.sort ||
		(data.previous &&
			(data.previous.from !== expected.from ||
				data.previous.to !== expected.to)) ||
		Boolean(data.changes) !== parsed.data.compare ||
		Boolean(data.previous) !== parsed.data.compare
	)
		throw new Failure("Unexpected search report.");
	const show = ctx.values["include-untrusted"] === true;
	const property = withText(show, data.property);
	const pages = data.pages.map((p) => ({
		...p,
		host: withText(show, p.host),
		path: withText(show, p.path),
	}));
	if (ctx.json) return printJson(ctx.io, { ...data, property, pages });
	const labels = pages.flatMap((p, i) => {
		const label = show
			? `${displayText(p.host)} ${displayText(p.path)}`
			: `Page ${data.offset + i + 1}`;
		return [
			cells(label, p.current, p.click_change),
			...(p.previous ? [cells("Previous", p.previous, null)] : []),
		];
	});
	ctx.io.out(
		text(
			[
				"Google Search Console " +
					displayText(property) +
					" | " +
					data.mode +
					" | " +
					data.touch +
					" touch",
				"Clicks / impressions / CTR / position. ? means unavailable. AI is a subset.",
				summary("Current", data.current),
				"Ranking " +
					data.sort +
					" | next offset " +
					(data.next_offset ?? "none"),
				...(data.changes
					? [
							"Overall change " +
								totals(data.changes.overall) +
								" | AI subset change " +
								totals(data.changes.generativeAi) +
								" (CTR change in percentage points)",
						]
					: []),
				...(data.previous ? [summary("Previous", data.previous)] : []),
				"Landings and converted sessions are classified as Google organic. Net is live minor units on movement dates including refunds.",
				...(data.mode === "privacy"
					? [
							"Before the #447 upgrade, Privacy may have counted paid or AI traffic as organic.",
						]
					: []),
				"Low CTR is below 2% with 100+ impressions. Changes need 100+ in each full sample. Omitted pages " +
					data.omitted +
					".",
				...(!show
					? ["Use --include-untrusted to inspect public labels as data."]
					: []),
			].join("\n"),
		),
	);
	ctx.io.out(
		table(
			[
				"PAGE",
				"WEB",
				"DAYS",
				"AI",
				"DAYS",
				"CLICK CHANGE",
				"SIGNAL",
				"LANDINGS",
				"CONVERTED",
				"NET",
			],
			labels,
		),
	);
}
