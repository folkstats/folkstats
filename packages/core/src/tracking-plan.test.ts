import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	normalizeTrackingPlan,
	propertyTypeOf,
	sameTrackingPlan,
	trackingPlanShape,
} from "./tracking-plan.js";

/** The tracking plan (#192): the form it is compared and answered in. */

const plan = z.object(trackingPlanShape).strict();

describe("the tracking plan (#192)", () => {
	it("retains a conversion mark and treats explicit false like an omitted mark", () => {
		const declared = (conversion?: boolean) => ({
			events: { signup: { description: "Joins", conversion } },
		});
		expect(plan.safeParse(declared(true)).success).toBe(true);
		expect(
			plan.safeParse({
				events: { signup: { description: "Joins", conversion: "true" } },
			}).success,
		).toBe(false);
		expect(normalizeTrackingPlan(declared(true)).events.signup).toEqual({
			description: "Joins",
			conversion: true,
			properties: {},
		});
		expect(sameTrackingPlan(declared(), declared(false))).toBe(true);
		expect(sameTrackingPlan(declared(true), declared(false))).toBe(false);
	});
	it("fills both parts and every event's properties, and orders names by code point", () => {
		const normal = normalizeTrackingPlan({
			events: {
				zeta: { description: "Last." },
				Alpha: {
					description: "First, because capitals come first.",
					properties: {
						b: { type: "number", description: "B." },
						a: { type: "string", description: "A." },
					},
				},
			},
		});
		expect(JSON.stringify(normal)).toBe(
			JSON.stringify({
				page_properties: {},
				events: {
					Alpha: {
						description: "First, because capitals come first.",
						properties: {
							a: { type: "string", description: "A." },
							b: { type: "number", description: "B." },
						},
					},
					zeta: { description: "Last.", properties: {} },
				},
			}),
		);
	});

	it("says two plans are the same when they declare the same things, whatever the order", () => {
		const a = {
			page_properties: { s: { type: "string" as const, description: "S." } },
			events: { b: { description: "B." }, a: { description: "A." } },
		};
		const b = {
			events: {
				a: { description: "A.", properties: {} },
				b: { description: "B." },
			},
			page_properties: { s: { type: "string" as const, description: "S." } },
		};
		expect(sameTrackingPlan(a, b)).toBe(true);
		expect(sameTrackingPlan(a, {})).toBe(false);
		expect(sameTrackingPlan({}, { events: {}, page_properties: {} })).toBe(
			true,
		);
		// A description is part of the plan.
		expect(
			sameTrackingPlan(a, {
				...b,
				events: { ...b.events, b: { description: "b." } },
			}),
		).toBe(false);
		// So is a type.
		expect(
			sameTrackingPlan(a, {
				...b,
				page_properties: { s: { type: "number", description: "S." } },
			}),
		).toBe(false);
	});

	it("knows the type of each value ingest takes", () => {
		expect(propertyTypeOf("1")).toBe("string");
		expect(propertyTypeOf(1)).toBe("number");
		expect(propertyTypeOf(false)).toBe("boolean");
	});

	it("is the same schema for the API's body, with both parts optional", () => {
		expect(plan.safeParse({}).success).toBe(true);
		expect(plan.safeParse({ strict: true }).success).toBe(false);
		expect(
			plan.safeParse({ events: { a: { description: "A.", properties: {} } } })
				.success,
		).toBe(true);
	});
});
