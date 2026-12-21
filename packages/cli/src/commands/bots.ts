import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/**
 * The counts of declared bots (#57), a client of `GET /v1/sites/{id}/bots`.
 * A bot's name comes from the server's rules file. A path was written by
 * whoever sent the request, and is printed through `table`, which escapes
 * every string from the server.
 */

type Bots = components["schemas"]["Bots"];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = /^[0-9]{1,4}$/;

function query(context: CommandContext): {
	from?: string;
	to?: string;
	bot?: string;
	limit?: string;
} {
	const out: { from?: string; to?: string; bot?: string; limit?: string } = {};
	for (const name of ["from", "to"] as const) {
		const value = context.values[name];
		if (value === undefined) continue;
		if (typeof value !== "string" || !DAY.test(value)) {
			throw new UsageError(`--${name} must be a day written as YYYY-MM-DD.`);
		}
		out[name] = value;
	}
	const bot = context.values.bot;
	if (typeof bot === "string") out.bot = bot;
	const limit = context.values.limit;
	if (limit !== undefined) {
		if (typeof limit !== "string" || !LIMIT.test(limit)) {
			throw new UsageError("--limit must be a whole number.");
		}
		out.limit = limit;
	}
	return out;
}

function counterLines(counter: Bots["counter"]): string[] {
	if (counter === null) {
		return [
			"This server keeps no bot counter, so nothing is counted and these numbers say nothing.",
		];
	}
	if (counter.complete) return [];
	return [
		"The counts are incomplete. Some could not be written or were lost, so there were more than these numbers show.",
		fields([
			["counter since", counter.since],
			["failing now", counter.failing ? "yes" : "no"],
			["failed writes", String(counter.failed_writes)],
			["last failed", counter.last_failed_at ?? "never"],
			["lost", String(counter.lost)],
		]),
	];
}

/** A path starts with a slash, so the other row cannot be mistaken for one. */
const pathText = (path: string | null) => (path === null ? "(other)" : path);

export async function sitesBots(context: CommandContext): Promise<void> {
	const params = query(context);
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const bots = await answer(
		api.GET("/v1/sites/{id}/bots", {
			params: { path: { id: found.id }, query: params },
		}),
	);
	if (context.json) {
		printJson(context.io, bots);
		return;
	}
	context.io.out(
		fields([
			["bots of", found.site?.slug ?? found.id],
			["from", bots.from],
			["to", bots.to],
			["setting", bots.declared_bots],
			["rules version", String(bots.rules_version)],
			["total", String(bots.total)],
		]),
	);
	if (bots.declared_bots === "drop") {
		context.io.out("");
		context.io.out(
			"This site drops declared bots, so new ones are counted as declared_bot in sites drops and not here.",
		);
	}
	const blind = counterLines(bots.counter);
	if (blind.length > 0) {
		context.io.out("");
		for (const line of blind) context.io.out(line);
	}
	if (bots.total === 0) {
		if (blind.length === 0) {
			context.io.out("No declared bot was counted in this range.");
		}
		return;
	}
	context.io.out("");
	context.io.out(
		table(
			["BOT", "GROUP", "COUNT"],
			bots.bots.map((row) => [row.bot, row.group ?? "-", String(row.count)]),
		),
	);
	context.io.out("");
	context.io.out(
		table(
			["BOT", "PATH", "COUNT"],
			bots.paths.map((row) => [row.bot, pathText(row.path), String(row.count)]),
		),
	);
	if (!bots.paths_complete) {
		context.io.out("");
		context.io.out(
			"More paths were counted than are shown. Use --limit or --bot to see more.",
		);
	}
}
