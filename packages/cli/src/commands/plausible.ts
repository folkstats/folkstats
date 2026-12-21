import { isTimeZone } from "@folkstats/core";
import { Failure } from "../client.js";
import type { CommandContext } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { reader } from "../plausible/http.js";
import { options, outbound } from "../plausible/options.js";
import { readPlausiblePlan } from "../plausible/plan.js";
import {
	catalogue,
	combinations,
	probes,
	type Report,
	unknown,
} from "../plausible/reports.js";

export { parallel } from "../plausible/parallel.js";
export { verify } from "../plausible/verify.js";

async function inspect(context: CommandContext) {
	const { base, site, zone, goals, range, key } = options(context);
	const { read, stopped } = reader(base, key, context.provider);
	const { v2, legacy } = probes(read, site, range);
	const probe = await v2();
	const daily = probe.missing ? await legacy() : probe.report;
	const ok = daily.status === "readable" || daily.status === "empty";
	const api = ok ? (probe.missing ? "v1" : "v2") : null;
	const reports: Record<string, Report> = { day: daily, history: unknown() };
	for (const name of Object.keys(combinations)) reports[name] = unknown();
	reports.outbound = unknown();
	const summary = {
		site,
		api,
		status: daily.status,
		range,
		time_zone: zone ?? null,
		zone_source: zone ? "operator" : null,
		earliest: null as string | null,
		sampling: "unknown",
		site_lookup: "unobservable",
		goal_catalogue: "unobservable",
		catalogue_complete: false,
		reports,
	};
	if (!ok) return summary;
	const identity = await read(`/api/v1/sites/${encodeURIComponent(site)}`);
	if ("problem" in identity) summary.site_lookup = identity.problem;
	else if (identity.data.domain === site) {
		summary.site_lookup = "readable";
		const observed = identity.data.timezone;
		if (typeof observed === "string" && isTimeZone(observed)) {
			summary.time_zone = observed;
			summary.zone_source = "provider";
		}
	} else {
		summary.status = "unobservable";
		return summary;
	}
	const list = await catalogue(read, site);
	summary.goal_catalogue = list.status;
	summary.catalogue_complete = list.complete;
	if (api === "v2") {
		const first = await v2([], undefined, true);
		reports.history = first.report;
		summary.earliest = first.first ?? null;
		for (const [name, dimensions] of Object.entries(combinations)) {
			reports[name] = (await v2(dimensions)).report;
		}
	}
	for (const [i, name] of [outbound, ...goals].entries()) {
		const configured = list.configured(name);
		const report =
			configured === false
				? unknown("missing")
				: api === "v2"
					? (await v2(i === 0 ? ["event:page", "event:props:url"] : [], name))
							.report
					: unknown();
		reports[i === 0 ? "outbound" : `goal_${i}`] = { ...report, configured };
	}
	summary.status = stopped() ?? daily.status;
	return summary;
}

export async function inspectPlausible(context: CommandContext) {
	const result = await inspect(context);
	if (context.json) printJson(context.io, result);
	else {
		context.io.out(
			fields([
				["Source site", result.site],
				["Stats API", result.api ?? "unknown"],
				["Daily probe", result.reports.day?.status ?? "unknown"],
				["Status", result.status],
				[
					"Range",
					typeof result.range === "string"
						? result.range
						: result.range.join(" to "),
				],
				["Site lookup", result.site_lookup],
				[
					"Reporting zone",
					result.time_zone
						? `${result.time_zone} (${result.zone_source})`
						: "unknown",
				],
				["Earliest observed day", result.earliest ?? "unknown"],
				["Sampling", result.sampling],
				[
					"Goal catalogue",
					result.goal_catalogue +
						(result.catalogue_complete ? " (complete)" : " (incomplete)"),
				],
			]),
		);
		context.io.out(
			table(
				["Report", "Status", "Imports", "Warning", "Configured"],
				Object.entries(result.reports).map(([name, value]) => [
					name,
					value.status,
					value.imports,
					value.warning ? "yes" : "-",
					value.configured === undefined
						? "-"
						: value.configured === null
							? "unknown"
							: value.configured
								? "yes"
								: "no",
				]),
			),
		);
	}
	if (result.status !== "readable" && result.status !== "empty")
		throw new Failure("Plausible inspection could not finish.");
}

export async function planPlausible(context: CommandContext) {
	const { summary } = await readPlausiblePlan(context);
	if (context.json) printJson(context.io, summary);
	else {
		context.io.out(
			fields([
				["Status", summary.status],
				["Stats API", summary.api ?? "unknown"],
				["Sampling", summary.sampling],
				["Requests", String(summary.requests)],
				["Mixed goal days omitted", String(summary.mixed_goal_days)],
				[
					"Estimated repeat reads",
					String(summary.estimated_reads ?? "unknown"),
				],
				["Plan fingerprint", summary.fingerprint ?? "unavailable"],
			]),
		);
		context.io.out(
			table(
				["Report", "Status", "Rows", "Missing days"],
				Object.entries(summary.reports).map(([name, r]) => [
					name,
					r.status,
					String(r.rows),
					String(r.missing_days),
				]),
			),
		);
	}
	if (!context.json && summary.mapping)
		context.io.out(
			table(
				["Mapped report rows", "Reason", "Rows"],
				Object.entries(summary.mapping).flatMap(([name, reasons]) =>
					Object.entries(reasons).map(([reason, n]) => [
						name,
						reason,
						String(n),
					]),
				),
			),
		);
	if (!summary.fingerprint)
		throw new Failure("Plausible planning could not finish.");
}
