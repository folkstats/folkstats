import { describe, expect, it } from "vitest";
import {
	normalizeAddress,
	overlapsSharedRange,
	parseProxyEntry,
	SHARED_ADDRESS_RANGES,
} from "./address.js";

describe("normalizeAddress", () => {
	const cases: [string, string | null][] = [
		["203.0.113.7", "203.0.113.7"],
		[" 203.0.113.7 ", "203.0.113.7"],
		["::ffff:203.0.113.7", "203.0.113.7"],
		["::FFFF:203.0.113.7", "203.0.113.7"],
		["::ffff:cb00:7107", "203.0.113.7"],
		["2001:DB8:0:0:0:0:0:1", "2001:db8::1"],
		["[2001:db8::1]", "2001:db8::1"],
		["::1", "::1"],
		["fe80::1%eth0", "fe80::1"],
		["", null],
		["unknown", null],
		["203.0.113.256", null],
		["203.0.113", null],
		["203.0.113.7:8080", null],
		["for=203.0.113.7", null],
		["2001:db8::zz", null],
	];
	it.each(cases)("%j gives %j", (input, expected) => {
		expect(normalizeAddress(input)).toBe(expected);
	});
});

describe("parseProxyEntry", () => {
	const cases: [string, string | null][] = [
		["172.18.0.1", "172.18.0.1"],
		["172.18.0.0/16", "172.18.0.0/16"],
		["10.0.0.0/8", "10.0.0.0/8"],
		["::1", "::1"],
		["fd00::/8", "fd00::/8"],
		["::ffff:172.18.0.1", "172.18.0.1"],
		["172.18.0.1/32", "172.18.0.1/32"],
		["0.0.0.0/0", null],
		["::/0", null],
		["172.18.0.0/33", null],
		["fd00::/129", null],
		["172.18.0.0/", null],
		["172.18.0.0/-1", null],
		["172.18.0.0/1x", null],
		["172.18.0.0/8/8", null],
		["proxy.internal", null],
		["", null],
		["*", null],
	];
	it.each(cases)("%j gives %j", (input, expected) => {
		expect(parseProxyEntry(input)?.text ?? null).toBe(expected);
	});
});

describe("overlapsSharedRange (#273)", () => {
	// An address or range that a request can have when no trusted proxy is
	// named, because it is a hop or a network many people share.
	it.each([
		"10.0.0.0/8",
		"10.1.2.3",
		"10.20.0.0/16",
		"172.16.0.0/12",
		"172.18.0.1",
		// Wider than a shared range and holding it, such as Docker's bridges.
		"172.0.0.0/8",
		"192.168.0.0/16",
		"192.168.1.0/24",
		"127.0.0.1",
		"127.0.0.0/8",
		"100.64.0.0/10",
		"100.100.1.0/24",
		"169.254.0.0/16",
		"0.0.0.0/8",
		"::1",
		"fc00::/7",
		"fd12:3456::/32",
		"fd00::/8",
		"fe80::/10",
		"fe80::1",
		"::ffff:172.18.0.1",
	])("holds %s", (text) => {
		expect(overlapsSharedRange(text)).toBe(true);
	});

	it.each([
		"203.0.113.0/24",
		"198.51.100.7",
		"172.32.0.0/16",
		"172.15.255.255",
		"100.128.0.0/16",
		"11.0.0.0/8",
		"2001:db8::/32",
		"2001:db8:1:2::1",
		"fe00::/16",
		"not an address",
		"",
	])("does not hold %s", (text) => {
		expect(overlapsSharedRange(text)).toBe(false);
	});

	it("is one list, the one the ingest limits read", () => {
		expect(SHARED_ADDRESS_RANGES.map((r) => r.text)).toEqual([
			"0.0.0.0/8",
			"10.0.0.0/8",
			"100.64.0.0/10",
			"127.0.0.0/8",
			"169.254.0.0/16",
			"172.16.0.0/12",
			"192.168.0.0/16",
			"::",
			"::1",
			"fe80::/10",
			"fc00::/7",
		]);
	});
});
