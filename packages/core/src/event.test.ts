import { describe, expect, it } from "vitest";
import {
	EVENT_FIELD_STORAGE,
	eventSchema,
	holdsReservedPropertyKey,
	isStorableText,
	MAX_EVENT_NAME_LENGTH,
	MAX_PAYLOAD_BYTES,
	MAX_PROPERTIES,
	MAX_PROPERTY_KEY_LENGTH,
	MAX_PROPERTY_VALUE_LENGTH,
	MAX_REFERRER_LENGTH,
	MAX_SITE_KEY_LENGTH,
	MAX_URL_LENGTH,
	RESERVED_PROPERTY_KEYS,
} from "./event.js";

const site = "mm_0123456789abcdef0123456789abcdef";
const pageview = { site, type: "pageview", url: "https://a.test/pricing" };
const custom = { site, type: "event", name: "signup" };

const ok = (value: unknown) => eventSchema.safeParse(value);
it("recognizes a short-lived tracker nonce and strict consent control", () => {
	const persistence = crypto.randomUUID();
	const control = { type: "consent", site, persistence, consent: true };
	expect(ok(control).success).toBe(true);
	expect(ok({ ...control, properties: {} }).success).toBe(false);
	expect(ok({ ...pageview, persistence }).data).toMatchObject({ persistence });
	expect(ok({ ...pageview, persistence: "account" }).success).toBe(false);
});

describe("the caps", () => {
	it("are the decided numbers", () => {
		expect({
			MAX_PAYLOAD_BYTES,
			MAX_PROPERTIES,
			MAX_PROPERTY_KEY_LENGTH,
			MAX_PROPERTY_VALUE_LENGTH,
			MAX_EVENT_NAME_LENGTH,
			MAX_URL_LENGTH,
			MAX_REFERRER_LENGTH,
			MAX_SITE_KEY_LENGTH,
		}).toEqual({
			MAX_PAYLOAD_BYTES: 8192,
			MAX_PROPERTIES: 30,
			MAX_PROPERTY_KEY_LENGTH: 64,
			MAX_PROPERTY_VALUE_LENGTH: 500,
			MAX_EVENT_NAME_LENGTH: 120,
			MAX_URL_LENGTH: 2000,
			MAX_REFERRER_LENGTH: 2000,
			MAX_SITE_KEY_LENGTH: 64,
		});
	});
});

describe("the event schema", () => {
	it("accepts a page view and a custom event", () => {
		expect(ok(pageview).success).toBe(true);
		expect(ok(custom).success).toBe(true);
	});

	it("requires a url for a page view and a name for an event", () => {
		expect(ok({ site, type: "pageview" }).success).toBe(false);
		expect(ok({ site, type: "event" }).success).toBe(false);
		expect(ok({ site, type: "event", name: "" }).success).toBe(false);
		expect(ok({ ...custom, url: "https://a.test/x" }).success).toBe(true);
	});

	it("needs a site key and a known type", () => {
		expect(ok({ type: "pageview", url: pageview.url }).success).toBe(false);
		expect(ok({ ...pageview, site: "" }).success).toBe(false);
		expect(ok({ ...pageview, site: 5 }).success).toBe(false);
		expect(ok({ ...pageview, type: "PageView" }).success).toBe(false);
		expect(ok({ ...pageview, type: undefined }).success).toBe(false);
	});

	it("drops unknown keys and ignores a name on a page view", () => {
		const parsed = ok({
			...pageview,
			name: "ignored",
			time: "2001-01-01T00:00:00Z",
			receivedAt: 5,
			extra: { a: 1 },
		});
		expect(parsed.success).toBe(true);
		expect(parsed.data).toEqual(pageview);
	});

	it("accepts flat properties of string, number and boolean", () => {
		const parsed = ok({ ...custom, properties: { a: "x", b: 1.5, c: false } });
		expect(parsed.success).toBe(true);
		expect(parsed.data).toMatchObject({
			properties: { a: "x", b: 1.5, c: false },
		});
	});

	it("refuses a property value that is an object, an array, null or not finite", () => {
		for (const value of [{ a: 1 }, [1], null, undefined]) {
			expect(ok({ ...custom, properties: { k: value } }).success).toBe(false);
		}
		expect(ok({ ...custom, properties: [1] }).success).toBe(false);
		expect(ok({ ...custom, properties: null }).success).toBe(false);
		// 1e999 is what JSON.parse makes of a number too large to hold.
		const huge = JSON.parse('{"k":1e999}');
		expect(ok({ ...custom, properties: huge }).success).toBe(false);
		expect(ok({ ...custom, properties: { k: Number.NaN } }).success).toBe(
			false,
		);
	});

	it("takes a click id flag and nothing else for it", () => {
		expect(ok({ ...pageview, click_id: true }).success).toBe(true);
		expect(ok({ ...pageview, click_id: "abc" }).success).toBe(false);
		expect(ok({ ...custom, click_id: false }).success).toBe(true);
		expect(ok({ ...pageview, click_id: true }).data).toMatchObject({
			click_id: true,
		});
	});

	it("takes a test mark that is a boolean and keeps it (#38)", () => {
		expect(ok({ ...pageview, test: true }).data).toMatchObject({ test: true });
		expect(ok({ ...custom, test: true }).data).toMatchObject({ test: true });
		expect(ok({ ...pageview, test: false }).data).toMatchObject({
			test: false,
		});
		expect(ok(pageview).data).not.toHaveProperty("test");
		expect(ok({ ...pageview, test: "yes" }).success).toBe(false);
		expect(ok({ ...pageview, test: 1 }).success).toBe(false);
	});

	it("takes a reset mark that is a boolean and keeps it (#79)", () => {
		expect(ok({ ...pageview, reset: true }).data).toMatchObject({
			reset: true,
		});
		expect(ok({ ...custom, reset: true }).data).toMatchObject({ reset: true });
		expect(ok(pageview).data).not.toHaveProperty("reset");
		expect(ok({ ...pageview, reset: "yes" }).success).toBe(false);
		expect(ok({ ...pageview, reset: 1 }).success).toBe(false);
	});

	it("takes a consent mark that is a boolean, on events and on an identify (#93)", () => {
		const identify = { site: "mm_k", type: "identify", user_id: "acct_1" };
		for (const body of [pageview, custom, identify]) {
			expect(ok({ ...body, consent: true }).data).toMatchObject({
				consent: true,
			});
			expect(ok({ ...body, consent: false }).success).toBe(true);
			expect(ok(body).data).not.toHaveProperty("consent");
			expect(ok({ ...body, consent: "yes" }).success).toBe(false);
			expect(ok({ ...body, consent: 1 }).success).toBe(false);
		}
	});

	it("refuses a url or a referrer that is not an http or https address", () => {
		for (const url of [
			"/pricing",
			"javascript:alert(1)",
			"ftp://a.test/",
			"",
		]) {
			expect(ok({ ...pageview, url }).success, url).toBe(false);
		}
		expect(ok({ ...pageview, referrer: "" }).success).toBe(true);
		expect(ok({ ...pageview, referrer: "https://b.test/" }).success).toBe(true);
		expect(ok({ ...pageview, referrer: "not a url" }).success).toBe(false);
		expect(ok({ ...pageview, referrer: 4 }).success).toBe(false);
	});

	it("refuses a control character in a name", () => {
		expect(ok({ ...custom, name: "a\nb" }).success).toBe(false);
		expect(ok({ ...custom, name: "a\u0000b" }).success).toBe(false);
	});

	it("enforces each cap, one at it and one over", () => {
		const at = (length: number) => "x".repeat(length);
		const props = (n: number) =>
			Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
		expect(ok({ ...custom, name: at(MAX_EVENT_NAME_LENGTH) }).success).toBe(
			true,
		);
		expect(ok({ ...custom, name: at(MAX_EVENT_NAME_LENGTH + 1) }).success).toBe(
			false,
		);
		expect(ok({ ...custom, properties: props(MAX_PROPERTIES) }).success).toBe(
			true,
		);
		expect(
			ok({ ...custom, properties: props(MAX_PROPERTIES + 1) }).success,
		).toBe(false);
		expect(
			ok({
				...custom,
				properties: { [at(MAX_PROPERTY_KEY_LENGTH)]: 1 },
			}).success,
		).toBe(true);
		expect(
			ok({
				...custom,
				properties: { [at(MAX_PROPERTY_KEY_LENGTH + 1)]: 1 },
			}).success,
		).toBe(false);
		expect(
			ok({
				...custom,
				properties: { k: at(MAX_PROPERTY_VALUE_LENGTH) },
			}).success,
		).toBe(true);
		expect(
			ok({
				...custom,
				properties: { k: at(MAX_PROPERTY_VALUE_LENGTH + 1) },
			}).success,
		).toBe(false);
		const url = (n: number) =>
			`https://a.test/${at(n - "https://a.test/".length)}`;
		expect(ok({ ...pageview, url: url(MAX_URL_LENGTH) }).success).toBe(true);
		expect(ok({ ...pageview, url: url(MAX_URL_LENGTH + 1) }).success).toBe(
			false,
		);
		const referrer = (n: number) =>
			`https://b.test/${at(n - "https://b.test/".length)}`;
		expect(
			ok({ ...pageview, referrer: referrer(MAX_REFERRER_LENGTH) }).success,
		).toBe(true);
		expect(
			ok({ ...pageview, referrer: referrer(MAX_REFERRER_LENGTH + 1) }).success,
		).toBe(false);
		expect(ok({ ...pageview, site: at(MAX_SITE_KEY_LENGTH) }).success).toBe(
			true,
		);
		expect(ok({ ...pageview, site: at(MAX_SITE_KEY_LENGTH + 1) }).success).toBe(
			false,
		);
	});

	it("does not let a __proto__ key through as a property", () => {
		const text =
			'{"site":"s","type":"event","name":"n","properties":{"__proto__":"x"}}';
		const parsed = ok(JSON.parse(text));
		// Either refused or kept as plain data, and never a changed prototype.
		expect(Object.getPrototypeOf({})).toBe(Object.prototype);
		if (parsed.success) {
			expect(
				Object.getPrototypeOf(
					(parsed.data as { properties: object }).properties,
				),
			).toBe(Object.prototype);
		}
	});
});

describe("a property named __proto__ (#176)", () => {
	const body = (properties: string) =>
		JSON.parse(
			`{"site":"s","type":"event","name":"n","properties":${properties}}`,
		);

	it("is the one reserved key", () => {
		expect(RESERVED_PROPERTY_KEYS).toEqual(["__proto__"]);
	});

	it("is seen in a body as JSON.parse makes it, whatever its value, and is gone from what the schema gives back", () => {
		for (const value of ['"x"', "1", "true", "null", '{"a":1}', "[1]"]) {
			const raw = body(`{"__proto__":${value},"plan":"pro"}`);
			expect(holdsReservedPropertyKey(raw), value).toBe(true);
			// The schema keeps the event and leaves the key out, so the body
			// as parsed is the one place it can be seen.
			const parsed = ok(raw);
			expect(parsed.success, value).toBe(true);
			const properties = (parsed.data as { properties: object }).properties;
			expect(Object.hasOwn(properties, "__proto__"), value).toBe(false);
			expect(properties, value).toEqual({ plan: "pro" });
			expect(Object.getPrototypeOf(properties), value).toBe(Object.prototype);
		}
	});

	it("does not count towards the 30 properties of an event", () => {
		const thirty = Array.from(
			{ length: MAX_PROPERTIES },
			(_, i) => `"k${i}":${i}`,
		);
		const raw = body(`{"__proto__":"x",${thirty.join(",")}}`);
		expect(holdsReservedPropertyKey(raw)).toBe(true);
		expect(ok(raw).success).toBe(true);
	});

	it("is not seen where there is none, and never read from the prototype", () => {
		for (const properties of [
			'{"plan":"pro"}',
			'{"constructor":"x","prototype":"y","__proto__x":"z"}',
			"{}",
			'"__proto__"',
			'["__proto__"]',
			"null",
		]) {
			expect(holdsReservedPropertyKey(body(properties)), properties).toBe(
				false,
			);
		}
		// A key outside the properties is not one of them.
		expect(
			holdsReservedPropertyKey(
				JSON.parse('{"site":"s","type":"event","name":"n","__proto__":"x"}'),
			),
		).toBe(false);
		// A literal sets the prototype and makes no own key, so nothing is seen.
		expect(
			holdsReservedPropertyKey({ properties: { __proto__: { a: 1 } } }),
		).toBe(false);
		for (const value of [null, undefined, "x", 1, [], {}]) {
			expect(holdsReservedPropertyKey(value)).toBe(false);
		}
	});
});

describe("text the database cannot store", () => {
	const nul = "a\u0000b";
	const lone = "a\ud800b";
	const loneLow = "a\udc00b";

	it("isStorableText refuses NUL and an unpaired surrogate and nothing else", () => {
		expect(isStorableText(nul)).toBe(false);
		expect(isStorableText(lone)).toBe(false);
		expect(isStorableText(loneLow)).toBe(false);
		expect(isStorableText("end\ud800")).toBe(false);
		expect(isStorableText("\udc00\ud800")).toBe(false);
		expect(isStorableText("")).toBe(true);
		expect(isStorableText("plain \u00e9 \u4e2d \ud83d\ude00 \t\n")).toBe(true);
	});

	it("refuses it in a property key and in a property value", () => {
		for (const bad of [nul, lone, loneLow]) {
			expect(ok({ ...custom, properties: { k: bad } }).success, bad).toBe(
				false,
			);
			expect(ok({ ...custom, properties: { [bad]: "v" } }).success, bad).toBe(
				false,
			);
			expect(ok({ ...pageview, properties: { [bad]: 1 } }).success, bad).toBe(
				false,
			);
		}
		expect(
			ok({ ...custom, properties: { "k\ud83d\ude00": "v\ud83d\ude00" } })
				.success,
		).toBe(true);
	});

	it("refuses it in a name and in a site key", () => {
		expect(ok({ ...custom, name: lone }).success).toBe(false);
		expect(ok({ ...pageview, site: nul }).success).toBe(false);
		expect(ok({ ...pageview, site: lone }).success).toBe(false);
	});

	// Every field of the schema is on the list, and each one that is checked
	// refuses a poisoned value. A field added later and not listed fails here.
	it("lists every field of the schema, checks each one it says it checks and gives a reason for each exemption", () => {
		const fields = new Set<string>();
		for (const option of eventSchema.options) {
			for (const key of Object.keys(option.shape)) fields.add(key);
		}
		expect([...fields].sort()).toEqual(Object.keys(EVENT_FIELD_STORAGE).sort());
		for (const [field, entry] of Object.entries(EVENT_FIELD_STORAGE)) {
			expect(entry, field).toBeTypeOf("object");
			const { status, why } = entry as { status: string; why: string };
			expect(["checked", "exempt"], field).toContain(status);
			expect(why.length, field).toBeGreaterThan(20);
		}
		const poisoned: Record<string, unknown> = {
			site: { ...custom, site: nul },
			name: { ...custom, name: nul },
			properties: { ...custom, properties: { k: nul } },
			user_id: { site, type: "identify", user_id: nul },
			traits: {
				site,
				type: "identify",
				user_id: "acct_1",
				traits: { plan: nul },
			},
		};
		for (const [field, entry] of Object.entries(EVENT_FIELD_STORAGE)) {
			if ((entry as { status: string }).status !== "checked") continue;
			expect(poisoned[field], `${field} has a poisoned case`).toBeDefined();
			expect(ok(poisoned[field]).success, field).toBe(false);
		}
		expect(
			Object.entries(EVENT_FIELD_STORAGE)
				.filter(
					([, entry]) => (entry as { status: string }).status === "checked",
				)
				.map(([field]) => field)
				.sort(),
		).toEqual(Object.keys(poisoned).sort());
	});
});
