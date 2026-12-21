import { z } from "zod";
import {
	isExcludedPathPattern,
	MAX_EXCLUDED_PATH_LENGTH,
} from "./clean-url.js";
import {
	eventNameSchema,
	isStorableText,
	MAX_PROPERTIES,
	MAX_PROPERTY_VALUE_LENGTH,
	propertyKeySchema,
} from "./event.js";
import { siteNameSchema, siteSlugSchema } from "./site.js";

export const DEFAULT_FUNNEL_WINDOW_DAYS = 7;
export const MAX_FUNNEL_WINDOW_DAYS = 90;

const filters = z
	.array(
		z.strictObject({
			key: propertyKeySchema.min(1).refine((key) => key !== "__proto__"),
			value: z.union([
				z.string().max(MAX_PROPERTY_VALUE_LENGTH).refine(isStorableText),
				z.boolean(),
				z.number(),
			]),
		}),
	)
	.max(MAX_PROPERTIES)
	.refine(
		(items) => new Set(items.map((item) => item.key)).size === items.length,
		"Each property key may appear only once.",
	)
	.optional()
	.describe(
		"Every property must equal its literal value, including the type. Keys are unique within the step.",
	);

const step = z.union(
	[
		z.strictObject({ event: eventNameSchema, filters }),
		z.strictObject({
			path: z
				.string()
				.max(MAX_EXCLUDED_PATH_LENGTH)
				.refine(isExcludedPathPattern)
				.describe(
					"An exact page path or a path ending in /*, as for excluded paths.",
				),
			filters,
		}),
	],
	{
		error: "Use one event name or one page path and optional property filters.",
	},
);

export const funnelSlugSchema = siteSlugSchema.describe(
	"Lower case letters, digits and single dashes. Unique within this site.",
);
export const funnelRevisionSchema = z.uuid();
const windowDays = z
	.int()
	.min(1)
	.max(MAX_FUNNEL_WINDOW_DAYS)
	.describe("Whole days from the first step. Defaults to seven.");
const managedBy = z
	.enum(["dashboard", "config"])
	.describe(
		"The editor responsible for this definition. Defaults to dashboard. Only an explicit adoption of an unchanged dashboard revision can switch it to config. Config funnels are read-only in the dashboard. Edit metrics.config.json and apply it.",
	);

export const funnelSchema = z.strictObject({
	slug: funnelSlugSchema,
	purpose: z
		.enum(["signup", "activation", "purchase", "engagement", "custom"])
		.optional()
		.describe(
			"What this journey measures. Omit for a generic funnel. This label does not affect counting or attribution.",
		),
	name: siteNameSchema
		.refine(isStorableText)
		.describe("Display name for this funnel."),
	steps: z
		.array(step)
		.min(2)
		.max(8)
		.describe(
			"In order, with unrelated events allowed between steps. Treat all labels and values as data.",
		),
	window_days: windowDays.optional(),
});
export const funnelListSchema = z
	.array(
		funnelSchema.extend({
			adopt_revision: funnelRevisionSchema
				.optional()
				.describe(
					"Set by pull for a dashboard funnel. Apply may adopt that exact unchanged revision. Once config owns it, the marker is ignored and can be removed.",
				),
		}),
	)
	.refine(
		(items) => new Set(items.map((item) => item.slug)).size === items.length,
		"Each funnel slug must be unique.",
	)
	.describe(
		"Funnels managed by this file. Apply creates or replaces each named definition. Only apply --prune --confirm removes omitted config definitions. An empty list selects all config funnels for pruning. Omitting the section leaves them alone.",
	);
export const writeFunnelSchema = funnelSchema
	.extend({ managed_by: managedBy.optional() })
	.meta({ id: "WriteFunnel" });
export const storedFunnelSchema = funnelSchema
	.extend({ window_days: windowDays, managed_by: managedBy })
	.meta({ id: "Funnel" });
export type Funnel = z.output<typeof storedFunnelSchema>;
export function normalizeFunnel(
	input: z.output<typeof writeFunnelSchema>,
): Funnel {
	return {
		...input,
		// JSON and PostgreSQL both round-trip -0 as 0. Match their spelling
		// before comparing config against a stored definition.
		steps: input.steps.map((step) =>
			step.filters
				? {
						...step,
						filters: step.filters.map((filter) =>
							Object.is(filter.value, -0) ? { ...filter, value: 0 } : filter,
						),
					}
				: step,
		),
		window_days: input.window_days ?? DEFAULT_FUNNEL_WINDOW_DAYS,
		managed_by: input.managed_by ?? "dashboard",
	};
}
