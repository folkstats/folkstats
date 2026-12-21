import { statementSchema } from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { printJson, text } from "../output.js";
import { polarComparison } from "../polar-provider.js";
import { automatic, compare, connectionFor } from "../stripe/compare.js";
import { findSite } from "./sites.js";

function day(value: unknown) {
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
		const ms = Date.parse(`${value}T00:00:00Z`);
		if (ms >= Date.UTC(2000, 0) && new Date(ms).toISOString().startsWith(value))
			return ms;
	}
	throw new UsageError("Supply both UTC dates as YYYY-MM-DD.");
}
function interval(context: CommandContext, now: number) {
	const { since, until, from, to } = context.values;
	if (since !== undefined || until !== undefined) {
		const period = statementSchema.shape.since.safeParse(since);
		const end = statementSchema.shape.until.safeParse(until);
		if (
			from !== undefined ||
			to !== undefined ||
			!period.success ||
			!end.success ||
			Date.parse(period.data) >= Date.parse(end.data) ||
			Date.parse(end.data) > now
		)
			throw new UsageError(
				"Supply --since and --until as ordered UTC timestamps through now, without dates.",
			);
		return { since: period.data, until: end.data };
	}
	const start = day(from),
		last = day(to);
	if (start > last || last >= now)
		throw new UsageError("Choose dates in order through today.");
	return {
		since: new Date(start).toISOString(),
		until: new Date(Math.min(last + 86400000, now)).toISOString(),
	};
}
async function request(context: CommandContext) {
	const { statement, from, to, mode, provider } = context.values;
	if (provider !== undefined && provider !== "stripe" && provider !== "polar")
		throw new UsageError("Choose --provider stripe or polar.");
	const ref = context.positionals[0] ?? "";
	if (statement) {
		if (
			[mode, from, to, context.values.since, context.values.until].some(
				(v) => v !== undefined,
			)
		)
			throw new UsageError("The statement sets the mode and dates.");
		const raw = await context.input();
		let value: unknown;
		try {
			if (Buffer.byteLength(raw) <= 2097152) value = JSON.parse(raw);
		} catch {
			throw new UsageError("Supply a JSON statement on standard input.");
		}
		const result = statementSchema.safeParse(value);
		if (!result.success || result.data.source !== "statement")
			throw new UsageError(
				"Supply a complete normalized statement of at most 2 MiB.",
			);
		if (
			provider !== undefined &&
			provider !== (result.data.provider ?? "stripe")
		)
			throw new UsageError("The provider differs from the statement.");
		const api = context.api();
		if ((await findSite(api, ref, "The site")).id !== result.data.site_id)
			throw new UsageError("The statement names a different site.");
		const body = result.data;
		const report = await compare(api, body);
		if (
			(report.provider ?? "stripe") !== (body.provider ?? "stripe") ||
			report.site_id !== body.site_id ||
			report.source !== body.source ||
			report.mode !== body.mode ||
			report.since !== body.since ||
			report.until !== body.until
		)
			throw new Failure(
				"Folkstats returned a comparison for a different scope.",
			);
		return report;
	}
	if (mode !== "test" && mode !== "live")
		throw new UsageError("Choose --mode test or live.");
	const now = Date.now();
	const period = interval(context, now);
	const api = context.api();
	const { site, id } = await findSite(api, ref, "The site");
	const target =
		site ??
		(await answer(api.GET("/v1/sites/{id}", { params: { path: { id } } })));
	if (provider === "polar")
		return polarComparison(context, api, target, mode, period);
	return automatic(
		context,
		api,
		target,
		await connectionFor(api, id),
		mode,
		period,
		now,
	);
}
export async function reconcile(context: CommandContext) {
	const report = await request(context);
	if (context.json) printJson(context.io, report);
	else {
		const out = (line: string) => context.io.out(text(line));
		out(
			`${report.mode} ${report.since} to ${report.until} (exclusive) — ${report.status}`,
		);
		if (report.status === "blind") out(String(report.reason));
		else {
			out(
				`Declared source ${report.source}. Provider / stored / difference in original minor units excluding tax`,
			);
			for (const row of report.currencies)
				out(
					`${row.currency} ${row.provider_minor} / ${row.stored_minor} / ${row.difference_minor}`,
				);
			out(
				`${report.missing_locally.length} missing locally, ${report.missing_upstream.length} missing upstream, ${report.mismatched.length} changed. Use --json for movement details.`,
			);
		}
	}
	if (report.status !== "match")
		throw new Failure(
			"Reconciliation found a difference or could not compare.",
		);
}
