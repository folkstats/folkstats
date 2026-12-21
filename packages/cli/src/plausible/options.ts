import { isTimeZone } from "@folkstats/core";
import { type CommandContext, UsageError } from "../command.js";
import { day } from "./reports.js";

function origin(base: unknown) {
	if (typeof base === "string" && /^https?:\/\/[^/?#@\\\s]+\/?$/.test(base)) {
		try {
			const url = new URL(base);
			if (
				url.protocol === "https:" ||
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
			)
				return url.origin;
		} catch {
			// Parsing errors may quote credentials.
		}
	}
	throw new UsageError(
		"Supply --base with a Plausible HTTPS origin or a loopback test origin.",
	);
}
export function options({
	values,
	env,
}: Pick<CommandContext, "values" | "env">) {
	const base = origin(values.base);
	const { site, from, to, "time-zone": zone } = values;
	if (
		typeof site !== "string" ||
		site.length > 253 ||
		!site
			.split(".")
			.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
	)
		throw new UsageError("Supply --site with the configured source domain.");
	if (zone !== undefined && (typeof zone !== "string" || !isTimeZone(zone)))
		throw new UsageError("Use an IANA reporting zone for --time-zone.");
	let range: "30d" | [string, string] = "30d";
	if (from !== undefined || to !== undefined) {
		if (
			!day(from) ||
			!day(to) ||
			from > to ||
			Date.parse(to) - Date.parse(from) >= 366 * 86400000
		)
			throw new UsageError(
				"Give both --from and --to in order for up to 366 calendar days.",
			);
		range = [from, to];
	}
	const goals = Array.isArray(values.goal) ? values.goal.map(String) : [];
	if (
		goals.length > 5 ||
		goals.some(
			(goal) => !goal.trim() || goal.length > 256 || /\p{Cc}/u.test(goal),
		)
	)
		throw new UsageError(
			"Give up to five goal display names of 1 to 256 characters without controls.",
		);
	const key = env.PLAUSIBLE_API_KEY;
	if (!key || !/^[!-~]+$/.test(key))
		throw new UsageError("Set PLAUSIBLE_API_KEY in the environment.");
	if ([base, site, zone, ...goals].some((value) => value?.includes(key)))
		throw new UsageError("Provider access belongs in the environment only.");
	return { base, site, zone, goals, range, key };
}

export const outbound = "Outbound Link: Click";
