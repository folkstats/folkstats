import { describe, expect, it } from "vitest";
import {
	type CleanSettings,
	cleanUrl,
	isAllowedParamName,
	isExcludedPathPattern,
	MAX_PARAM_VALUE_LENGTH,
	MAX_PATH_LENGTH,
} from "./clean-url.js";

const clean = (address: string, settings?: CleanSettings) =>
	cleanUrl(address, settings);

/** [address, hostname, path, params, hasClickId] */
type Row = [string, string, string, Record<string, string>, boolean];

/**
 * The 29 odd addresses of the check made on 2026-12-06 (Node 26.14.0 and
 * Chromium 158 gave the same parse for each), with what the cleaner keeps.
 */
const TABLE: Row[] = [
	[
		"https://example.com/path?utm_source=news&token=secret#frag",
		"example.com",
		"/path",
		{ utm_source: "news" },
		false,
	],
	["https://user:pass@example.com/p?x=1", "example.com", "/p", {}, false],
	["https://EXAMPLE.com:443/A/../b/./c?x=1", "example.com", "/b/c", {}, false],
	[
		"https://example.com\\evil\\path?x=1",
		"example.com",
		"/evil/path",
		{},
		false,
	],
	["https:\\\\example.com/p", "example.com", "/p", {}, false],
	[
		"https://example.com/p?utm_source=a&utm_source=b",
		"example.com",
		"/p",
		{ utm_source: "a" },
		false,
	],
	[
		"https://example.com/p?UTM_SOURCE=a",
		"example.com",
		"/p",
		{ utm_source: "a" },
		false,
	],
	[
		"https://example.com/p?utm_source=%3Cscript%3E",
		"example.com",
		"/p",
		{ utm_source: "<script>" },
		false,
	],
	[
		"https://example.com/p?utm_source=a+b%20c",
		"example.com",
		"/p",
		{ utm_source: "a b c" },
		false,
	],
	["https://example.com/p;jsessionid=abc?x=1", "example.com", "/p", {}, false],
	["https://example.com/p%2Fq/%2e%2e/r", "example.com", "/r", {}, false],
	["https://example.com./p", "example.com", "/p", {}, false],
	["https://münchen.example/p", "xn--mnchen-3ya.example", "/p", {}, false],
	["https://example.com/ p\t\n?x=1", "example.com", "/%20p", {}, false],
	["https://example.com/p?", "example.com", "/p", {}, false],
	["https://example.com/p#", "example.com", "/p", {}, false],
	["https://example.com/p?x=1#a?b=2", "example.com", "/p", {}, false],
	["https://example.com", "example.com", "/", {}, false],
	["http://example.com:80/p", "example.com", "/p", {}, false],
	["https://example.com:8443/p", "example.com", "/p", {}, false],
	["https://example.com/p?gclid=abc&fbclid=def", "example.com", "/p", {}, true],
	["https://example.com/%E0%A4%A", "example.com", "/%E0%A4%A", {}, false],
	["https://[::1]/p", "[::1]", "/p", {}, false],
	["https://example.com/p?a=1&&b=2&=3&c", "example.com", "/p", {}, false],
	["HTTPS://Example.COM/Path", "example.com", "/Path", {}, false],
	["http://203.0.113.7/p?ref=x", "203.0.113.7", "/p", { ref: "x" }, false],
];

const REFUSED = [
	"//example.com/p",
	"/relative/path?x=1",
	"javascript:alert(1)",
	"data:text/html,hi",
	"ftp://example.com/p",
	"",
	"not a url",
	"https://",
];

describe("cleanUrl, the table of addresses", () => {
	for (const [address, hostname, path, params, hasClickId] of TABLE) {
		it(`cleans ${JSON.stringify(address)}`, () => {
			expect(clean(address)).toEqual({
				hostname,
				path,
				params,
				hasClickId,
				excluded: false,
			});
		});
	}
	for (const address of REFUSED) {
		it(`refuses ${JSON.stringify(address)}`, () => {
			expect(clean(address)).toBeNull();
		});
	}
});

describe("cleanUrl, the query", () => {
	const q = (query: string, settings?: CleanSettings) =>
		clean(`https://a.test/p?${query}`, settings);

	it("keeps exactly the seven names", () => {
		const names = [
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
			"ref",
			"source",
		];
		const result = q(`${names.map((n) => `${n}=v_${n}`).join("&")}&other=x`);
		expect(result?.params).toEqual(
			Object.fromEntries(names.map((n) => [n, `v_${n}`])),
		);
	});

	it("matches names without regard to case and stores lower case", () => {
		expect(q("Utm_Medium=Mail&REF=Abc")?.params).toEqual({
			utm_medium: "Mail",
			ref: "Abc",
		});
	});

	it("lets the first occurrence win, even when it is empty", () => {
		expect(q("ref=a&REF=b")?.params).toEqual({ ref: "a" });
		expect(q("ref=&ref=b")?.params).toEqual({});
	});

	it("trims a value and drops an empty one", () => {
		expect(q("ref=%20%20a%20")?.params).toEqual({ ref: "a" });
		expect(q("ref=%20%20")?.params).toEqual({});
		expect(q("ref")?.params).toEqual({});
	});

	it("drops a value with a control character", () => {
		for (const bad of ["a%00b", "a%07b", "a%1Fb", "a%7Fb", "a%C2%85b"]) {
			expect(q(`ref=${bad}`)?.params, bad).toEqual({});
		}
	});

	it("caps a value, and never leaves half of a surrogate pair", () => {
		const long = "a".repeat(MAX_PARAM_VALUE_LENGTH + 50);
		expect(q(`ref=${long}`)?.params.ref).toBe(
			"a".repeat(MAX_PARAM_VALUE_LENGTH),
		);
		const emoji =
			"a".repeat(MAX_PARAM_VALUE_LENGTH - 1) + encodeURIComponent("😀");
		const cut = q(`ref=${emoji}`)?.params.ref;
		expect(cut).toBe("a".repeat(MAX_PARAM_VALUE_LENGTH - 1));
		expect(cut).not.toMatch(/[\uD800-\uDFFF]/);
	});

	it("keeps a value that is markup as text and does not use it as a key", () => {
		expect(q("ref=%3Cimg%20onerror%3Dx%3E")?.params).toEqual({
			ref: "<img onerror=x>",
		});
		expect(q("__proto__=x&constructor=y")?.params).toEqual({});
	});

	it("adds a site's own names, in any case", () => {
		const settings = { allowedParams: ["plan", "promo_code"] };
		expect(
			q("PLAN=pro&promo_code=x&utm_source=a&z=1", settings)?.params,
		).toEqual({ plan: "pro", promo_code: "x", utm_source: "a" });
		expect(q("plan=pro")?.params).toEqual({});
	});

	it("never lets a site ask for a click id, or for a name that is not a plain name", () => {
		const settings = {
			allowedParams: [
				"gclid",
				"FBCLID",
				"msclkid",
				"ttclid",
				"__proto__",
				"a b",
				"",
			],
		};
		const result = q(
			"gclid=SECRETVALUE&fbclid=x&__proto__=y&a%20b=z",
			settings,
		);
		expect(result?.params).toEqual({});
		expect(result?.hasClickId).toBe(true);
		expect(JSON.stringify(result)).not.toContain("SECRETVALUE");
	});

	it("reduces each click id to a flag, in any case, with no value anywhere", () => {
		for (const name of [
			"gclid",
			"fbclid",
			"msclkid",
			"ttclid",
			"GCLID",
			"FbClId",
		]) {
			const result = q(`${name}=TOKENVALUE`);
			expect(result?.hasClickId, name).toBe(true);
			expect(JSON.stringify(result), name).not.toContain("TOKENVALUE");
		}
		expect(q("gclid=")?.hasClickId).toBe(true);
		expect(q("gclidx=1")?.hasClickId).toBe(false);
	});

	it("drops the fragment, also when it looks like a query", () => {
		const result = clean("https://a.test/p#?ref=x&gclid=y");
		expect(result?.params).toEqual({});
		expect(result?.hasClickId).toBe(false);
	});
});

describe("cleanUrl, the googsrc marker", () => {
	const q = (query: string, settings?: CleanSettings) =>
		clean(`https://a.test/p?${query}`, settings);

	it("keeps googsrc when its value is exactly ai-uk", () => {
		expect(q("googsrc=ai-uk")?.params).toEqual({ googsrc: "ai-uk" });
		expect(q("a=1&googsrc=ai-uk&utm_source=x")?.params).toEqual({
			googsrc: "ai-uk",
			utm_source: "x",
		});
		expect(q("GOOGSRC=ai-uk")?.params).toEqual({ googsrc: "ai-uk" });
	});

	it("drops googsrc for any other value", () => {
		for (const value of [
			"ai-us",
			"AI-UK",
			"ai-uk-x",
			"ai_uk",
			"%20ai-uk",
			"ai-uk%20",
			"",
			"1",
		]) {
			expect(q(`googsrc=${value}`)?.params, value).toEqual({});
		}
	});

	it("never keeps a hostile value, long, with a NUL or as markup", () => {
		for (const value of [
			"%3Cscript%3Ealert(1)%3C%2Fscript%3E",
			"a".repeat(5000),
			"ai-uk%00",
			"%00ai-uk",
			"ai-uk%0A",
			"ai-uk%EF%BF%BD",
		]) {
			expect(q(`googsrc=${value}`)?.params, value).toEqual({});
		}
	});

	it("lets the first occurrence win", () => {
		expect(q("googsrc=x&googsrc=ai-uk")?.params).toEqual({});
		expect(q("googsrc=ai-uk&googsrc=x")?.params).toEqual({ googsrc: "ai-uk" });
	});

	it("holds to the one value when a site lists the name itself", () => {
		const settings = { allowedParams: ["googsrc"] };
		expect(q("googsrc=ai-uk", settings)?.params).toEqual({ googsrc: "ai-uk" });
		expect(q("googsrc=anything", settings)?.params).toEqual({});
	});

	it("does not make it a click id", () => {
		expect(q("googsrc=ai-uk")?.hasClickId).toBe(false);
	});
});

describe("cleanUrl, the path", () => {
	it("drops a path parameter in every segment", () => {
		expect(clean("https://a.test/a;x=1/b;y/c;")?.path).toBe("/a/b/c");
		expect(clean("https://a.test/;jsessionid=1/x")?.path).toBe("//x");
	});

	it("resolves a dot segment that a path parameter had hidden", () => {
		expect(clean("https://a.test/a/..;x/b")?.path).toBe("/b");
	});

	it("decodes only characters that are never special, with upper case hex for the rest", () => {
		expect(clean("https://a.test/%61dmin/%7euser/%2fx/%e4%b8%ad")?.path).toBe(
			"/admin/~user/%2Fx/%E4%B8%AD",
		);
	});

	it("caps the path and never ends in half of an escape", () => {
		const long = `/${"a".repeat(MAX_PATH_LENGTH - 2)}%20bc`;
		const path = clean(`https://a.test${long}`)?.path ?? "";
		expect(path.length).toBeLessThanOrEqual(MAX_PATH_LENGTH);
		expect(path.startsWith("/aaaa")).toBe(true);
		expect(path).not.toMatch(/%[0-9A-F]?$/);
	});

	it("never keeps a user name or a password", () => {
		const result = clean("https://alice:hunter2@a.test/p");
		expect(JSON.stringify(result)).not.toMatch(/alice|hunter2/);
	});
});

/** [pattern, path, excluded] */
const PATTERNS: [string, string, boolean][] = [
	// exact
	["/admin", "/admin", true],
	["/admin", "/admin/x", false],
	["/admin", "/administrator", false],
	["/admin", "/", false],
	["/", "/", true],
	["/", "/x", false],
	// a trailing slash is ignored on both sides
	["/admin", "/admin/", true],
	["/admin/", "/admin", true],
	["/admin/", "/admin/", true],
	// a prefix
	["/admin/*", "/admin", true],
	["/admin/*", "/admin/", true],
	["/admin/*", "/admin/x", true],
	["/admin/*", "/admin/x/y/", true],
	["/admin/*", "/administrator", false],
	["/admin/*", "/x/admin/y", false],
	["/*", "/", true],
	["/*", "/anything/at/all", true],
	// case matters
	["/admin", "/Admin", false],
	["/Admin/*", "/admin/x", false],
	["/admin/*", "/ADMIN/x", false],
	// encoded characters, on both sides
	["/admin", "/%61dmin", true],
	["/admin/*", "/%61dmin/x", true],
	["/admin/*", "/%41dmin/x", false],
	["/%61dmin", "/admin", true],
	["/a%2Fb", "/a/b", true],
	["/admin/*", "/admin%2Fsecret", true],
	["/admin/*", "/admin%2fsecret", true],
	["/%E4%B8%AD", "/中", true],
	["/%e4%b8%ad", "/中", true],
	// dot segments, repeated slashes and path parameters
	["/admin", "/./admin", true],
	["/admin", "/x/../admin", true],
	["/admin/*", "/x/%2e%2e/admin/y", true],
	["/admin/*", "//admin/x", true],
	["/admin/*", "/admin//x", true],
	["/admin", "/admin;jsessionid=1", true],
	["/admin/*", "/admin;x=1/y", true],
	["/admin/*", "/a/..;x/admin/y", true],
	// the query and the fragment are not part of the path
	["/admin", "/admin?x=1", true],
	["/admin", "/admin#top", true],
	["/admin", "/?next=/admin", false],
	// a pattern that is not a path never matches
	["admin", "/admin", false],
	["", "/admin", false],
	["/admin/*/x", "/admin/y/x", false],
];

describe("cleanUrl, excluded paths", () => {
	for (const [pattern, path, excluded] of PATTERNS) {
		it(`${JSON.stringify(pattern)} ${excluded ? "matches" : "does not match"} ${JSON.stringify(path)}`, () => {
			const result = clean(`https://a.test${path}`, {
				excludedPaths: [pattern],
			});
			expect(result?.excluded).toBe(excluded);
		});
	}

	it("matches when any pattern does, and nothing with no patterns", () => {
		expect(
			clean("https://a.test/b", { excludedPaths: ["/a", "/b"] })?.excluded,
		).toBe(true);
		expect(clean("https://a.test/b")?.excluded).toBe(false);
		expect(clean("https://a.test/b", { excludedPaths: [] })?.excluded).toBe(
			false,
		);
	});

	it("looks at the path as stored, never at a long one cut short", () => {
		const path = `/admin/${"a".repeat(MAX_PATH_LENGTH + 100)}`;
		const result = clean(`https://a.test${path}`, {
			excludedPaths: ["/admin/*"],
		});
		expect(result?.excluded).toBe(true);
	});
});

describe("what a site may list", () => {
	it("accepts these patterns", () => {
		for (const ok of [
			"/",
			"/admin",
			"/admin/",
			"/admin/*",
			"/*",
			"/a/b%20c",
			"/%E4%B8%AD/*",
			"/a-b_c.d~e",
		]) {
			expect(isExcludedPathPattern(ok), ok).toBe(true);
		}
	});

	it("refuses these patterns", () => {
		for (const bad of [
			"",
			"admin",
			"*",
			"/ad*min",
			"/admin*",
			"/*/x",
			"/a;b",
			"/a?b",
			"/a#b",
			"/a b",
			"/a\\b",
			"/a//b",
			"/a/./b",
			"/a/../b",
			"/a/%2e%2e/b",
			"/%zz",
			"/%4",
			"/\u00e9",
			"/\u0000",
			`/${"a".repeat(200)}`,
		]) {
			expect(isExcludedPathPattern(bad), JSON.stringify(bad)).toBe(false);
		}
	});

	it("accepts plain parameter names and refuses the rest", () => {
		for (const ok of ["plan", "promo_code", "a1", "a".repeat(32)]) {
			expect(isAllowedParamName(ok), ok).toBe(true);
		}
		for (const bad of [
			"",
			"Plan",
			"1a",
			"_a",
			"__proto__",
			"a-b",
			"a b",
			"a".repeat(33),
			"gclid",
			"fbclid",
			"msclkid",
			"ttclid",
		]) {
			expect(isAllowedParamName(bad), bad).toBe(false);
		}
	});
});
