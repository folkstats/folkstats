import { z } from "zod";
import { eventNameSchema, MAX_PROPERTIES, propertyKeySchema } from "./event.js";

/**
 * The tracking plan (#192). A site's plan declares every custom event it
 * sends, with a description, and the properties of each event and of page
 * views, with a type and a description. In strict mode ingest drops an event
 * the plan does not declare and removes a property it does not declare, or
 * whose value has another type, and counts each by reason.
 *
 * The plan is written by the operator, in `metrics.config.json` or through
 * `PUT /v1/sites/{id}/tracking-plan`. Nothing a visitor sends ever reaches
 * it. An event name follows the rules of a name at ingest and a property key
 * the rules of a key, from `event.ts`, so a name the plan holds is one ingest
 * can receive.
 *
 * Events and properties are objects keyed by name, so each name is declared
 * once.
 */

export const PROPERTY_TYPES = ["string", "number", "boolean"] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

/** The most events a plan declares. */
export const MAX_PLAN_EVENTS = 500;
/** The longest description of an event or a property. */
export const MAX_PLAN_DESCRIPTION_LENGTH = 500;

/** The type of a property value as it arrives at ingest. */
export function propertyTypeOf(value: string | number | boolean): PropertyType {
	if (typeof value === "string") return "string";
	if (typeof value === "number") return "number";
	return "boolean";
}

const descriptionSchema = z
	.string()
	.min(1, "A description must not be empty.")
	.max(
		MAX_PLAN_DESCRIPTION_LENGTH,
		`A description must be at most ${MAX_PLAN_DESCRIPTION_LENGTH} characters.`,
	)
	// A control character would reach pages, emails and the command line.
	.refine(
		(value) => !/\p{Cc}/u.test(value),
		"A description must not hold a control character, a line break included.",
	)
	.describe(
		`What it means, in a plain sentence for the people and agents who read the plan. Required. 1 to ${MAX_PLAN_DESCRIPTION_LENGTH} characters with no control character. Shown as text, never as HTML.`,
	);

export const planPropertySchema = z
	.object({
		type: z
			.enum(PROPERTY_TYPES, {
				error: "A type is string, number or boolean.",
			})
			.describe(
				"The type of the value: string, number or boolean. In strict mode a value of another type is removed from the event and counted as property_type.",
			),
		description: descriptionSchema,
	})
	.strict()
	.describe("One declared property.");

const PROPERTY_KEY_RULE =
	"A property key is at most 64 characters, with no NUL and no unpaired surrogate, as at ingest.";
const EVENT_NAME_RULE =
	"An event name is 1 to 120 characters with no control character, as at ingest.";

// Zod records skip this own key. Refuse the submitted map before parsing
// so a whole-plan replacement cannot silently lose a declaration (#241).
const reservedKey = "__proto__";
function checkPlanKeys(value: unknown, ctx: z.RefinementCtx) {
	if (
		value !== null &&
		typeof value === "object" &&
		Object.hasOwn(value, reservedKey)
	) {
		ctx.addIssue({
			code: "custom",
			message: "This declaration uses a reserved key.",
		});
	}
	return value;
}

/** A map of property keys to their declarations, as many as an event may carry. */
export const planPropertiesSchema = z
	.preprocess(
		checkPlanKeys,
		z.record(
			propertyKeySchema.meta({ not: { const: reservedKey } }),
			planPropertySchema,
			{
				error: (issue) =>
					issue.code === "invalid_key" ? PROPERTY_KEY_RULE : undefined,
			},
		),
	)
	.refine(
		(value) => Object.keys(value).length <= MAX_PROPERTIES,
		`At most ${MAX_PROPERTIES} properties are declared here, as many as one event may carry.`,
	)
	// The count is a refinement, which a JSON Schema cannot hold, so it is said again.
	.meta({ maxProperties: MAX_PROPERTIES })
	.describe(
		`Properties keyed by their key, at most ${MAX_PROPERTIES}, as many as one event may carry. A key follows the rules of a property key at ingest.`,
	);

export const planEventSchema = z
	.object({
		description: descriptionSchema,
		conversion: z
			.boolean()
			.optional()
			.describe(
				"Count visitors with this event in a qualifying session as converted on Overview. Defaults to false.",
			),
		properties: planPropertiesSchema
			.optional()
			.describe(
				`The event's properties, keyed by their key, at most ${MAX_PROPERTIES}. Left out, the event declares none. In strict mode a property the event does not declare is removed and counted as undeclared_property.`,
			),
	})
	.strict()
	.describe("One declared event.");

export const planEventsSchema = z
	.preprocess(
		checkPlanKeys,
		z.record(
			eventNameSchema.meta({ not: { const: reservedKey } }),
			planEventSchema,
			{
				error: (issue) =>
					issue.code === "invalid_key" ? EVENT_NAME_RULE : undefined,
			},
		),
	)
	.refine(
		(value) => Object.keys(value).length <= MAX_PLAN_EVENTS,
		`A plan declares at most ${MAX_PLAN_EVENTS} events.`,
	)
	.meta({ maxProperties: MAX_PLAN_EVENTS })
	.describe(
		`The custom events, keyed by name, at most ${MAX_PLAN_EVENTS}. A name follows the rules of an event name at ingest. In strict mode an event the plan does not declare is dropped and counted as undeclared_event. Left out, the plan declares none.`,
	);

/**
 * The plan's two parts. Each is optional and empty when left out, because a
 * plan is always replaced whole.
 */
export const trackingPlanShape = {
	page_properties: planPropertiesSchema
		.optional()
		.describe(
			`The properties a page view may carry, keyed by their key, at most ${MAX_PROPERTIES}. A page view is always declared. In strict mode a property it does not declare is removed and counted as undeclared_property. Left out, page views declare none.`,
		),
	events: planEventsSchema.optional(),
};

export type PlanProperty = z.output<typeof planPropertySchema>;
export type PlanProperties = Record<string, PlanProperty>;

/** A plan with both parts filled in, as the API answers it. */
export interface TrackingPlan {
	page_properties: PlanProperties;
	events: Record<
		string,
		{ description: string; conversion?: boolean; properties: PlanProperties }
	>;
}

/** A plan as written, with its parts optional. */
export interface TrackingPlanInput {
	page_properties?: PlanProperties | undefined;
	events?:
		| Record<
				string,
				{
					description: string;
					conversion?: boolean | undefined;
					properties?: PlanProperties | undefined;
				}
		  >
		| undefined;
}

const byCodePoint = (a: string, b: string): number =>
	a < b ? -1 : a > b ? 1 : 0;

function sortedProperties(properties: PlanProperties | undefined) {
	return Object.fromEntries(
		Object.keys(properties ?? {})
			.sort(byCodePoint)
			.map((key) => {
				const property = (properties as PlanProperties)[key] as PlanProperty;
				return [
					key,
					{ type: property.type, description: property.description },
				];
			}),
	);
}

/**
 * The plan with every part filled in and every name in code point order, so
 * two plans that declare the same things are equal as JSON. The server answers
 * a plan in this form, and `apply` compares the file's plan with the stored
 * one in it.
 */
export function normalizeTrackingPlan(plan: TrackingPlanInput): TrackingPlan {
	const events = plan.events ?? {};
	return {
		page_properties: sortedProperties(plan.page_properties),
		events: Object.fromEntries(
			Object.keys(events)
				.sort(byCodePoint)
				.map((name) => {
					const event = events[name] as (typeof events)[string];
					return [
						name,
						{
							description: event.description,
							...(event.conversion ? { conversion: true } : {}),
							properties: sortedProperties(event.properties),
						},
					];
				}),
		),
	};
}

/** True when two plans declare the same events and properties with the same text. */
export function sameTrackingPlan(
	a: TrackingPlanInput,
	b: TrackingPlanInput,
): boolean {
	return (
		JSON.stringify(normalizeTrackingPlan(a)) ===
		JSON.stringify(normalizeTrackingPlan(b))
	);
}
