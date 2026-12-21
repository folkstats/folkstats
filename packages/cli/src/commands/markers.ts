import {
	createMarkerSchema,
	deliverMarkerSchema,
	editMarkerSchema,
	funnelSlugSchema,
	markerRevision,
	type SiteMarker,
	siteMarkerSchema,
} from "@folkstats/core";
import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { oneOf, TOUCHES, trafficFilters, word } from "../query-input.js";

function uuid(value: string | undefined) {
	if (!value || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value))
		throw new UsageError(
			"Supply the site UUID and, for updates and deletes, the marker UUID.",
		);
	return value;
}
function revision(ctx: CommandContext) {
	const text = ctx.values.revision;
	if (
		typeof text !== "string" ||
		!/^\d+$/.test(text) ||
		!markerRevision.safeParse(Number(text)).success
	)
		throw new UsageError("Give the current revision as a positive integer.");
	return Number(text);
}
function input(ctx: CommandContext) {
	const { label, time, source, category } = ctx.values;
	return { label, occurred_at: time, category, source };
}
function project(row: SiteMarker, show = false) {
	const parsed = siteMarkerSchema.safeParse(row);
	if (!parsed.success) throw new Failure("Unexpected marker metadata.");
	const { label, ...safe } = parsed.data;
	return show ? { ...safe, label } : safe;
}
function rows(ctx: CommandContext, items: SiteMarker[], show = false) {
	if (!items.length) {
		ctx.io.out("No site changes.");
		return;
	}
	ctx.io.out(
		table(
			[
				"ID",
				"UTC",
				"DAY",
				"CATEGORY",
				"SOURCE",
				"ORIGIN",
				"REVISION",
				...(show ? ["UNTRUSTED LABEL"] : []),
			],
			items.map((row) => [
				row.id,
				row.occurred_at,
				row.day,
				row.category,
				row.source,
				row.automatic ? "automation" : "manual",
				String(row.revision),
				...(show ? [row.label] : []),
			]),
		),
	);
}
function saved(ctx: CommandContext, marker: SiteMarker) {
	const safe = project(marker);
	if (ctx.json) return printJson(ctx.io, { marker: safe });
	rows(ctx, [marker]);
}

export async function markersList(ctx: CommandContext) {
	const id = uuid(ctx.positionals[0]);
	const { from, to, limit, cursor } = ctx.values;
	if (
		typeof from !== "string" ||
		typeof to !== "string" ||
		!/^\d{4}-\d\d-\d\d$/.test(from) ||
		!/^\d{4}-\d\d-\d\d$/.test(to) ||
		to < from ||
		(limit !== undefined &&
			(typeof limit !== "string" || !/^(?:[1-9][0-9]?|100)$/.test(limit))) ||
		(cursor !== undefined &&
			(typeof cursor !== "string" ||
				!/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(cursor)))
	)
		throw new UsageError(
			"Supply --from and --to in YYYY-MM-DD, an optional limit of 1–100 and an optional cursor from a previous page.",
		);
	const query = {
		from,
		to,
		...(limit ? { limit } : {}),
		...(cursor ? { cursor } : {}),
	};
	const data = await answer(
		ctx
			.api()
			.GET("/v1/sites/{id}/markers", { params: { path: { id }, query } }),
	);
	const show = ctx.values["include-untrusted"] === true;
	if (
		data.site_id.toLowerCase() !== id.toLowerCase() ||
		data.from !== from ||
		data.to !== to
	)
		throw new Failure("The marker page is for a different site or range.");
	const markers = data.markers.map((row) => project(row, show));
	if (ctx.json)
		return printJson(ctx.io, {
			site_id: id,
			time_zone: data.time_zone,
			from,
			to,
			markers,
			next_cursor: data.next_cursor,
		});
	ctx.io.out(
		fields([
			["zone", data.time_zone],
			["range", `${from} to ${to}`],
		]),
	);
	rows(ctx, data.markers, show);
	if (data.next_cursor) ctx.io.out(fields([["next cursor", data.next_cursor]]));
}

export async function markersDeliver(ctx: CommandContext) {
	// Never look up a site by slug here. A pipeline has no read permission.
	const id = uuid(ctx.positionals[0]);
	const { reference, environment, status } = ctx.values;
	const parsed = deliverMarkerSchema.safeParse({
		...input(ctx),
		category: "deployment",
		reference,
		environment,
		status,
	});
	if (!parsed.success)
		throw new UsageError(
			"Supply a public label, timestamp, stable reference, --status success and --environment production.",
		);
	const { result } = await answer(
		ctx.api().POST("/v1/sites/{id}/markers/deliver", {
			params: { path: { id } },
			body: parsed.data,
		}),
	);
	if (result !== "created" && result !== "replayed")
		throw new Failure("Unexpected delivery receipt.");
	if (ctx.json) return printJson(ctx.io, { result });
	ctx.io.out(result);
}
export async function markersCreate(ctx: CommandContext) {
	const id = uuid(ctx.positionals[0]);
	const parsed = createMarkerSchema.safeParse({
		...input(ctx),
		reference: ctx.values.reference,
	});
	if (!parsed.success)
		throw new UsageError(
			"Supply a public label, timestamp and category. Check source and reference.",
		);
	saved(
		ctx,
		(
			await answer(
				ctx.api().POST("/v1/sites/{id}/markers", {
					params: { path: { id } },
					body: parsed.data,
				}),
			)
		).marker,
	);
}
function target(ctx: CommandContext) {
	return { id: uuid(ctx.positionals[0]), marker: uuid(ctx.positionals[1]) };
}
export async function markersUpdate(ctx: CommandContext) {
	const path = target(ctx);
	const parsed = editMarkerSchema.safeParse({
		...input(ctx),
		revision: revision(ctx),
	});
	if (!parsed.success)
		throw new UsageError(
			"Supply a public label, timestamp and category. Check source.",
		);
	saved(
		ctx,
		(
			await answer(
				ctx.api().PUT("/v1/sites/{id}/markers/{marker}", {
					params: { path },
					body: parsed.data,
				}),
			)
		).marker,
	);
}
export async function markersDelete(ctx: CommandContext) {
	const path = target(ctx),
		query = { revision: String(revision(ctx)) };
	const response = await ctx
		.api()
		.DELETE("/v1/sites/{id}/markers/{marker}", { params: { path, query } });
	if (response.response.status !== 204) {
		await answer(Promise.resolve(response));
		throw new Failure("Expected an empty marker deletion receipt.");
	}
	if (ctx.json) return printJson(ctx.io, { removed: true });
	ctx.io.out("Removed the marker.");
}

export async function markersCompare(ctx: CommandContext) {
	const { id, marker } = target(ctx);
	const current = revision(ctx);
	const selected = ctx.values.revenue === true;
	if (!selected && (ctx.values.test || ctx.values.touch !== undefined))
		throw new UsageError("Use --revenue with --test or --touch.");
	const history = word(ctx, "history"),
		funnel = word(ctx, "funnel");
	if (funnel !== undefined && !funnelSlugSchema.safeParse(funnel).success)
		throw new UsageError("Give a saved funnel slug.");
	const filters = trafficFilters(ctx);
	const body = {
		marker_id: marker,
		revision: current,
		filters,
		...(funnel ? { funnel } : {}),
		...(history === undefined
			? {}
			: {
					history: oneOf(
						history,
						["native", "imported", "combined"] as const,
						"--history",
					),
				}),
		...(selected
			? {
					revenue: {
						mode: ctx.values.test ? ("test" as const) : ("live" as const),
						touch: oneOf(word(ctx, "touch") ?? "first", TOUCHES, "--touch"),
					},
				}
			: {}),
	};
	const data = await answer(
		ctx.api().POST("/v1/sites/{id}/query/marker-comparison", {
			params: { path: { id } },
			body,
		}),
	);
	if (
		data.site_id.toLowerCase() !== id.toLowerCase() ||
		data.marker_id.toLowerCase() !== marker.toLowerCase() ||
		data.revision !== current
	)
		throw new Failure("The comparison is for another site or revision.");
	if (ctx.json) return printJson(ctx.io, data);
	ctx.io.out(
		`Seven full days per side in ${data.time_zone}. Excluded ${data.day}. A difference cannot establish cause.`,
	);
	ctx.io.out(
		`Other changes: ${data.overlaps}. Coverage: ${data.history}. Available on ${data.available_on}.`,
	);
	if (data.warnings.length) ctx.io.out("Cautions: " + data.warnings.join(", "));
	const pct = (n: number | null) =>
		n === null ? "—" : Number((n * 100).toFixed(4)) + "%";
	const pp = (n: number | null) => (n === null ? "—" : n + " pp");
	if (data.revenue)
		ctx.io.out(
			`${data.revenue.mode} money, ${data.revenue.touch} touch. Net in minor units. Customer credit may come from older visits.`,
		);
	for (const p of [data.before, data.after]) {
		ctx.io.out(`${p.from_date} to ${p.to_date}`);
		ctx.io.out(
			fields([
				["Visitors", String(p.visitors ?? "—")],
				["Converted", String(p.converted ?? "—")],
				["Conversion rate", pct(p.conversion_rate)],
				["Empty days", p.empty_days.join(", ") || "—"],
				["Missing days", p.missing_days.join(", ") || "—"],
				["Imported days", p.imported_days.join(", ") || "—"],
			]),
		);
		if (p.funnel)
			ctx.io.out(
				`Funnel (${data.counting_unit}): ${p.funnel.finished} of ${p.funnel.entered}, ${pct(p.funnel.rate)}`,
			);
		if (p.revenue) {
			ctx.io.out(
				`Purchases: ${p.revenue.purchases}. New customers: ${p.revenue.new_customers}, ${pct(p.revenue.customer_rate)} of visitors.`,
			);
			for (const c of p.revenue.currencies)
				ctx.io.out(`Net ${c.currency} ${c.net_minor}`);
		}
	}
	const change = data.changes_pp;
	ctx.io.out(
		`Change in rates: conversion ${pp(change.conversion)}, funnel ${pp(change.funnel)}, customers ${pp(change.customer)}. A dash means unavailable.`,
	);
}
