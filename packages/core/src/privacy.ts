import { type HistoryLabel, isHistoryLabel } from "./history.js";
import type { PlanProperties, TrackingPlanInput } from "./tracking-plan.js";

// These are public resource labels. A site must assign one code per
// resource. No format check can tell what an operator associates with it.
const personal =
	/(?:^|[_-])(?:user|visitor|session|account|customer|identify|email|phone|address|ip|token|password|secret|mmk|mmis|whsec)(?:[_-]|$)/i;
export function privacyNameAllowed(name: string): boolean {
	return (
		/^[a-z][a-z0-9_-]{0,47}$/i.test(name) &&
		!personal.test(name) &&
		!/[0-9]{8}|[a-f0-9]{16}/i.test(name)
	);
}

export function privacyValueAllowed(key: string, value: unknown): boolean {
	if (typeof value !== "string") return false;
	if (key === "link_type") return value === "primary" || value === "secondary";
	if (key !== "page_id" && key !== "link_id") return false;
	return (
		value.startsWith(key === "page_id" ? "p_" : "l_") &&
		/^[pl]_[A-Za-z0-9]{1,15}$/.test(value) &&
		privacyNameAllowed(value)
	);
}

function allowed(properties: PlanProperties | undefined, page: boolean) {
	return Object.entries(properties ?? {}).every(
		([key, field]) =>
			field.type === "string" &&
			(key === "page_id" ||
				(!page && (key === "link_id" || key === "link_type"))),
	);
}

/** The same independent limit applies to a plan even when strict is off. */
export function privacyPlanAllowed(plan: TrackingPlanInput): boolean {
	return (
		allowed(plan.page_properties, true) &&
		Object.entries(plan.events ?? {}).every(
			([name, event]) =>
				privacyNameAllowed(name) && allowed(event.properties, false),
		)
	);
}

// A path can occur as the entire page label or inside a destination,
// source or other provider label. Match a whole directory at any depth.
const privateDirectory =
	/(?:^|\/)(?:users?|profiles?-by-id|sessions?|visitors?|accounts?|customers?|tokens?|reset|invite|auth)\//i;

export function privacyHistoryLabelAllowed(
	kind: HistoryLabel,
	value: string,
): boolean {
	return isHistoryLabel(kind, value) && !privateDirectory.test(value);
}

export function privacyPathAllowed(value: string): boolean {
	return privacyHistoryLabelAllowed("page", value);
}
