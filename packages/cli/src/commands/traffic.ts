import type { components } from "@folkstats/api-client";
import { MAX_USER_ID_LENGTH } from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { fields, printJson, table } from "../output.js";
import { findSite } from "./sites.js";

/**
 * The traffic rules of a site and what each counted (#114), a client of
 * `GET /v1/sites/{id}/traffic-rules`. The rules are the operator's own and
 * are written with `apply` or `PATCH /v1/sites/{id}`. Every string from the
 * server is printed through `fields` or `table`, which escape it.
 */

type TrafficRules = components["schemas"]["TrafficRules"];
type Rule = TrafficRules["rules"][number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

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

/** What a rule matches on, and the value it matches. */
function matcher(rule: Rule): [string, string] {
	if (rule.user_agent !== undefined) return ["user_agent", rule.user_agent];
	if (rule.address !== undefined) return ["address", rule.address];
	if (rule.server_marker !== undefined)
		return ["server_marker", rule.server_marker];
	if (rule.marker !== undefined) return ["marker", rule.marker];
	return ["-", "-"];
}

/** A share as a percent with one decimal, or a dash with nothing to measure. */
const percent = (share: number | null) =>
	share === null ? "-" : `${(share * 100).toFixed(1)}%`;

function counterLines(counter: TrafficRules["counter"]): string[] {
	if (counter === null) {
		return [
			"This server keeps no traffic counter, so nothing is counted and these numbers say nothing.",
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

export async function trafficRules(context: CommandContext): Promise<void> {
	const params = range(context);
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const traffic = await answer(
		api.GET("/v1/sites/{id}/traffic-rules", {
			params: { path: { id: found.id }, query: params },
		}),
	);
	if (context.json) {
		printJson(context.io, traffic);
		return;
	}
	context.io.out(
		fields([
			["traffic rules of", found.site?.slug ?? found.id],
			["from", traffic.from],
			["to", traffic.to],
			["total", String(traffic.total)],
			["stored events", String(traffic.stored_events)],
			["all rules", percent(traffic.total_share)],
		]),
	);
	if (
		traffic.rules.some(
			(rule) => rule.action !== "internal" || rule.server_marker !== undefined,
		)
	)
		context.io.out(
			"Counts and shares cover only internal browser traffic. Query by kind for stored visits and server events.",
		);
	if (traffic.total > 0) {
		context.io.out("");
		context.io.out(
			"The marker and a user agent are public, so these counts include whatever anyone chose to send with them. What an internal rule matched is not stored and cannot be brought back.",
		);
	}
	const most = [...traffic.rules, ...traffic.retired].some(
		(row) => row.share !== null && row.share > 0.5,
	);
	if (most) {
		context.io.out("");
		context.io.out(
			"A rule took more than half of the site's browser events in this range. Check that it names only your own traffic.",
		);
	} else if (traffic.total_share !== null && traffic.total_share > 0.5) {
		context.io.out("");
		context.io.out(
			"The rules together took more than half of the site's browser events in this range. Check that they name only your own traffic.",
		);
	}
	const blind = counterLines(traffic.counter);
	if (blind.length > 0) {
		context.io.out("");
		for (const line of blind) context.io.out(line);
	}
	context.io.out("");
	if (traffic.rules.length === 0) {
		context.io.out(
			"This site has no traffic rules. Add them under traffic.rules in metrics.config.json and run apply.",
		);
	} else {
		context.io.out(
			table(
				["RULE", "MATCHES ON", "VALUE", "ACTION", "COUNT", "SHARE"],
				traffic.rules.map((rule) => [
					rule.name,
					...matcher(rule),
					rule.action,
					String(rule.count),
					percent(rule.share),
				]),
			),
		);
	}
	if (traffic.retired.length > 0) {
		context.io.out("");
		context.io.out(
			"Counted in this range under names that no rule of the site holds now.",
		);
		context.io.out(
			table(
				["RULE", "COUNT", "SHARE"],
				traffic.retired.map((row) => [
					row.rule,
					String(row.count),
					percent(row.share),
				]),
			),
		);
	}
}

/** One actor in the body, even for the read. User ids can contain slashes. */
export async function trafficOverride(context: CommandContext) {
	const { user, visitor, kind, clear, confirm } = context.values;
	if ((user === undefined) === (visitor === undefined))
		throw new UsageError("Choose --user or --visitor.");
	const target =
		typeof user === "string"
			? { type: "user" as const, actor: user }
			: { type: "visitor" as const, actor: String(visitor) };
	if (
		target.type === "visitor"
			? !/^[a-f0-9]{32}$/.test(target.actor)
			: !target.actor.length ||
				target.actor.length > MAX_USER_ID_LENGTH ||
				/[\p{Cc}\p{Cs}]/u.test(target.actor)
	)
		throw new UsageError(
			"Supply a valid user id or 32 lower case hex digits for a visitor.",
		);
	if (kind !== undefined && kind !== "bot" && kind !== "person")
		throw new UsageError("Choose --kind person or bot.");
	if (clear && kind !== undefined)
		throw new UsageError("Choose --kind or --clear.");
	if (!!clear !== !!confirm)
		throw new UsageError(
			"Use --clear and --confirm together to clear a decision.",
		);
	const api = context.api();
	const { id } = await findSite(api, context.positionals[0] ?? "", "The site");
	const params = { path: { id } };
	const path = "/v1/sites/{id}/traffic-override";
	const reply = clear
		? await answer(api.DELETE(path, { params, body: target }))
		: kind
			? await answer(api.PUT(path, { params, body: { ...target, kind } }))
			: await answer(api.POST(path, { params, body: target }));
	if (context.json) {
		printJson(context.io, reply);
		return;
	}
	const decision = reply.override;
	if (!decision) {
		context.io.out(
			"No override. Each session uses its underlying classification.",
		);
		return;
	}
	context.io.out(
		fields([
			["kind", decision.kind],
			["set by", decision.key_id ?? decision.by],
			["set at", decision.at],
		]),
	);
}
