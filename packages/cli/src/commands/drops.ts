import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/**
 * The drop counters (#66), clients of `GET /v1/sites/{id}/drops` and
 * `GET /v1/drops`. Ingest answers 202 to everything, and these show what it
 * dropped and why.
 */

type Drops = components["schemas"]["Drops"];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The range options, checked for their shape. The server checks the rest. */
function range(context: CommandContext): { from?: string; to?: string } {
	const out: { from?: string; to?: string } = {};
	for (const name of ["from", "to"] as const) {
		const value = context.values[name];
		if (value === undefined) continue;
		if (typeof value !== "string" || !DAY.test(value)) {
			throw new UsageError(`--${name} must be a day written as YYYY-MM-DD.`);
		}
		out[name] = value;
	}
	return out;
}

/**
 * What the counter says of itself, as lines. Empty when the counts are
 * complete, so a range with no drops can say so only then.
 */
function counterLines(counter: Drops["counter"]): string[] {
	if (counter === null) {
		return [
			"This server keeps no drop counter, so nothing is counted and these numbers say nothing.",
		];
	}
	if (counter.complete) return [];
	return [
		"The counts are incomplete. Some drops could not be written or were lost, so there were more than these numbers show.",
		fields([
			["counter since", counter.since],
			["failing now", counter.failing ? "yes" : "no"],
			["failed writes", String(counter.failed_writes)],
			["last failed", counter.last_failed_at ?? "never"],
			["lost", String(counter.lost)],
		]),
	];
}

function printDrops(context: CommandContext, label: string, drops: Drops) {
	if (context.json) {
		printJson(context.io, drops);
		return;
	}
	context.io.out(
		fields([
			["drops of", label],
			["from", drops.from],
			["to", drops.to],
			["total", String(drops.total)],
		]),
	);
	const blind = counterLines(drops.counter);
	if (blind.length > 0) {
		context.io.out("");
		for (const line of blind) context.io.out(line);
	}
	if (drops.total === 0) {
		if (blind.length === 0) {
			context.io.out("Nothing was dropped in this range.");
		}
		return;
	}
	context.io.out("");
	context.io.out(
		table(
			["REASON", "COUNT"],
			drops.reasons.map((row) => [row.reason, String(row.count)]),
		),
	);
	context.io.out("");
	context.io.out(
		table(
			["DAY", "REASON", "COUNT"],
			drops.days.map((row) => [row.day, row.reason, String(row.count)]),
		),
	);
}

export async function sitesDrops(context: CommandContext): Promise<void> {
	const query = range(context);
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const drops = await answer(
		api.GET("/v1/sites/{id}/drops", {
			params: { path: { id: found.id }, query },
		}),
	);
	printDrops(context, found.site?.slug ?? found.id, drops);
}

export async function installDrops(context: CommandContext): Promise<void> {
	const query = range(context);
	const drops = await answer(
		context.api().GET("/v1/drops", { params: { query } }),
	);
	printDrops(context, "no site", drops);
}
