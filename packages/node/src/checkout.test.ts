import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import {
	CHECKOUT_IDS_HEADER as CORE_HEADER,
	CHECKOUT_METADATA_KEYS as CORE_KEYS,
	CHECKOUT_SITE_METADATA_KEY as CORE_SITE_KEY,
	decodeCheckoutRef as coreDecode,
	encodeCheckoutRef as coreEncode,
} from "@folkstats/core";
import { describe, expect, it } from "vitest";
import {
	CHECKOUT_IDS_HEADER,
	checkoutIds,
	checkoutMetadata,
	idsForRevenue,
	type RevenueEventInput,
} from "./index.js";

/**
 * The checkout helpers of the Node SDK (#54). The page sends the ref its
 * `ids()` gave in the `mm-ids` header, and `checkoutIds` turns the request
 * into Stripe metadata. `idsForRevenue` turns that metadata back into the
 * fields of `client.revenue`. The SDK has no runtime dependency, so its copy
 * of the codec is held against the one in `packages/core` here.
 */

const VISITOR = "00112233445566778899aabbccddeeff";
const SESSION = "0b7c1c4e-8d0e-4f5c-9a3b-2c1d0e9f8a7b";
const REF = `mm1_${VISITOR}_${SESSION}`;
const METADATA = { mm_visitor_id: VISITOR, mm_session_id: SESSION };

const nodeRequest = (headers: Record<string, string | string[]>) =>
	({ headers }) as unknown as IncomingMessage;

/** A site key in the form the server makes it, built at runtime. */
const siteKey = () => `mm_${randomBytes(16).toString("hex")}`;

describe("checkoutIds", () => {
	it("reads the mm-ids header of a Fetch request, a Node request and a Headers, and gives the metadata keys", () => {
		expect(CHECKOUT_IDS_HEADER).toBe("mm-ids");
		expect(
			checkoutIds(
				new Request("https://shop.test/api/checkout", {
					method: "POST",
					headers: { "MM-Ids": REF },
				}),
			),
		).toEqual(METADATA);
		expect(checkoutIds(nodeRequest({ "mm-ids": REF }))).toEqual(METADATA);
		expect(checkoutIds(new Headers({ "mm-ids": REF }))).toEqual(METADATA);
		expect(checkoutIds(REF)).toEqual(METADATA);
	});

	it("gives null, and throws nothing, for a request without the tracker's ids", () => {
		for (const source of [
			new Request("https://shop.test/api/checkout"),
			nodeRequest({}),
			nodeRequest({ "mm-ids": "" }),
			new Headers(),
			"",
			null,
			undefined,
			42,
			{},
			{ headers: null },
			{ headers: { get: () => 7 } },
		]) {
			expect(() => checkoutIds(source as never)).not.toThrow();
			expect(checkoutIds(source as never), String(source)).toBeNull();
		}
	});

	it("gives null for a header in any other form, such as one a visitor wrote", () => {
		for (const value of [
			`${REF} `,
			` ${REF}`,
			REF.toUpperCase(),
			`${REF},${REF}`,
			`mm1_${VISITOR}_${SESSION}_x`,
			`mm2_${VISITOR}_${SESSION}`,
			`mm1_${VISITOR}.x_${SESSION}`,
			"acct_42",
			"<script>",
		]) {
			expect(checkoutIds(nodeRequest({ "mm-ids": value })), value).toBeNull();
			expect(checkoutIds(value), value).toBeNull();
		}
		// Node joins a repeated header. Two values are not one ref.
		expect(checkoutIds(nodeRequest({ "mm-ids": [REF, REF] }))).toBeNull();
	});

	it("decodes exactly what the core decodes, and its header and keys are the core's", () => {
		expect(CHECKOUT_IDS_HEADER).toBe(CORE_HEADER);
		expect(Object.keys(METADATA)).toEqual([
			CORE_KEYS.visitor,
			CORE_KEYS.session,
		]);
		const samples = [
			REF,
			coreEncode({ visitor_id: "f".repeat(32), session_id: SESSION }) as string,
			`mm1_${VISITOR}_${SESSION.toUpperCase()}`,
			`mm1_${VISITOR}_${SESSION}\n`,
			`mm1_${VISITOR.slice(1)}_${SESSION}`,
			"",
			"mm1__",
		];
		for (const value of samples) {
			const core = coreDecode(value);
			expect(checkoutIds(value), value).toEqual(
				core === null
					? null
					: { mm_visitor_id: core.visitor_id, mm_session_id: core.session_id },
			);
		}
	});
});

describe("checkoutMetadata (#266)", () => {
	it("gives the ids and the site tag together when the request has ids and a site key is given", () => {
		const site = siteKey();
		const expected = { ...METADATA, mm_site: site };
		expect(
			checkoutMetadata(
				new Request("https://shop.test/api/checkout", {
					method: "POST",
					headers: { "mm-ids": REF },
				}),
				{ site },
			),
		).toEqual(expected);
		expect(checkoutMetadata(nodeRequest({ "mm-ids": REF }), { site })).toEqual(
			expected,
		);
		expect(checkoutMetadata(new Headers({ "mm-ids": REF }), { site })).toEqual(
			expected,
		);
		expect(checkoutMetadata(REF, { site })).toEqual(expected);
	});

	it("gives the site tag alone when the request has no ids, so the checkout still names its site", () => {
		const site = siteKey();
		for (const source of [
			nodeRequest({}),
			nodeRequest({ "mm-ids": "acct_42" }),
			new Headers(),
			"",
		]) {
			expect(checkoutMetadata(source, { site })).toEqual({ mm_site: site });
		}
	});

	it("adds no tag without a site key, and gives exactly the ids or nothing", () => {
		expect(checkoutMetadata(REF)).toEqual(METADATA);
		expect(checkoutMetadata(REF, {})).toEqual(METADATA);
		expect(checkoutMetadata(REF, { site: undefined })).toEqual(METADATA);
		// An unset variable read as `process.env.X ?? ""`.
		expect(checkoutMetadata(REF, { site: "" })).toEqual(METADATA);
		expect(checkoutMetadata(nodeRequest({}))).toEqual({});
		expect(checkoutMetadata(nodeRequest({}), { site: "" })).toEqual({});
		expect(Object.hasOwn(checkoutMetadata(REF, { site: "" }), "mm_site")).toBe(
			false,
		);
	});

	it("adds no tag for a value that is not a site key in the server's form, such as a secret in the wrong variable", () => {
		const site = siteKey();
		for (const value of [
			` ${site}`,
			`${site} `,
			`${site}\n`,
			site.toUpperCase(),
			site.slice(0, -1),
			`${site}0`,
			site.replace("mm_", "mm-"),
			// An API key and an identify secret, built at runtime.
			`mmk_${randomBytes(24).toString("base64url")}`,
			`mmis_${randomBytes(24).toString("base64url")}`,
			`sk_test_${randomBytes(24).toString("hex")}`,
			"mm_",
			"<script>",
			42,
			null,
			{},
			[site],
		]) {
			const out = checkoutMetadata(REF, { site: value as never });
			expect(out, String(value)).toEqual(METADATA);
		}
	});

	it("throws nothing and gives a new object each time, whatever it is given", () => {
		const site = siteKey();
		const hostile = {
			get site(): string {
				throw new Error("boom");
			},
		};
		for (const options of [null, 42, "x", hostile, { site }]) {
			for (const source of [null, undefined, 42, {}, { headers: null }, REF]) {
				expect(() =>
					checkoutMetadata(source as never, options as never),
				).not.toThrow();
			}
		}
		const first = checkoutMetadata(REF, { site });
		(first as Record<string, string>).account = "acct_7";
		expect(checkoutMetadata(REF, { site })).toEqual({
			...METADATA,
			mm_site: site,
		});
	});

	it("reads the ids exactly as checkoutIds does", () => {
		for (const value of [REF, `${REF} `, REF.toUpperCase(), "", "mm1__"]) {
			expect(checkoutMetadata(value), value).toEqual(checkoutIds(value) ?? {});
		}
	});
});

describe("one copy of the checkout's keys in the SDK (#54, #266)", () => {
	it("holds the core's key for the site tag", () => {
		expect(Object.keys(checkoutMetadata(REF, { site: siteKey() }))).toEqual([
			CORE_KEYS.visitor,
			CORE_KEYS.session,
			CORE_SITE_KEY,
		]);
	});

	it("names each key in one place in the SDK's code, and nowhere else", () => {
		const dir = new URL("./", import.meta.url);
		// Every source under src, subfolders included, and no test.
		const files = readdirSync(dir, { recursive: true, encoding: "utf8" })
			.filter((name) => /\.[cm]?tsx?$/.test(name) && !/\.test\./.test(name))
			.sort();
		expect(files).toContain("checkout.ts");
		expect(files).toContain("index.ts");
		for (const key of [CORE_KEYS.visitor, CORE_KEYS.session, CORE_SITE_KEY]) {
			const found: string[] = [];
			for (const name of files) {
				// Comments may name a key. Code names it once.
				const code = readFileSync(new URL(name, dir), "utf8")
					.replace(/\/\*[\s\S]*?\*\//g, "")
					.replace(/^\s*\/\/.*$/gm, "");
				const count = code.split(key).length - 1;
				for (let i = 0; i < count; i++) found.push(name);
			}
			expect(found, key).toEqual(["checkout.ts"]);
		}
	});
});

describe("idsForRevenue", () => {
	it("turns the metadata of a checkout into the visitorId and sessionId of client.revenue", () => {
		const ids = idsForRevenue({ ...METADATA, order: "42" });
		expect(ids).toEqual({ visitorId: VISITOR, sessionId: SESSION });
		// It fits the revenue event as it is.
		const event: Partial<RevenueEventInput> = { ...ids };
		expect(event.visitorId).toBe(VISITOR);
	});

	it("gives an empty object, never one id alone, for metadata without both ids in the server's form", () => {
		for (const metadata of [
			{},
			{ mm_visitor_id: VISITOR },
			{ mm_session_id: SESSION },
			{ mm_visitor_id: VISITOR.toUpperCase(), mm_session_id: SESSION },
			{ mm_visitor_id: VISITOR, mm_session_id: `${SESSION} ` },
			{ mm_visitor_id: 1, mm_session_id: 2 },
			null,
			undefined,
			"x",
		]) {
			expect(
				idsForRevenue(metadata as never),
				JSON.stringify(metadata),
			).toEqual({});
		}
	});
});
