import type { components } from "@folkstats/api-client";
import { POLAR_API_VERSION, polarResolvedSchema } from "@folkstats/core";
import { Failure } from "./client.js";

type Connection = components["schemas"]["PolarConnection"];
type Mode = "test" | "live";
const events = [
	"order.paid",
	"order.refunded",
	"refund.created",
	"refund.updated",
];
// Print only the public connection fields. Never include a revision, request
// body or provider response, even if a future API has additional properties.
export function polarSummary(raw: Connection, id: string) {
	const invalid = new Failure(
		"Unexpected Polar connection details. Check the Folkstats server and site.",
	);
	if (
		raw.site_id !== id ||
		raw.api_version !== POLAR_API_VERSION ||
		raw.event_types.length !== events.length ||
		!events.every((event) => raw.event_types.includes(event))
	)
		throw invalid;
	const settings = polarResolvedSchema.nullable().safeParse(raw.settings);
	if (!settings.success) throw invalid;
	function health(mode: Mode) {
		const {
			webhook_url,
			secret_held,
			secret_opens,
			last_verified_at,
			last_problem,
			last_problem_at,
			last_result,
		} = raw[mode];
		if (webhook_url !== null) {
			let url: URL;
			try {
				url = new URL(webhook_url);
			} catch {
				throw invalid;
			}
			if (
				webhook_url !== `${url.origin}/v1/integrations/polar/${id}/${mode}` ||
				url.protocol !== "https:"
			)
				throw invalid;
		}
		if (
			typeof secret_held !== "boolean" ||
			typeof secret_opens !== "boolean" ||
			(last_result !== null &&
				![
					"recorded",
					"duplicate",
					"ignored",
					"foreign",
					"unsupported",
					"pending",
				].includes(last_result)) ||
			(last_problem !== null &&
				last_problem !== "pending" &&
				last_problem !== "unsupported") ||
			(last_problem === null) !== (last_problem_at === null) ||
			[last_verified_at, last_problem_at].some(
				(at) =>
					at !== null &&
					(typeof at !== "string" ||
						!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(at) ||
						!Number.isFinite(Date.parse(at))),
			)
		)
			throw invalid;
		return {
			webhook_url,
			secret_held,
			secret_opens,
			last_verified_at,
			last_problem,
			last_problem_at,
			last_result,
		};
	}
	return {
		site_id: id,
		settings: settings.data,
		api_version: POLAR_API_VERSION,
		event_types: events,
		test: health("test"),
		live: health("live"),
	};
}
