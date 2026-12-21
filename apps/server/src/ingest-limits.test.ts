import { describe, expect, it } from "vitest";
import {
	addressBucketKey,
	BODY_TIME_LIMIT_MS,
	createIngestLimiter,
	EVENT_LIMIT_SETTINGS,
	INGEST_LIMITS,
	type IngestLimiter,
} from "./ingest-limits.js";

const SITE = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

const settings = (over: Partial<Record<string, number>> = {}) => ({
	site_events_per_minute: 600,
	site_event_burst: 50,
	address_events_per_minute: 60,
	address_event_burst: 5,
	...over,
});

const options = (over: Partial<typeof INGEST_LIMITS> = {}) => ({
	...INGEST_LIMITS,
	...over,
});

describe("the default limits (#66)", () => {
	it("are the numbers the docs give", () => {
		expect(
			Object.fromEntries(
				Object.entries(EVENT_LIMIT_SETTINGS).map(([key, value]) => [
					key,
					value.default,
				]),
			),
		).toEqual({
			site_events_per_minute: 6_000,
			site_event_burst: 3_000,
			address_events_per_minute: 600,
			address_event_burst: 300,
		});
		expect(INGEST_LIMITS.identify).toEqual({
			site: { perMinute: 600, burst: 200 },
			address: { perMinute: 30, burst: 10 },
		});
		expect(INGEST_LIMITS.maxAddresses).toBe(100_000);
		expect(BODY_TIME_LIMIT_MS).toBe(5_000);
	});
});

type TestSite = { id: string; settings: ReturnType<typeof settings> };

/** One event through the three steps ingest takes, in its order. */
function event(limiter: IngestLimiter, site: TestSite, address: string) {
	return (
		limiter.peek("event", site.id, address)?.reason ??
		limiter.takeAddress("event", site.id, address, site)?.reason ??
		limiter.takeSite("event", site)
	);
}

/** One browser identify through the same steps. */
function identify(limiter: IngestLimiter, siteId: string, address: string) {
	const site = { id: siteId, settings: settings() };
	return (
		limiter.peek("identify", siteId, address)?.reason ??
		limiter.takeAddress("identify", siteId, address, site)?.reason ??
		limiter.takeSite("identify", site)
	);
}

describe("giving back the tokens of a page counted already (#89)", () => {
	it("returns one token of the site's bucket and one of the address's, never past the burst", () => {
		const now = 1_000_000;
		const limiter = createIngestLimiter(options(), () => now);
		const site = { id: SITE, settings: settings() };
		for (let i = 0; i < 5; i++) {
			expect(event(limiter, site, "203.0.113.7"), `event ${i}`).toBeNull();
		}
		expect(event(limiter, site, "203.0.113.7")).toBe("address_rate");
		limiter.giveBack("event", SITE, "203.0.113.7", site);
		expect(event(limiter, site, "203.0.113.7")).toBeNull();
		expect(event(limiter, site, "203.0.113.7")).toBe("address_rate");
		// A full bucket stays full.
		for (let i = 0; i < 3; i++) {
			limiter.giveBack("event", SITE, "203.0.113.9", site);
		}
		for (let i = 0; i < 5; i++) {
			expect(event(limiter, site, "203.0.113.9"), `event ${i}`).toBeNull();
		}
		expect(event(limiter, site, "203.0.113.9")).toBe("address_rate");
	});

	it("gives back the site's token too", () => {
		const now = 1_000_000;
		const limiter = createIngestLimiter(options(), () => now);
		const site = { id: SITE, settings: settings({ site_event_burst: 10 }) };
		const addresses = Array.from(
			{ length: 10 },
			(_, i) => `203.0.113.${i + 20}`,
		);
		for (const address of addresses) {
			expect(event(limiter, site, address)).toBeNull();
		}
		expect(event(limiter, site, "203.0.113.99")).toBe("site_rate");
		limiter.giveBack("event", SITE, "203.0.113.20", site);
		expect(event(limiter, site, "203.0.113.98")).toBeNull();
	});
});

describe("the limits of events", () => {
	it("lets an address send its burst, refuses the next, and refills at its rate", () => {
		let now = 1_000_000;
		const limiter = createIngestLimiter(options(), () => now);
		const site = { id: SITE, settings: settings() };
		for (let i = 0; i < 5; i++) {
			expect(event(limiter, site, "203.0.113.7"), `event ${i}`).toBeNull();
		}
		expect(event(limiter, site, "203.0.113.7")).toBe("address_rate");
		// Another address on the same site has a bucket of its own.
		expect(event(limiter, site, "203.0.113.8")).toBeNull();
		// 60 a minute is one a second.
		now += 999;
		expect(event(limiter, site, "203.0.113.7")).toBe("address_rate");
		now += 1;
		expect(event(limiter, site, "203.0.113.7")).toBeNull();
		expect(event(limiter, site, "203.0.113.7")).toBe("address_rate");
	});

	it("refuses a site past its own burst, whatever the addresses", () => {
		const now = 0;
		const limiter = createIngestLimiter(options(), () => now);
		const site = { id: SITE, settings: settings() };
		for (let i = 0; i < 50; i++) {
			expect(event(limiter, site, `198.51.100.${i}`)).toBeNull();
		}
		expect(event(limiter, site, "198.51.100.200")).toBe("site_rate");
		// The other site is a wall apart.
		expect(
			event(limiter, { id: OTHER, settings: settings() }, "192.0.2.9"),
		).toBeNull();
	});

	it("names the site an address's bucket was made for when it refuses before the lookup", () => {
		const limiter = createIngestLimiter(options(), () => 0);
		const site = { id: SITE, settings: settings() };
		for (let i = 0; i < 5; i++) event(limiter, site, "203.0.113.7");
		expect(limiter.peek("event", SITE, "203.0.113.7")).toEqual({
			reason: "address_rate",
			siteId: SITE,
		});
		// A key no site has gets the default limits and names no site.
		for (let i = 0; i < 300; i++) {
			limiter.takeAddress("event", "mm_unknown", "203.0.113.7", null);
		}
		expect(limiter.peek("event", "mm_unknown", "203.0.113.7")).toEqual({
			reason: "address_rate",
			siteId: null,
		});
	});

	it("follows a site's changed settings at once", () => {
		const now = 0;
		const limiter = createIngestLimiter(options(), () => now);
		const site = { id: SITE, settings: settings({ address_event_burst: 50 }) };
		expect(event(limiter, site, "192.0.2.1")).toBeNull();
		// A lower burst caps what the bucket holds.
		site.settings = settings({ address_event_burst: 3 });
		for (let i = 0; i < 3; i++) {
			expect(event(limiter, site, "192.0.2.1")).toBeNull();
		}
		expect(event(limiter, site, "192.0.2.1")).toBe("address_rate");
	});

	it("keeps one address on two sites as two buckets", () => {
		const now = 0;
		const limiter = createIngestLimiter(options(), () => now);
		for (let i = 0; i < 5; i++) {
			event(limiter, { id: SITE, settings: settings() }, "203.0.113.7");
		}
		expect(
			event(limiter, { id: SITE, settings: settings() }, "203.0.113.7"),
		).toBe("address_rate");
		expect(
			event(limiter, { id: OTHER, settings: settings() }, "203.0.113.7"),
		).toBeNull();
	});
});

describe("the limits of the browser identify", () => {
	it("are tighter and apart from those of events", () => {
		const now = 0;
		const limiter = createIngestLimiter(options(), () => now);
		for (let i = 0; i < 10; i++) {
			expect(identify(limiter, SITE, "203.0.113.7")).toBeNull();
		}
		expect(identify(limiter, SITE, "203.0.113.7")).toBe(
			"identify_address_rate",
		);
		// Events of the same address still pass.
		expect(
			event(limiter, { id: SITE, settings: settings() }, "203.0.113.7"),
		).toBeNull();
		for (let i = 0; i < 190; i++) identify(limiter, SITE, `198.51.100.${i}`);
		expect(identify(limiter, SITE, "192.0.2.2")).toBe("identify_site_rate");
	});
});

describe("the map of addresses", () => {
	it("holds hashes and never an address", () => {
		const limiter = createIngestLimiter(options(), () => 0);
		event(limiter, { id: SITE, settings: settings() }, "203.0.113.77");
		identify(limiter, SITE, "2001:db8::77");
		expect(limiter.keys()).toHaveLength(2);
		for (const key of limiter.keys()) {
			expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
			expect(key).not.toContain("203.0.113.77");
			expect(key).not.toContain("2001:db8");
		}
	});

	it("forgets a bucket once it has refilled", () => {
		let now = 0;
		const limiter = createIngestLimiter(options({ sweepMs: 1_000 }), () => now);
		const site = { id: SITE, settings: settings() };
		for (let i = 0; i < 100; i++) event(limiter, site, `198.51.100.${i}`);
		// Every request that cost a lookup made a bucket, refused by its site or not.
		expect(limiter.addresses()).toBe(100);
		// Five tokens at one a second, so every bucket is full after five seconds.
		now += 5_000;
		event(limiter, site, "192.0.2.2");
		expect(limiter.addresses()).toBe(1);
	});

	it("does not grow past its cap, and then the site's bucket alone applies", () => {
		const now = 0;
		const limiter = createIngestLimiter(
			options({ maxAddresses: 3 }),
			() => now,
		);
		const site = { id: SITE, settings: settings({ site_event_burst: 100 }) };
		for (const address of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
			event(limiter, site, address);
		}
		for (let i = 0; i < 20; i++) {
			// Past the address burst of 5, and still let through.
			expect(event(limiter, site, "192.0.2.4")).toBeNull();
		}
		expect(limiter.addresses()).toBe(3);
		for (let i = 0; i < 77; i++) event(limiter, site, "192.0.2.5");
		expect(event(limiter, site, "192.0.2.5")).toBe("site_rate");
	});
});

describe("the review of #66: whose address has a bucket", () => {
	it.each([
		"0.0.0.0",
		"10.1.2.3",
		"100.64.0.9",
		"100.127.255.254",
		"127.0.0.1",
		"169.254.10.1",
		"172.16.0.1",
		"172.18.0.1",
		"172.31.255.255",
		"192.168.1.20",
		"::",
		"::1",
		"fe80::1",
		"fc00::1",
		"fd12:3456::1",
		"::ffff:172.18.0.1",
		"::ffff:ac12:1",
		"not an address",
		"",
	])("gives %s no bucket of its own", (address) => {
		expect(addressBucketKey(address)).toBeNull();
	});

	it.each([
		["198.51.100.7", "198.51.100.7"],
		["::ffff:198.51.100.7", "198.51.100.7"],
		["100.128.0.1", "100.128.0.1"],
		["172.32.0.1", "172.32.0.1"],
		["2001:db8:1:2::1", "2001:db8:1:2::/64"],
		["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
		["2001:db8::1", "2001:db8:0:0::/64"],
		["2001:0DB8:0001:0002::9", "2001:db8:1:2::/64"],
		["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
	])("keys %s as %s", (address, key) => {
		expect(addressBucketKey(address)).toBe(key);
	});
});

describe("the prefix an IPv6 address is reduced to (#243)", () => {
	it.each([
		["2001:db8:1:2::1", 48, "2001:db8:1::/48"],
		["2001:db8:1:ffff:1:2:3:4", 48, "2001:db8:1::/48"],
		["2001:db8::1", 48, "2001:db8:0::/48"],
		["2001:0DB8:0001:0002::9", 48, "2001:db8:1::/48"],
		["2001:db8:1:2ff::1", 56, "2001:db8:1:200::/56"],
		["2001:db8:1:2ff::1", 64, "2001:db8:1:2ff::/64"],
		["2001:db8:1:abcd::1", 60, "2001:db8:1:abc0::/60"],
	])("keys %s at /%i as %s", (address, prefix, key) => {
		expect(addressBucketKey(address, prefix)).toBe(key);
	});

	it("keys an IPv4 address and an IPv4-mapped one whole, whatever the IPv6 prefix", () => {
		expect(addressBucketKey("198.51.100.7", 48)).toBe("198.51.100.7");
		expect(addressBucketKey("::ffff:198.51.100.7", 48)).toBe("198.51.100.7");
		expect(addressBucketKey("::ffff:c633:6407", 48)).toBe("198.51.100.7");
	});

	it("gives an address that is not globally routable no key at any prefix", () => {
		for (const address of [
			"::1",
			"fe80::1",
			"fd12:3456::1",
			"::ffff:10.0.0.1",
		]) {
			expect(addressBucketKey(address, 48)).toBeNull();
		}
	});

	it("refuses a prefix that is not a whole number from 1 to 128", () => {
		for (const prefix of [0, 129, 47.5, Number.NaN]) {
			expect(() => addressBucketKey("2001:db8::1", prefix)).toThrow();
		}
	});
});

describe("the review of #66: how long a hashed address is held", () => {
	it("holds no address bucket for more than an hour, at any limits the settings allow", () => {
		const longest =
			EVENT_LIMIT_SETTINGS.address_event_burst.max /
			EVENT_LIMIT_SETTINGS.address_events_per_minute.min;
		expect(longest).toBeLessThanOrEqual(60);
		const identify =
			INGEST_LIMITS.identify.address.burst /
			INGEST_LIMITS.identify.address.perMinute;
		expect(identify).toBeLessThanOrEqual(60);
	});
});
