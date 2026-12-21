import { describe, expect, it } from "vitest";
import {
	DROP_REASONS,
	type DropReason,
	isDropReason,
	schemaDropReason,
} from "./drops.js";
import { eventSchema } from "./event.js";

const site = "mm_site";

/** The reason the schema's refusal of `body` maps to. */
function reasonOf(body: unknown): DropReason {
	const parsed = eventSchema.safeParse(body);
	if (parsed.success) throw new Error("The body passed the schema.");
	return schemaDropReason(parsed.error.issues);
}

describe("drop reasons (#66)", () => {
	it("is a closed list of short lower case words, each once", () => {
		expect(new Set(DROP_REASONS).size).toBe(DROP_REASONS.length);
		for (const reason of DROP_REASONS) {
			expect(reason).toMatch(/^[a-z][a-z_]{0,47}$/);
		}
		expect(isDropReason("site_rate")).toBe(true);
		expect(isDropReason("anything else")).toBe(false);
	});

	it("names every limit of the plan", () => {
		for (const reason of [
			"body_too_large",
			"body_too_slow",
			"too_many_properties",
			"property_key_too_long",
			"property_value_too_long",
			"name_too_long",
			"name_invalid",
			"invalid_event",
			"unknown_site",
			"site_lookup_failed",
			"archived_site",
			"excluded_path",
			"hostname_not_allowed",
			"site_rate",
			"address_rate",
			"identify_site_rate",
			"identify_address_rate",
			"ids_site_rate",
			"ids_address_rate",
			"ids_origin_refused",
			"ids_setup_refused",
			"identify_unsigned",
			"identify_bad_proof",
			"identify_expired",
			"identify_ahead",
			"identify_no_secret",
			"identify_no_session",
			"undeclared_event",
			"undeclared_property",
			"property_type",
			"consent_missing",
			"gpc",
			"event_name_cap",
			"property_key_cap",
			"property_key_reserved",
			"register_unavailable",
		]) {
			expect(DROP_REASONS, reason).toContain(reason);
		}
	});

	it("maps a schema refusal to a reason by the failing field and never by a value", () => {
		expect(reasonOf({ site, type: "event", name: "a".repeat(121) })).toBe(
			"name_too_long",
		);
		expect(reasonOf({ site, type: "event", name: "a\u0001b" })).toBe(
			"name_invalid",
		);
		expect(reasonOf({ site, type: "event", name: "" })).toBe("name_invalid");
		expect(
			reasonOf({
				site,
				type: "event",
				name: "a",
				properties: Object.fromEntries(
					Array.from({ length: 31 }, (_, i) => [`k${i}`, i]),
				),
			}),
		).toBe("too_many_properties");
		expect(
			reasonOf({
				site,
				type: "event",
				name: "a",
				properties: { ["k".repeat(65)]: 1 },
			}),
		).toBe("property_key_too_long");
		expect(
			reasonOf({
				site,
				type: "event",
				name: "a",
				properties: { k: "v".repeat(501) },
			}),
		).toBe("property_value_too_long");
		// A key that is the name of a field changes nothing. Only the schema's
		// own field and the kind of failure decide.
		expect(
			reasonOf({
				site,
				type: "event",
				name: "a",
				properties: { name: "v".repeat(501) },
			}),
		).toBe("property_value_too_long");
		// Any other shape.
		for (const body of [
			{ site, type: "nope" },
			{ type: "pageview", url: "https://a.test/" },
			{ site, type: "pageview", url: "ftp://a.test/" },
			{ site, type: "event", name: "a", properties: { k: {} } },
			{ site, type: "event", name: "a", properties: { k: "\u0000" } },
			[],
			"text",
		]) {
			expect(reasonOf(body), JSON.stringify(body)).toBe("invalid_event");
		}
	});
});
