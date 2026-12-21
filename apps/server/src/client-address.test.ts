import { describe, expect, it } from "vitest";
import { createAddressWatch } from "./address-watch.js";
import { clientAddress, createTrustedProxies } from "./client-address.js";
import { addressBucketKey } from "./ingest-limits.js";
import { createBodySlots } from "./stripe/body-slots.js";

/**
 * The one function that decides which address a request came from. The
 * socket decides, unless the peer is a trusted proxy, and then the right-most
 * entry of X-Forwarded-For that is not itself a trusted proxy does.
 */
const trusted = createTrustedProxies(["172.18.0.1", "10.0.0.0/8", "fd00::/8"]);
const none = createTrustedProxies([]);

type Row = [string, string | undefined, string | undefined, string];
const rows: Row[] = [
	// [what, socket, header, expected]
	["no header, no trusted proxy", "198.51.100.9", undefined, "198.51.100.9"],
	[
		"a forged header from an untrusted peer is ignored",
		"198.51.100.9",
		"203.0.113.77",
		"198.51.100.9",
	],
	[
		"a forged header from a peer next to a trusted range is ignored",
		"11.0.0.1",
		"203.0.113.77",
		"11.0.0.1",
	],
	[
		"one hop through a trusted proxy",
		"172.18.0.1",
		"203.0.113.5",
		"203.0.113.5",
	],
	[
		"several hops, the client is the right-most entry that is not trusted",
		"172.18.0.1",
		"203.0.113.77, 198.51.100.20, 10.1.2.3",
		"198.51.100.20",
	],
	[
		"a visitor who forges the left of the list cannot choose the address",
		"172.18.0.1",
		"203.0.113.77, 198.51.100.20",
		"198.51.100.20",
	],
	[
		"every entry is a trusted proxy",
		"172.18.0.1",
		"10.1.1.1, 10.2.2.2",
		"172.18.0.1",
	],
	["the header is missing", "172.18.0.1", undefined, "172.18.0.1"],
	["the header is empty", "172.18.0.1", "", "172.18.0.1"],
	["garbage in the header", "172.18.0.1", "not an address", "172.18.0.1"],
	[
		"garbage right of a good entry, nothing left of it is trusted",
		"172.18.0.1",
		"203.0.113.5, <script>",
		"172.18.0.1",
	],
	[
		"an empty entry between commas",
		"172.18.0.1",
		"203.0.113.5,,10.0.0.1",
		"172.18.0.1",
	],
	[
		"an IPv4-mapped socket address is the IPv4 address",
		"::ffff:198.51.100.9",
		undefined,
		"198.51.100.9",
	],
	[
		"an IPv4-mapped trusted peer is trusted as IPv4",
		"::ffff:172.18.0.1",
		"203.0.113.5",
		"203.0.113.5",
	],
	[
		"an IPv4-mapped entry in the header is the IPv4 address",
		"172.18.0.1",
		"::ffff:203.0.113.5",
		"203.0.113.5",
	],
	[
		"an IPv6 client behind a trusted IPv4 proxy",
		"172.18.0.1",
		"2001:DB8::1",
		"2001:db8::1",
	],
	["a trusted IPv6 range", "fd00::7", "203.0.113.5, fd00::9", "203.0.113.5"],
	["a port on an IPv4 entry", "172.18.0.1", "203.0.113.5:4711", "203.0.113.5"],
	[
		"brackets and a port on an IPv6 entry",
		"172.18.0.1",
		"[2001:db8::1]:4711",
		"2001:db8::1",
	],
	[
		"a missing socket address gives the empty address",
		undefined,
		"203.0.113.5",
		"",
	],
];

describe("clientAddress", () => {
	it.each(rows)("%s", (_what, socket, header, expected) => {
		expect(clientAddress(socket, header, trusted)).toBe(expected);
	});

	it("never reads the header when no proxy is trusted", () => {
		expect(clientAddress("172.18.0.1", "203.0.113.5", none)).toBe("172.18.0.1");
		expect(clientAddress("::ffff:172.18.0.1", "203.0.113.5", none)).toBe(
			"172.18.0.1",
		);
	});

	it("gives one spelling for one address", () => {
		expect(clientAddress("2001:DB8:0:0:0:0:0:1", undefined, none)).toBe(
			"2001:db8::1",
		);
	});
});

describe("createTrustedProxies", () => {
	it("matches single addresses and ranges, in both families", () => {
		expect(trusted.has("172.18.0.1")).toBe(true);
		expect(trusted.has("172.18.0.2")).toBe(false);
		expect(trusted.has("10.255.255.255")).toBe(true);
		expect(trusted.has("11.0.0.0")).toBe(false);
		expect(trusted.has("fd12::1")).toBe(true);
		expect(trusted.has("fe00::1")).toBe(false);
	});

	it("refuses a malformed entry without showing it", () => {
		expect(() => createTrustedProxies(["proxy-b91c.internal"])).toThrow(
			/METRICS_TRUSTED_PROXIES/,
		);
		try {
			createTrustedProxies(["proxy-b91c.internal"]);
		} catch (error) {
			expect((error as Error).message).not.toContain("b91c");
		}
	});
});

describe("explicit /96 translation (#329)", () => {
	const raw = "64:ff9b::cb00:7109";
	const v4 = "203.0.113.9";
	const prefixes = ["64:ff9b::/96", "2001:db8:122:344::/96"];
	const policy = createTrustedProxies(["10.0.0.1", v4], prefixes);
	it("keeps all prefixes inert by default and unrelated networks unchanged", () => {
		expect(clientAddress(raw, undefined, none)).toBe(raw);
		expect(
			clientAddress("2001:db8:122:345::cb00:7109", undefined, policy),
		).toBe("2001:db8:122:345::cb00:7109");
		expect(clientAddress("::ffff:203.0.113.9", undefined, policy)).toBe(v4);
	});
	it("decodes the final 32 bits of canonical, dotted and compressed addresses", () => {
		const direct = createTrustedProxies([], prefixes);
		expect(direct.size).toBe(0);
		expect(clientAddress(raw, undefined, direct)).toBe(v4);
		expect(
			clientAddress("2001:db8:122:344::192.0.2.33", undefined, direct),
		).toBe("192.0.2.33");
		expect(clientAddress("2001:db8:122:344::1", undefined, direct)).toBe(
			"0.0.0.1",
		);
		expect(clientAddress("2001:db8:122:344::", undefined, direct)).toBe(
			"0.0.0.0",
		);
	});
	it("chooses a hop before translation, never granting header trust to a translated address", () => {
		expect(clientAddress(raw, "192.0.2.9", policy)).toBe(v4);
		expect(
			clientAddress(
				"10.0.0.1",
				"192.0.2.9, [64:ff9b::cb00:7109]:80, 10.0.0.1",
				policy,
			),
		).toBe(v4);
		expect(clientAddress("10.0.0.1", "192.0.2.9, invalid", policy)).toBe(
			"10.0.0.1",
		);
	});
	it("reproduces distinct addresses in one bucket and applies ordinary IPv4 limits after translation", () => {
		const other = "64:ff9b::cb00:710a";
		const direct = createTrustedProxies([], prefixes);
		const a = clientAddress(raw, undefined, direct);
		const b = clientAddress(other, undefined, direct);
		for (const bits of [48, 64]) {
			expect(addressBucketKey(raw, bits)).toBe(addressBucketKey(other, bits));
			expect(addressBucketKey(a, bits)).toBe(v4);
			expect(addressBucketKey(b, bits)).toBe("203.0.113.10");
		}
		const slots = createBodySlots({ shared: 4, perAddress: 1 });
		expect(slots.take(v4).ok).toBe(true);
		expect(slots.take(a).ok).toBe(false);
		expect(slots.take(b).ok).toBe(true);
	});
	it("keeps the warning about whole addresses independent of shared prefix buckets", () => {
		const watch = createAddressWatch({ logger: { log: () => {} } });
		const direct = createTrustedProxies([], prefixes);
		const translated = createAddressWatch({ logger: { log: () => {} } });
		for (let n = 0; n < 50; n++) {
			watch.observe(clientAddress(`64:ff9b::203.0.113.${n}`, undefined, none));
			translated.observe(clientAddress(n % 2 ? raw : v4, undefined, direct));
		}
		expect(watch.state()).toEqual({ raised: false, looked: 50 });
		expect(translated.state()).toEqual({ raised: true, looked: 50 });
	});
});
