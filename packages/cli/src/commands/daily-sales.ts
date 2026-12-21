import { dailyRows } from "@folkstats/api-client";
import { parseDailySales } from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

export async function salesSend(ctx: CommandContext) {
	const id = ctx.positionals[0] ?? "";
	if (
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
	)
		throw new UsageError("Supply the site's UUID.");
	const body = parseDailySales(await ctx.input());
	if (!body)
		throw new UsageError(
			"Expected one daily sales summary on standard input, at most 1024 bytes.",
		);
	const data = await answer(
		ctx
			.api()
			.PUT("/v1/sites/{id}/daily-sales", { params: { path: { id } }, body }),
	);
	if (ctx.json) return printJson(ctx.io, data);
	ctx.io.out(fields([["outcome", data.outcome]]));
}
function period({ values: { range, from, to } }: CommandContext) {
	if (from === undefined && to === undefined) {
		if (range === undefined) return { preset: "30d" as const };
		if (
			range === "today" ||
			range === "yesterday" ||
			range === "7d" ||
			range === "30d" ||
			range === "90d"
		)
			return { preset: range } as const;
	} else if (
		range === undefined &&
		typeof from === "string" &&
		typeof to === "string" &&
		/^\d{4}-\d{2}-\d{2}$/.test(from) &&
		/^\d{4}-\d{2}-\d{2}$/.test(to)
	)
		return { from, to };
	throw new UsageError(
		"Choose --range today|yesterday|7d|30d|90d or both --from and --to in YYYY-MM-DD.",
	);
}
export async function salesShow(ctx: CommandContext) {
	const query = period(ctx);
	const api = ctx.api();
	const { id } = await findSite(api, ctx.positionals[0] ?? "", "The site");
	const report = await answer(
		api.GET("/v1/sites/{id}/daily-sales", { params: { path: { id }, query } }),
	);
	if (ctx.json) return printJson(ctx.io, report);
	ctx.io.out(
		fields([
			["supplied by the site", `${report.from} to ${report.to}`],
			["time zone", report.time_zone],
			["open days", String(report.open_days)],
		]),
	);
	if (!report.currencies.length) ctx.io.out("No days reported.");
	for (const c of report.currencies) {
		ctx.io.out(
			fields([
				[
					c.currency,
					`${c.reported_days} of ${report.days} ${report.days === 1 ? "day" : "days"} reported`,
				],
				["minor unit digits", String(c.minor_unit_digits)],
			]),
		);
		const cells = (v: typeof c | (typeof c.rows)[number]) =>
			[v.sales, v.refunds, v.gross_minor, v.refunded_minor, v.net_minor].map(
				(n) => (n === null ? "Unavailable" : String(n)),
			);
		ctx.io.out(
			table(
				[
					"DAY",
					"REVISION",
					"SALES",
					"REFUNDS",
					"GROSS MINOR",
					"REFUNDED MINOR",
					"NET MINOR",
				],
				[
					...dailyRows(report, c).map(({ day, row, revision, gap }) => [
						day,
						revision?.toString() ?? "",
						...(row ? cells(row) : [gap ?? "", "", "", "", ""]),
					]),
					["Reported", "", ...cells(c)],
				],
			),
		);
	}
}
