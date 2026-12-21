import type { Funnel } from "./funnel.js";
import {
	privacyNameAllowed,
	privacyPathAllowed,
	privacyValueAllowed,
} from "./privacy.js";
import type { TrackingPlanInput } from "./tracking-plan.js";

/** A config preview without a plan can verify only the public formats.
 * Both server writes and report reads must supply the current plan. */
export function privacyFunnelAllowed(
	funnel: Pick<Funnel, "steps">,
	plan?: TrackingPlanInput,
): boolean {
	return funnel.steps.every((step) => {
		let properties = plan?.page_properties;
		if ("event" in step) {
			if (!privacyNameAllowed(step.event)) return false;
			if (plan && !Object.hasOwn(plan.events ?? {}, step.event)) return false;
			properties = plan?.events?.[step.event]?.properties;
		} else {
			const path = step.path.endsWith("/*")
				? step.path.slice(0, -1)
				: step.path;
			if (!privacyPathAllowed(path)) return false;
		}
		return (step.filters ?? []).every(
			({ key, value }) =>
				("event" in step || key === "page_id") &&
				privacyValueAllowed(key, value) &&
				(!plan || properties?.[key]?.type === "string"),
		);
	});
}
