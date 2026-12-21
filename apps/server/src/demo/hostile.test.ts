import { cleanUrl, eventSchema } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import {
	FIELD_CAPS,
	HOSTILE_CLASSES,
	HOSTILE_FIELDS,
	hostileClassesOf,
	hostileValue,
	INGEST_REFUSED_ADDRESSES,
	INGEST_REFUSED_EVENT_NAMES,
} from "./hostile.js";

describe("the hostile strings", () => {
	it("has the twelve classes the issue lists, in each of the five fields", () => {
		expect([...HOSTILE_FIELDS]).toEqual([
			"referrer_host",
			"path",
			"event_name",
			"property_value",
			"utm_campaign",
		]);
		expect([...HOSTILE_CLASSES]).toEqual([
			"script_tag",
			"javascript_url",
			"formula_equals",
			"formula_plus",
			"formula_minus",
			"formula_at",
			"very_long",
			"unicode_rtl_override",
			"unicode_zero_width",
			"unicode_combining",
			"unicode_emoji_sequence",
			"unicode_replacement",
		]);
	});

	for (const field of HOSTILE_FIELDS) {
		describe(field, () => {
			for (const cls of HOSTILE_CLASSES) {
				it(`${cls} is made, is recognised as itself and fits what the store holds`, () => {
					const value = hostileValue(field, cls);
					expect(value.length).toBeGreaterThan(0);
					expect(hostileClassesOf(field, value)).toContain(cls);
					expect(value.length).toBeLessThanOrEqual(FIELD_CAPS[field]);
					// Never a lone surrogate, which the database cannot hold, and
					// never a control character or a NUL.
					expect(value).not.toMatch(
						/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
					);
					expect(value).not.toMatch(/\p{Cc}/u);
					if (field === "path") expect(value.startsWith("/")).toBe(true);
				});
			}

			it("makes the very long one exactly as long as the cap", () => {
				expect(hostileValue(field, "very_long")).toHaveLength(
					FIELD_CAPS[field],
				);
			});
		});
	}

	it("keeps the caps the store and the schema have", () => {
		expect(FIELD_CAPS).toEqual({
			referrer_host: 253,
			path: 512,
			event_name: 120,
			property_value: 500,
			utm_campaign: 100,
		});
	});

	it("makes a name and a property value that the ingest schema accepts as they are", () => {
		for (const cls of HOSTILE_CLASSES) {
			const parsed = eventSchema.safeParse({
				site: "key",
				type: "event",
				name: hostileValue("event_name", cls),
				properties: { message: hostileValue("property_value", cls) },
			});
			expect(parsed.success, cls).toBe(true);
		}
	});

	it("makes a campaign value that survives address cleaning as it is", () => {
		for (const cls of HOSTILE_CLASSES) {
			const value = hostileValue("utm_campaign", cls);
			const cleaned = cleanUrl(
				`https://shop.example/?utm_campaign=${encodeURIComponent(value)}`,
			);
			expect(cleaned?.params.utm_campaign, cls).toBe(value);
		}
	});

	it("keeps a separate list of strings that ingest refuses, and ingest refuses each", () => {
		expect(INGEST_REFUSED_EVENT_NAMES.length).toBeGreaterThanOrEqual(3);
		expect(INGEST_REFUSED_ADDRESSES.length).toBeGreaterThanOrEqual(4);
		for (const name of INGEST_REFUSED_EVENT_NAMES) {
			expect(
				eventSchema.safeParse({ site: "key", type: "event", name }).success,
			).toBe(false);
		}
		for (const url of INGEST_REFUSED_ADDRESSES) {
			expect(
				eventSchema.safeParse({ site: "key", type: "pageview", url }).success,
			).toBe(false);
		}
	});

	it("never seeds a string from the refused list", () => {
		const seeded = new Set<string>();
		for (const field of HOSTILE_FIELDS) {
			for (const cls of HOSTILE_CLASSES) seeded.add(hostileValue(field, cls));
		}
		for (const refused of [
			...INGEST_REFUSED_EVENT_NAMES,
			...INGEST_REFUSED_ADDRESSES,
		]) {
			expect(seeded.has(refused)).toBe(false);
		}
	});

	it("does not recognise a plain value as hostile", () => {
		expect(hostileClassesOf("path", "/pricing")).toEqual([]);
		expect(hostileClassesOf("event_name", "signup_completed")).toEqual([]);
		expect(hostileClassesOf("referrer_host", "www.google.com")).toEqual([]);
		expect(hostileClassesOf("property_value", "pro")).toEqual([]);
		expect(hostileClassesOf("utm_campaign", "spring-sale")).toEqual([]);
	});
});
