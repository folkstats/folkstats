import { serverEventSchema, traitsSchema } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import {
	isServerEvent,
	isTraits,
	MAX_EVENT_BYTES,
	MAX_TRAIT_VALUE,
	MAX_TRAITS,
	wireBytes,
} from "./check.js";

/**
 * The SDK checks each event before it queues it (#73), with a copy of the
 * rules of `serverEventSchema` in `packages/core`, because one event the
 * server refuses makes it refuse the whole batch. The SDK has no runtime
 * dependency, so it cannot import the schema. This test holds the copy
 * against the schema over one table of cases, so the two cannot drift.
 */

const base = {
	site: `mm_${"ab".repeat(16)}`,
	type: "event",
	name: "signup",
	user_id: "acct_1",
	idempotency_key: "signup-retry-1",
};

/** An event whose JSON is exactly `size` bytes, padded with properties. */
function ofSize(size: number) {
	const properties: Record<string, string> = {};
	const sized = { ...base, properties };
	for (let n = 0; wireBytes(sized) < size; n++) {
		const key = `p${n}`;
		properties[key] = "";
		const room = size - wireBytes(sized);
		properties[key] = "x".repeat(Math.max(0, Math.min(500, room)));
	}
	expect(wireBytes(sized)).toBe(size);
	return sized;
}

const cases: [string, unknown][] = [
	["a good event", base],
	["marker", { ...base, marker: "e2e-run" }],
	["bad marker", { ...base, marker: "a".repeat(65) }],
	["empty marker", { ...base, marker: "" }],
	["agent action", { ...base, kind: "agent" }],
	["other kind", { ...base, kind: "person" }],
	[
		"agent mark exceeds byte limit",
		{ ...ofSize(MAX_EVENT_BYTES), kind: "agent" },
	],
	[
		"every field",
		{
			...base,
			url: "https://a.test/p?q=1",
			properties: { a: "b", n: 1.5, t: true },
			time: "2026-12-09T10:00:00.123Z",
		},
	],
	["not an object", "signup"],
	["null", null],
	["an array", [base]],
	["type pageview", { ...base, type: "pageview" }],
	["no type", { ...base, type: undefined }],
	["no site", { ...base, site: undefined }],
	["an empty site", { ...base, site: "" }],
	["a site of 64", { ...base, site: "s".repeat(64) }],
	["a site of 65", { ...base, site: "s".repeat(65) }],
	["a site with a NUL", { ...base, site: "mm_\u0000" }],
	["a site that is a number", { ...base, site: 5 }],
	["no name", { ...base, name: undefined }],
	["an empty name", { ...base, name: "" }],
	["a name of 120", { ...base, name: "n".repeat(120) }],
	["a name of 121", { ...base, name: "n".repeat(121) }],
	["a name with a line break", { ...base, name: "a\nb" }],
	["a name with DEL", { ...base, name: "a\u007f" }],
	["a name with C1", { ...base, name: "a\u0085" }],
	["a name with a bidi override", { ...base, name: "a‮b" }],
	["a name with a lone surrogate", { ...base, name: "a\ud800" }],
	["a name with a pair", { ...base, name: "a\u{1f600}" }],
	["a name that is a number", { ...base, name: 7 }],
	["no user id", { ...base, user_id: undefined }],
	["an empty user id", { ...base, user_id: "" }],
	["a user id of 256", { ...base, user_id: "u".repeat(256) }],
	["a user id of 257", { ...base, user_id: "u".repeat(257) }],
	["a user id with a tab", { ...base, user_id: "a\tb" }],
	["a user id with a lone low surrogate", { ...base, user_id: "a\udc00" }],
	["a user id that is a number", { ...base, user_id: 42 }],
	["no key", { ...base, idempotency_key: undefined }],
	["a key that is a number", { ...base, idempotency_key: 12345 }],
	["a key with a space", { ...base, idempotency_key: "a b" }],
	["a key of 128", { ...base, idempotency_key: "k".repeat(128) }],
	["a key of 129", { ...base, idempotency_key: "k".repeat(129) }],
	["a key with every mark", { ...base, idempotency_key: "a-b_c.d:e" }],
	["a key with a slash", { ...base, idempotency_key: "a/b" }],
	["an absolute url", { ...base, url: "https://a.test/x" }],
	["an http url", { ...base, url: "http://a.test" }],
	["a relative url", { ...base, url: "/signup" }],
	["an ftp url", { ...base, url: "ftp://a.test/x" }],
	["a url that is not one", { ...base, url: "not a url" }],
	["an empty url", { ...base, url: "" }],
	[
		"a url of 2000",
		{ ...base, url: `https://a.test/${"p".repeat(2000 - 15)}` },
	],
	[
		"a url of 2001",
		{ ...base, url: `https://a.test/${"p".repeat(2001 - 15)}` },
	],
	["a url that is a number", { ...base, url: 1 }],
	["empty properties", { ...base, properties: {} }],
	["properties that are an array", { ...base, properties: ["a"] }],
	["properties that are null", { ...base, properties: null }],
	["properties that are a string", { ...base, properties: "a" }],
	[
		"30 properties",
		{
			...base,
			properties: Object.fromEntries(
				Array.from({ length: 30 }, (_, i) => [`k${i}`, i]),
			),
		},
	],
	[
		"31 properties",
		{
			...base,
			properties: Object.fromEntries(
				Array.from({ length: 31 }, (_, i) => [`k${i}`, i]),
			),
		},
	],
	["a property key of 64", { ...base, properties: { ["k".repeat(64)]: 1 } }],
	["a property key of 65", { ...base, properties: { ["k".repeat(65)]: 1 } }],
	["an empty property key", { ...base, properties: { "": 1 } }],
	["a property key with a NUL", { ...base, properties: { "k\u0000": 1 } }],
	["a property key with a line break", { ...base, properties: { "k\n": 1 } }],
	["a property value of 500", { ...base, properties: { k: "v".repeat(500) } }],
	["a property value of 501", { ...base, properties: { k: "v".repeat(501) } }],
	[
		"a property value with a lone surrogate",
		{ ...base, properties: { k: "\ud800" } },
	],
	[
		"a property value with a control character",
		{ ...base, properties: { k: "\u0001" } },
	],
	["a property value that is NaN", { ...base, properties: { k: Number.NaN } }],
	[
		"a property value that is infinite",
		{ ...base, properties: { k: Number.POSITIVE_INFINITY } },
	],
	[
		"a property value that is a big number",
		{ ...base, properties: { k: 1e300 } },
	],
	["a property value that is false", { ...base, properties: { k: false } }],
	["a property value that is null", { ...base, properties: { k: null } }],
	[
		"a property value that is an object",
		{ ...base, properties: { k: { a: 1 } } },
	],
	["a property value that is an array", { ...base, properties: { k: [1] } }],
	["a time with Z", { ...base, time: "2026-12-09T10:00:00Z" }],
	["a time with an offset", { ...base, time: "2026-12-09T10:00:00+01:00" }],
	[
		"a time with a negative offset",
		{ ...base, time: "2026-12-09T10:00:00.5-05:30" },
	],
	[
		"a time with nine digits of a second",
		{ ...base, time: "2026-12-09T10:00:00.123456789Z" },
	],
	["a time with no offset", { ...base, time: "2026-12-09T10:00:00" }],
	["a time with no seconds", { ...base, time: "2026-12-09T10:00Z" }],
	[
		"a time with an offset and no colon",
		{ ...base, time: "2026-12-09T10:00:00+0100" },
	],
	["a time on 30 February", { ...base, time: "2026-02-30T10:00:00Z" }],
	[
		"a time on 29 February of a leap year",
		{ ...base, time: "2028-02-29T10:00:00Z" },
	],
	[
		"a time on 29 February of another year",
		{ ...base, time: "2026-02-29T10:00:00Z" },
	],
	["a time at hour 24", { ...base, time: "2026-12-09T24:00:00Z" }],
	[
		"a time with a six digit year",
		{ ...base, time: "+012026-12-09T10:00:00.000Z" },
	],
	["a time in small letters", { ...base, time: "2026-12-09t10:00:00z" }],
	["a date only", { ...base, time: "2026-12-09" }],
	["a time that is a number", { ...base, time: 1_765_000_000_000 }],
	["an unknown key", { ...base, referrer: "https://r.test" }],
	["an event of 8192 bytes", ofSize(MAX_EVENT_BYTES)],
	["an event of 8193 bytes", ofSize(MAX_EVENT_BYTES + 1)],
	[
		"30 properties of 500 control characters",
		{
			...base,
			properties: Object.fromEntries(
				Array.from({ length: 30 }, (_, i) => [`k${i}`, "\u0001".repeat(500)]),
			),
		},
	],
	[
		"25 properties of 100 characters of four bytes",
		{
			...base,
			properties: Object.fromEntries(
				Array.from({ length: 25 }, (_, i) => [
					`k${i}`,
					"\u{20000}".repeat(100),
				]),
			),
		},
	],
];

describe("the SDK's check of an event", () => {
	it("is the core schema's answer for every case", () => {
		const differ: string[] = [];
		for (const [what, value] of cases) {
			const schema = serverEventSchema.safeParse(value).success;
			if (isServerEvent(value) !== schema) {
				differ.push(`${what}: the schema says ${schema}`);
			}
		}
		expect(differ).toEqual([]);
	});

	it("has the core schema's caps", async () => {
		const core = await import("@folkstats/core");
		expect(MAX_EVENT_BYTES).toBe(core.MAX_SERVER_EVENT_BYTES);
	});

	it("takes both answers on the table, so the table tests something", () => {
		const answers = new Set(cases.map(([, v]) => isServerEvent(v)));
		expect(answers).toEqual(new Set([true, false]));
	});
});

/** Traits of an identify (#178), each with the answer of the core schema. */
const traitCases: [string, unknown][] = [
	["none", {}],
	["a string, a number and a boolean", { plan: "pro", seats: 3, trial: true }],
	["an empty key", { "": "x" }],
	["a key of 64 characters", { ["k".repeat(64)]: 1 }],
	["a key of 65 characters", { ["k".repeat(65)]: 1 }],
	["a key with a NUL", { "a\u0000": 1 }],
	["a value of 200 characters", { plan: "v".repeat(200) }],
	["a value of 201 characters", { plan: "v".repeat(201) }],
	["a value with a lone surrogate", { plan: "\ud800" }],
	["a value with a control character", { plan: "a\u0007b" }],
	["NaN", { seats: Number.NaN }],
	["infinity", { seats: Number.POSITIVE_INFINITY }],
	["null", { plan: null }],
	["an object", { plan: { a: 1 } }],
	["an array value", { plan: ["a"] }],
	["an array", ["a"]],
	["a string", "plan"],
	["null itself", null],
	[
		"20 entries",
		Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i])),
	],
	[
		"21 entries",
		Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])),
	],
];

describe("the SDK's check of traits (#178)", () => {
	it("is the core schema's answer for every case", () => {
		const differ: string[] = [];
		for (const [what, value] of traitCases) {
			const schema = traitsSchema.safeParse(value).success;
			if (isTraits(value) !== schema) {
				differ.push(`${what}: the schema says ${schema}`);
			}
		}
		expect(differ).toEqual([]);
	});

	it("has the core schema's caps", async () => {
		const core = await import("@folkstats/core");
		expect(MAX_TRAITS).toBe(core.MAX_TRAITS);
		expect(MAX_TRAIT_VALUE).toBe(core.MAX_TRAIT_VALUE_LENGTH);
	});

	it("takes only a plain object, never a Date or an instance whose toJSON sends something else (review of #178)", () => {
		class Plan {
			toJSON() {
				return { plan: "x".repeat(500) };
			}
		}
		expect(isTraits(new Date())).toBe(false);
		expect(isTraits(new Plan())).toBe(false);
		expect(isTraits(new Map([["plan", "pro"]]))).toBe(false);
		const bare = Object.create(null) as Record<string, unknown>;
		bare.plan = "pro";
		expect(isTraits(bare)).toBe(true);
		expect(isTraits({ plan: "pro" })).toBe(true);
	});

	it("takes both answers on the table, so the table tests something", () => {
		const answers = new Set(traitCases.map(([, v]) => isTraits(v)));
		expect(answers).toEqual(new Set([true, false]));
	});
});
