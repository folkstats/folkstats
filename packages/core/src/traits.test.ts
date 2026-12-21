import { describe, expect, it } from "vitest";
import { DROP_REASONS } from "./drops.js";
import {
	eventSchema,
	MAX_TRAIT_VALUE_LENGTH,
	MAX_TRAITS,
	traitKeySchema,
	traitsSchema,
} from "./event.js";
import { siteSettingsShape } from "./site.js";
import {
	holdsEmailAddress,
	judgeTraits,
	MAX_TRAIT_KEYS,
	traitText,
} from "./traits.js";

const site = "mm_0123456789abcdef0123456789abcdef";
const identify = { site, type: "identify", user_id: "acct_1" };
const ok = (value: unknown) => eventSchema.safeParse(value);
const settings = (
	keys: string[],
	allowEmail = false,
): { trait_keys: string[]; traits_allow_email: boolean } => ({
	trait_keys: keys,
	traits_allow_email: allowEmail,
});

describe("the traits of an identify (#178)", () => {
	it("are the decided numbers", () => {
		expect({ MAX_TRAITS, MAX_TRAIT_KEYS, MAX_TRAIT_VALUE_LENGTH }).toEqual({
			MAX_TRAITS: 20,
			MAX_TRAIT_KEYS: 20,
			MAX_TRAIT_VALUE_LENGTH: 200,
		});
	});

	it("are an optional flat map of string, number and boolean on the browser identify", () => {
		expect(ok(identify).success).toBe(true);
		const parsed = ok({
			...identify,
			traits: { plan: "pro", seats: 3, trial: false },
		});
		expect(parsed.success).toBe(true);
		expect((parsed.data as { traits?: unknown }).traits).toEqual({
			plan: "pro",
			seats: 3,
			trial: false,
		});
	});

	it("refuse a nested value, null, too many entries, a long value and text the database cannot store", () => {
		const bad = [
			{ plan: { tier: "pro" } },
			{ plan: ["pro"] },
			{ plan: null },
			Object.fromEntries(
				Array.from({ length: MAX_TRAITS + 1 }, (_, i) => [`k${i}`, i]),
			),
			{ plan: "x".repeat(MAX_TRAIT_VALUE_LENGTH + 1) },
			{ plan: "a\u0000b" },
			{ plan: "\ud800" },
			{ ["k".repeat(65)]: "pro" },
		];
		for (const traits of bad) {
			expect(traitsSchema.safeParse(traits).success).toBe(false);
			expect(ok({ ...identify, traits }).success).toBe(false);
		}
		expect(
			traitsSchema.safeParse({ plan: "x".repeat(MAX_TRAIT_VALUE_LENGTH) })
				.success,
		).toBe(true);
		expect(
			traitsSchema.safeParse(
				Object.fromEntries(
					Array.from({ length: MAX_TRAITS }, (_, i) => [`k${i}`, i]),
				),
			).success,
		).toBe(true);
	});

	it("take keys for the allowlist shaped like a property key, with no control character", () => {
		for (const key of ["plan", "company_size", "Plan", "x".repeat(64)]) {
			expect(traitKeySchema.safeParse(key).success, key).toBe(true);
		}
		for (const key of ["", "x".repeat(65), "a\nb", "a\u0000b", "\ud800"]) {
			expect(traitKeySchema.safeParse(key).success, key).toBe(false);
		}
	});

	it("refuse __proto__ on the allowlist, which an identify's traits can never carry, and take constructor and prototype, which they can (review of #178)", () => {
		expect(traitKeySchema.safeParse("__proto__").success).toBe(false);
		const sent = traitsSchema.parse(
			JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z"}'),
		);
		expect(Object.keys(sent)).toEqual(["constructor", "prototype"]);
		for (const key of ["constructor", "prototype"]) {
			expect(traitKeySchema.safeParse(key).success, key).toBe(true);
		}
		expect(
			judgeTraits(sent, {
				trait_keys: ["constructor", "prototype"],
				traits_allow_email: false,
			}).kept,
		).toEqual([
			{ key: "constructor", value: "y" },
			{ key: "prototype", value: "z" },
		]);
	});

	it("are two site settings, the allowlist of at most 20 keys and the email switch", () => {
		const keys = siteSettingsShape.trait_keys;
		const email = siteSettingsShape.traits_allow_email;
		expect(keys.safeParse(["plan", "seats"]).success).toBe(true);
		expect(keys.safeParse([]).success).toBe(true);
		expect(
			keys.safeParse(Array.from({ length: 20 }, (_, i) => `k${i}`)).success,
		).toBe(true);
		expect(
			keys.safeParse(Array.from({ length: 21 }, (_, i) => `k${i}`)).success,
		).toBe(false);
		expect(keys.safeParse(["a\tb"]).success).toBe(false);
		expect(email.safeParse(true).success).toBe(true);
		expect(email.safeParse("yes").success).toBe(false);
	});

	it("have their own drop reasons", () => {
		expect(DROP_REASONS).toContain("trait_not_allowed");
		expect(DROP_REASONS).toContain("trait_email");
	});
});

describe("holdsEmailAddress", () => {
	it("finds something of the shape local@domain.tld anywhere in the text", () => {
		for (const text of [
			"ada@example.com",
			"Ada <ada@example.com>",
			"write to a.b+c@mail.example.org please",
			"x@y.z",
		]) {
			expect(holdsEmailAddress(text), text).toBe(true);
		}
	});

	it("finds one written with fullwidth forms, which NFKC folds to the plain ones (review of #178)", () => {
		for (const text of [
			"a\uff20b.co",
			"a@b\uff0eco",
			"\uff41\uff20\uff42\uff0e\uff43\uff4f",
		]) {
			expect(holdsEmailAddress(text), text).toBe(true);
		}
	});

	it("leaves text without one alone", () => {
		for (const text of [
			"pro",
			"@handle",
			"a@b",
			"user@localhost",
			"50% @ 3.5",
			"",
			"a @ b.c",
		]) {
			expect(holdsEmailAddress(text), text).toBe(false);
		}
	});
});

describe("judgeTraits", () => {
	it("keeps the traits on the allowlist as text and counts the rest as not allowed", () => {
		const verdict = judgeTraits(
			{ plan: "pro", seats: 3, trial: false, secret_flag: "x" },
			settings(["plan", "seats", "trial"]),
		);
		expect(verdict).toEqual({
			kept: [
				{ key: "plan", value: "pro" },
				{ key: "seats", value: "3" },
				{ key: "trial", value: "false" },
			],
			notAllowed: 1,
			email: 0,
		});
	});

	it("keeps nothing with an empty allowlist, the default", () => {
		expect(judgeTraits({ plan: "pro", seats: 3 }, settings([]))).toEqual({
			kept: [],
			notAllowed: 2,
			email: 0,
		});
	});

	it("compares keys exactly, case included", () => {
		expect(judgeTraits({ Plan: "pro" }, settings(["plan"]))).toEqual({
			kept: [],
			notAllowed: 1,
			email: 0,
		});
	});

	it("drops a value that holds an email address unless the site allows it", () => {
		const traits = { plan: "pro", contact: "Ada <ada@example.com>" };
		expect(judgeTraits(traits, settings(["plan", "contact"]))).toEqual({
			kept: [{ key: "plan", value: "pro" }],
			notAllowed: 0,
			email: 1,
		});
		expect(judgeTraits(traits, settings(["plan", "contact"], true))).toEqual({
			kept: [
				{ key: "plan", value: "pro" },
				{ key: "contact", value: "Ada <ada@example.com>" },
			],
			notAllowed: 0,
			email: 0,
		});
	});

	it("counts a key off the allowlist as not allowed, whatever its value", () => {
		expect(judgeTraits({ contact: "ada@example.com" }, settings([]))).toEqual({
			kept: [],
			notAllowed: 1,
			email: 0,
		});
	});

	it("keeps markup as the same text", () => {
		const markup = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
		expect(judgeTraits({ plan: markup }, settings(["plan"])).kept).toEqual([
			{ key: "plan", value: markup },
		]);
	});

	it("reads only the map's own keys, so an inherited key is never a trait", () => {
		const traits = Object.create({ plan: "inherited" }) as Record<
			string,
			string
		>;
		expect(judgeTraits(traits, settings(["plan"]))).toEqual({
			kept: [],
			notAllowed: 0,
			email: 0,
		});
	});
});

describe("traitText", () => {
	it("stores a number and a boolean as the text JSON gives them", () => {
		expect(traitText("pro")).toBe("pro");
		expect(traitText(3)).toBe("3");
		expect(traitText(1.5)).toBe("1.5");
		expect(traitText(true)).toBe("true");
	});
});
