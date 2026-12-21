import { createHash } from "node:crypto";
import type { components } from "@folkstats/api-client";
import { historicalDestination } from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { loadCredentials } from "../credentials.js";
import { fields, printJson, table } from "../output.js";
import { prepareHistory } from "./bridge.js";
import { object } from "./http.js";
import { options } from "./options.js";
import { readPlausiblePlan } from "./plan.js";
import { count } from "./reports.js";

const reasons = {
	match:
		"Keep this dated result with the approved scope. Recheck after changes.",
	different: "Inspect changed reports and repeat the plan. Do not activate.",
	interrupted: "Resume the same upload and check again.",
	inactive: "Inspect the current selection after rollback or replacement.",
	stale: "Check the destination, cutoff and selected revision. Replan.",
	unsupported: "Check the provider API, goal configuration and report support.",
	incomplete: "Obtain complete evidence for every selected day and report.",
	mapping:
		"Fix missing or conflicting allocations and recheck current declarations.",
	source_unavailable: "Restore provider access and repeat the same check.",
	native_unavailable:
		"Check native-only reporting, access, zone and daily coverage.",
	unavailable:
		"Check the revision, site scope, reporting zone and verification limits.",
	outside_tolerance:
		"Investigate bot policy, session boundaries and blocked collection. Record or file each difference.",
};
export type Reason = keyof typeof reasons;
export type Check = {
	status: string;
	rows?: number;
	slices?: number;
	baseline?: number;
	native?: number;
	tolerance?: number;
};
export type Result = {
	scope: "site" | "mapped" | "parallel";
	from: string;
	to: string;
	reports: Record<string, Check>;
	state?: string;
	decided_on?: string;
};
export function finish(
	context: CommandContext,
	result: Result,
	reason: Reason,
) {
	const ready = reason === "match";
	const action = reasons[reason];
	if (context.json) printJson(context.io, { ...result, reason, action, ready });
	else {
		context.io.out(
			fields([
				["Scope", result.scope],
				["Range", `${result.from} through ${result.to}`],
				["Decision date", result.decided_on ?? "-"],
				["Result", reason],
				["Next", action],
			]),
		);
		if (Object.keys(result.reports).length)
			context.io.out(
				table(
					[
						"Report",
						"Status",
						"Rows",
						"Slices",
						"Baseline",
						"Native",
						"Tolerance",
					],
					Object.entries(result.reports).map(([name, r]) => [
						name,
						r.status,
						...[r.rows, r.slices, r.baseline, r.native, r.tolerance].map((n) =>
							n === undefined ? "-" : String(n),
						),
					]),
				),
			);
	}
	if (!ready) throw new Failure(`Verification did not pass. ${action}`);
}
export function uuid(ctx: CommandContext, name: string) {
	const value = ctx.values[name];
	if (
		typeof value !== "string" ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
			value,
		)
	)
		throw new UsageError(`Supply a lowercase UUID with --${name}.`);
	return value;
}
export function setup(ctx: CommandContext) {
	const id = uuid(ctx, "target-id");
	const p = options(ctx);
	const credentials = loadCredentials(ctx.env, { required: true, key: true });
	if (
		p.base === credentials.url?.origin ||
		credentials.apiKey === p.key ||
		id === p.key
	)
		throw new UsageError(
			"Use separate Plausible and Folkstats origins and credentials.",
		);
	if (p.range === "30d" || !p.zone)
		throw new UsageError("Give both dates and the reporting zone.");
	return {
		...p,
		id,
		api: ctx.api(),
		zone: p.zone,
		from: p.range[0],
		to: p.range[1],
	};
}

// Independent projection of the provider's raw response. Use names on
// the wire, never the importer row builder, metric positions or write
// receipts. The shared reader validates the echo, clock, caps and paging.
const axes: Record<string, string> = {
	"event:page": "page",
	"visit:source": "source",
	"visit:country": "country",
	"visit:device": "device",
	"visit:utm_campaign": "campaign",
	"event:props:url": "destination",
};
function witness(
	groups: Map<string, unknown[][]>,
	query: object,
	response: Record<string, unknown>,
) {
	if (
		!object(query) ||
		!Array.isArray(query.dimensions) ||
		!Array.isArray(query.metrics) ||
		!Array.isArray(response.results)
	)
		return;
	const [time, ...dimensions] = query.dimensions;
	const goal = Array.isArray(query.filters)
		? query.filters[0]?.[2]?.[0]
		: undefined;
	const report = !time
		? "total"
		: dimensions.length
			? dimensions.map((axis) => axes[axis]).join("_")
			: goal
				? "goal"
				: "day";
	const metrics = query.metrics;
	for (const row of response.results) {
		if (
			!object(row) ||
			!Array.isArray(row.metrics) ||
			!Array.isArray(row.dimensions) ||
			!row.dimensions.every((v) => typeof v === "string") ||
			!row.metrics.every(count)
		)
			continue;
		const [date, ...values] = row.dimensions;
		const labels =
			report === "goal"
				? [goal]
				: values.map((v, i) =>
						typeof v === "string" && dimensions[i] === "event:props:url"
							? historicalDestination(v)
							: v || "(none)",
					);
		const key = `${report}/${date ?? null}`;
		const tuples = groups.get(key) ?? [];
		const counts = row.metrics;
		tuples.push([
			labels,
			...["visitors", "visits", "pageviews", "events"].map(
				(m) => counts[metrics.indexOf(m)] ?? null,
			),
		]);
		groups.set(key, tuples);
	}
}

type Evidence = components["schemas"]["HistoricalVerification"];
type Preview = Awaited<ReturnType<typeof readPlausiblePlan>>;
function compare(
	preview: Preview,
	result: Result,
	evidence: Evidence,
	plan: string,
	id: string,
	revision: string,
	groups: Map<string, unknown[][]>,
): Reason {
	const { status: s, slices } = evidence;
	const p = preview.input;
	if (
		s.site_id !== id ||
		s.id !== revision ||
		s.plan !== plan ||
		s.source !== p.source ||
		s.target !== p.target ||
		s.zone !== p.zone ||
		s.from !== p.from ||
		s.to !== p.to ||
		s.cutoff !== p.cutoff ||
		s.matches !== true ||
		s.api !== preview.summary.api
	)
		return "stale";
	if (s.state === "staging") return "interrupted";
	if (s.state === "inactive") return "inactive";
	if (
		(s.state !== "ready" && s.state !== "active") ||
		(s.active_id === s.id) !== (s.state === "active")
	)
		return "stale";
	result.state = s.state;
	if (
		!Array.isArray(slices) ||
		slices.length > 5000 ||
		!count(s.expected) ||
		s.expected > 20000 ||
		s.stored !== s.expected
	)
		return "incomplete";
	let reason: Reason = "match";
	const actual = new Map<string, Evidence["slices"][number]>();
	for (const slice of slices) {
		if (
			typeof slice.report !== "string" ||
			!(slice.day === null || typeof slice.day === "string")
		)
			return "different";
		const key = `${slice.report}/${slice.day}`;
		if (actual.has(key)) return "different";
		actual.set(key, slice);
	}
	const allocation = preview.summary.mapping;
	if (
		evidence.mapping_valid !== true ||
		(result.scope === "mapped" && !allocation) ||
		(allocation &&
			[allocation.pages, allocation.links].some((counts) =>
				Object.entries(counts).some(([k, n]) => k !== "mapped" && n > 0),
			))
	)
		return "mapping";
	const rows = new Map<
		string,
		Map<string, { page_id?: string; link_id?: string }>
	>();
	const shapes = new Map<string, Check>();
	for (const report of Object.values(preview.reports)) {
		const name = report.shape;
		const entry = shapes.get(name) ?? {
			status: "unchecked",
			rows: 0,
			slices: 0,
		};
		shapes.set(name, entry);
		entry.rows = (entry.rows ?? 0) + report.rows.length;
		if (report.status !== "complete") {
			entry.status = report.status;
			reason = ["unsupported", "unverified_goal", "missing"].includes(
				report.status,
			)
				? "unsupported"
				: reason === "unsupported"
					? reason
					: "incomplete";
		}
		for (const row of report.rows) {
			const key = `${name}/${row.day}`;
			const one =
				rows.get(key) ??
				new Map<string, { page_id?: string; link_id?: string }>();
			const values = [
				row.labels,
				row.visitors,
				"visits" in row ? row.visits : null,
				"pageviews" in row ? row.pageviews : null,
				"events" in row ? row.events : null,
			];
			one.set(JSON.stringify(values), row);
			rows.set(key, one);
		}
	}
	result.reports = Object.fromEntries(shapes);
	if (reason !== "match") return reason;
	if (shapes.size < 12 || rows.size !== groups.size) return "incomplete";
	for (const [key, tuples] of groups) {
		const report = key.split("/")[0] ?? "";
		const entry = shapes.get(report);
		if (!entry) return "different";
		entry.slices = (entry.slices ?? 0) + 1;
		const slice = actual.get(key);
		actual.delete(key);
		const lookup = rows.get(key);
		if (
			!lookup ||
			lookup.size !== tuples.length ||
			!slice ||
			slice.coverage !== "complete" ||
			slice.imports !== (p.imports ? "included" : "excluded") ||
			slice.rows !== tuples.length ||
			slice.expected !== tuples.length
		) {
			entry.status = "different";
			reason = "different";
			continue;
		}
		const tuplesWithIds: string[] = [];
		for (const raw of tuples) {
			const row = lookup.get(JSON.stringify(raw));
			if (!row) {
				entry.status = "different";
				reason = "different";
				break;
			}
			tuplesWithIds.push(
				JSON.stringify([...raw, row.page_id ?? null, row.link_id ?? null]),
			);
		}
		const digest = createHash("sha256")
			.update(`[${tuplesWithIds.sort().join(",")}]`)
			.digest("hex");
		if (entry.status === "unchecked") entry.status = "match";
		if (digest !== slice.digest) {
			entry.status = "different";
			reason = "different";
		}
	}
	if (actual.size || preview.summary.fingerprint !== plan) return "different";
	const prepared = prepareHistory(preview, plan);
	if (
		s.manifest_hash !== prepared.manifestHash ||
		s.expected !== prepared.expected ||
		slices.length !== prepared.manifest.slices.length
	)
		return "different";
	return reason;
}

export async function verify(ctx: CommandContext) {
	const revision = uuid(ctx, "import-id");
	const plan = ctx.values.plan;
	if (typeof plan !== "string" || !/^[0-9a-f]{64}$/.test(plan))
		throw new UsageError("Supply the approved fingerprint with --plan.");
	const { id, api, from, to } = setup(ctx);
	const result: Result = {
		scope: ctx.values.mapping ? "mapped" : "site",
		from,
		to,
		reports: {},
	};
	const groups = new Map<string, unknown[][]>();
	const preview = await readPlausiblePlan(ctx, (q, data) =>
		witness(groups, q, data),
	);
	if (!preview.summary.fingerprint) {
		return finish(
			ctx,
			result,
			preview.summary.status === "unsupported"
				? "unsupported"
				: preview.summary.status === "zone_mismatch"
					? "stale"
					: "source_unavailable",
		);
	}
	let reason: Reason;
	try {
		const evidence = await answer(
			api.GET("/v1/sites/{id}/history/{import_id}/verify", {
				params: { path: { id, import_id: revision } },
			}),
		);
		reason = compare(preview, result, evidence, plan, id, revision, groups);
	} catch {
		reason = "unavailable";
	}
	finish(ctx, result, reason);
}
