import { describe, expect, it } from "vitest";
import {
	isCurrency,
	isSlug,
	isTimeZone,
	normalizeHostname,
} from "./validate.js";

describe("normalizeHostname", () => {
	it("lowercases, drops one trailing dot and trims", () => {
		expect(normalizeHostname("Example.COM")).toBe("example.com");
		expect(normalizeHostname("www.example.com.")).toBe("www.example.com");
		expect(normalizeHostname("  example.com ")).toBe("example.com");
	});

	it("stores an internationalised name in its ASCII form", () => {
		expect(normalizeHostname("bücher.example")).toBe("xn--bcher-kva.example");
		expect(normalizeHostname("BÜCHER.example")).toBe("xn--bcher-kva.example");
	});

	it("accepts a single label such as localhost and a name with digits and dashes", () => {
		expect(normalizeHostname("localhost")).toBe("localhost");
		expect(normalizeHostname("a-1.b2-c.example")).toBe("a-1.b2-c.example");
	});

	it.each([
		["a scheme", "https://example.com"],
		["a scheme without slashes", "https:example.com"],
		["a path", "example.com/path"],
		["a trailing slash", "example.com/"],
		["a port", "example.com:8080"],
		["a wildcard", "*.example.com"],
		["a wildcard inside a label", "a*.example.com"],
		["a user", "user@example.com"],
		["a query", "example.com?x=1"],
		["a fragment", "example.com#top"],
		["a backslash", "example.com\\path"],
		["a percent escape", "exa%6dple.com"],
		["an IPv4 address", "203.0.113.7"],
		["an IPv6 address", "[2001:db8::1]"],
		["an empty string", ""],
		["only a dot", "."],
		["a leading dot", ".example.com"],
		["an empty label", "a..example.com"],
		["two trailing dots", "example.com.."],
		["a space inside", "exa mple.com"],
		["a control character", "example.com\n.evil"],
		["a leading dash", "-a.example.com"],
		["a trailing dash", "a-.example.com"],
		["an underscore", "a_b.example.com"],
		["a label over 63 characters", `${"a".repeat(64)}.example.com`],
		["a name over 253 characters", `${"a".repeat(60)}.`.repeat(5)],
		["a full-width slash", "example.com／path"],
	])("refuses %s", (_label, input) => {
		expect(normalizeHostname(input)).toBeNull();
	});

	it("is idempotent", () => {
		for (const input of ["Example.COM.", "bücher.example", "a.b.c"]) {
			const once = normalizeHostname(input);
			expect(once).not.toBeNull();
			expect(normalizeHostname(once as string)).toBe(once);
		}
	});
});

describe("isSlug", () => {
	it("takes lower case letters, digits and single dashes", () => {
		expect(isSlug("my-site-2")).toBe(true);
		expect(isSlug("a")).toBe(true);
	});

	it.each([
		"",
		"My-Site",
		"-a",
		"a-",
		"a--b",
		"a_b",
		"a b",
		"a/b",
		"a".repeat(64),
	])("refuses %j", (value) => {
		expect(isSlug(value)).toBe(false);
	});
});

describe("isTimeZone and isCurrency", () => {
	it("know UTC by name, and zones and currencies from the runtime", () => {
		expect(isTimeZone("UTC")).toBe(true);
		expect(isTimeZone("Europe/Berlin")).toBe(true);
		for (const alias of [
			"Asia/Kolkata",
			"Europe/Kyiv",
			"America/Argentina/Buenos_Aires",
			"Asia/Ho_Chi_Minh",
			"US/Pacific",
			"Etc/UTC",
		]) {
			expect(isTimeZone(alias), alias).toBe(true);
		}
		expect(isCurrency("USD")).toBe(true);
		expect(isCurrency("EUR")).toBe(true);
	});

	it("refuse what the runtime does not list", () => {
		expect(isTimeZone("Mars/Olympus")).toBe(false);
		expect(isTimeZone("")).toBe(false);
		expect(isTimeZone("+02:00")).toBe(false);
		expect(isTimeZone("Europe/Ber'lin")).toBe(false);
		expect(isTimeZone("Europe/Ber lin")).toBe(false);
		expect(isTimeZone(`Europe/${"a".repeat(293)}`)).toBe(false);
		expect(isCurrency("usd")).toBe(false);
		expect(isCurrency("XYZ")).toBe(false);
		expect(isCurrency("")).toBe(false);
	});
});
