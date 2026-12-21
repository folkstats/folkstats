import {
	type Funnel,
	privacyFunnelAllowed,
	privacyHistoryLabelAllowed,
	privacyNameAllowed,
	privacyPathAllowed,
	privacyValueAllowed,
} from "@folkstats/core";
import { CHANNELS } from "../sources/channels.js";
import type { BreakdownQuery } from "../store/event-store.js";
import type { Site } from "../store/site-store.js";
import type { TrackingPlanStore } from "../store/tracking-plan-store.js";
import { isActorKind, type QueryFilter } from "./definitions.js";

type Label = (value: string) => boolean;
const all: Label = () => true;

/** A filter can reveal the same information as listing the values. Check
 * both against the current declaration and the independent public format.
 * A null result refuses the request, including an empty forbidden group. */
export async function allowedLabels(
	site: Site,
	plans: Pick<TrackingPlanStore, "get">,
	filters: QueryFilter[],
	group?: BreakdownQuery["dimension"],
	property?: string | null,
	funnel?: Funnel,
): Promise<Label | null> {
	if (site.settings.analytics_mode === "extended") return all;
	const needsPlan = (d?: string) =>
		d === "event_property" || d === "event_name";
	const plan =
		funnel || needsPlan(group) || filters.some((f) => needsPlan(f.dimension))
			? await plans.get(site.id)
			: null;
	if (funnel && (!plan || !privacyFunnelAllowed(funnel, plan))) return null;
	function check(
		d: BreakdownQuery["dimension"],
		key?: string | null,
	): Label | null {
		switch (d) {
			case "kind":
				return isActorKind;
			case "channel":
				return (value) => CHANNELS.some((name) => name === value);
			case "source":
				return (value) => privacyHistoryLabelAllowed("source", value);
			case "country":
				return (value) =>
					value === "unknown" || privacyHistoryLabelAllowed("country", value);
			case "browser":
			case "os":
			case "device":
				return (value) => privacyHistoryLabelAllowed("device", value);
			case "page_path":
			case "landing_page":
			case "exit_page":
				return (value) => privacyPathAllowed(value);
			case "event_name":
				return (value) =>
					!!plan &&
					privacyNameAllowed(value) &&
					Object.hasOwn(plan.events, value);
			case "event_property": {
				if (!plan || !key || !["page_id", "link_id", "link_type"].includes(key))
					return null;
				const declared =
					(key === "page_id" && plan.page_properties[key]?.type === "string") ||
					Object.values(plan.events).some(
						(e) => e.properties[key]?.type === "string",
					);
				return declared ? (value) => privacyValueAllowed(key, value) : null;
			}
			default:
				return null;
		}
	}
	for (const { dimension, propertyKey, operator, values } of filters) {
		const safe = check(dimension, propertyKey);
		if (
			!safe ||
			(operator !== "eq" && operator !== "in") ||
			!values.every(safe)
		)
			return null;
	}
	return group ? check(group, property) : all;
}
