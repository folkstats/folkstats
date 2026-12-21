import { describe, expect, it, vi } from "vitest";
import {
	AUTH_IPV6_PREFIX,
	AUTH_LIMITS,
	createAttemptLimits,
} from "./rate-limit.js";

describe("one window of attempts", () => {
	// One client, so only its minute counts.
	const one = {
		perClient: 3,
		install: 1_000,
		windowMs: 1_000,
		perClientDay: 1_000,
		installDay: 1_000,
		dayMs: 24_000,
		maxClients: 10,
	};

	it("allows the attempts of a window, refuses the next, and allows again once the window has moved", () => {
		let now = 1_000_000;
		const limit = createAttemptLimits(one, () => now);
		expect(limit.take("198.51.100.1")).toBe(true);
		now += 100;
		expect(limit.take("198.51.100.1")).toBe(true);
		now += 100;
		expect(limit.take("198.51.100.1")).toBe(true);
		expect(limit.take("198.51.100.1")).toBe(false);
		// The first attempt leaves the window 1000 ms after it was made.
		now = 1_000_999;
		expect(limit.take("198.51.100.1")).toBe(false);
		now = 1_001_000;
		expect(limit.take("198.51.100.1")).toBe(true);
		expect(limit.take("198.51.100.1")).toBe(false);
	});

	it("does not count a refused attempt, so a flood ends a window after it stops", () => {
		let now = 0;
		const limit = createAttemptLimits({ ...one, perClient: 2 }, () => now);
		limit.take("198.51.100.1");
		limit.take("198.51.100.1");
		for (let i = 0; i < 100; i++) {
			now += 5;
			expect(limit.take("198.51.100.1")).toBe(false);
		}
		now = 1_000;
		expect(limit.take("198.51.100.1")).toBe(true);
	});
});

describe("the limit for each client and for the whole install (#164)", () => {
	const options = {
		perClient: 3,
		install: 7,
		windowMs: 1_000,
		perClientDay: 1_000,
		installDay: 1_000,
		dayMs: 24_000,
		maxClients: 4,
	};

	it("is 10 a minute and 240 a day for each client and 60 a minute and 1,440 a day for the install, over at most 10,000 clients, by default", () => {
		expect(AUTH_LIMITS).toEqual({
			perClient: 10,
			install: 60,
			windowMs: 60_000,
			perClientDay: 240,
			installDay: 1_440,
			dayMs: 86_400_000,
			maxClients: 10_000,
		});
		// Six clients fill the install's cap over a minute and over a day alike.
		expect(AUTH_LIMITS.install / AUTH_LIMITS.perClient).toBe(6);
		expect(AUTH_LIMITS.installDay / AUTH_LIMITS.perClientDay).toBe(6);
	});

	it("does not let one client's flood stop another client", () => {
		let now = 0;
		const limits = createAttemptLimits(options, () => now);
		for (let i = 0; i < 3; i++) expect(limits.take("198.51.100.1")).toBe(true);
		for (let i = 0; i < 50; i++) {
			now += 5;
			expect(limits.take("198.51.100.1")).toBe(false);
		}
		expect(limits.take("198.51.100.2")).toBe(true);
		now = 1_000;
		expect(limits.take("198.51.100.1")).toBe(true);
	});

	it("still holds the install to its cap across many clients", () => {
		const limits = createAttemptLimits(
			{ ...options, maxClients: 100 },
			() => 0,
		);
		const allowed = Array.from({ length: 20 }, (_, i) =>
			limits.take(`198.51.100.${i}`),
		).filter(Boolean).length;
		expect(allowed).toBe(7);
	});

	it("never holds more clients than its bound, and a new client then falls under the install cap only", () => {
		let now = 0;
		const limits = createAttemptLimits({ ...options, install: 100 }, () => now);
		for (let i = 0; i < 4; i++) limits.take(`203.0.113.${i}`);
		expect(limits.clients()).toBe(4);
		// A fifth client is not held, and is limited by the install cap alone.
		for (let i = 0; i < 6; i++) expect(limits.take("203.0.113.99")).toBe(true);
		expect(limits.clients()).toBe(4);
		// Once the day has passed, the old entries are forgotten (#341).
		now = 24_000;
		limits.take("203.0.113.50");
		expect(limits.clients()).toBe(1);
	});

	it("holds a keyed hash of the address and never the address", () => {
		const limits = createAttemptLimits(options, () => 0);
		limits.take("198.51.100.77");
		const held = limits.keys();
		expect(held).toHaveLength(1);
		expect(held[0]).toMatch(/^[0-9a-f]{64}$/);
		expect(held[0]).not.toContain("198.51.100.77");
		// The key is made for each limiter, so another one hashes another way.
		const other = createAttemptLimits(options, () => 0);
		other.take("198.51.100.77");
		expect(other.keys()[0]).not.toBe(held[0]);
	});
});

describe("a client is its address, or its IPv6 /48 (#317)", () => {
	const options = {
		perClient: 3,
		install: 1_000,
		windowMs: 1_000,
		perClientDay: 1_000,
		installDay: 1_000,
		dayMs: 24_000,
		maxClients: 1_000,
	};

	it("counts an IPv6 address by its /48", () => {
		expect(AUTH_IPV6_PREFIX).toBe(48);
	});

	it("gives many addresses of one /48, across its /64s, one limit", () => {
		const limits = createAttemptLimits(options, () => 0);
		const addresses = Array.from(
			{ length: 40 },
			(_, i) =>
				`2001:db8:1:${(i * 1_637).toString(16)}::${(i + 1).toString(16)}`,
		);
		const allowed = addresses.filter((address) => limits.take(address));
		expect(allowed).toHaveLength(3);
		expect(limits.clients()).toBe(1);
	});

	it("keeps two /48s apart, the neighbouring ones too", () => {
		const limits = createAttemptLimits(options, () => 0);
		for (let i = 0; i < 3; i++) {
			expect(limits.take(`2001:db8:1:ffff::${i + 1}`)).toBe(true);
		}
		expect(limits.take("2001:db8:1::99")).toBe(false);
		for (let i = 0; i < 3; i++) {
			expect(limits.take(`2001:db8:2::${i + 1}`)).toBe(true);
		}
		expect(limits.take("2001:db8:0:ffff::1")).toBe(true);
		expect(limits.clients()).toBe(3);
	});

	it("counts an IPv4-mapped address, written either way, as the IPv4 address it holds", () => {
		const limits = createAttemptLimits(options, () => 0);
		expect(limits.take("::ffff:198.51.100.7")).toBe(true);
		expect(limits.take("::ffff:c633:6407")).toBe(true);
		expect(limits.take("198.51.100.7")).toBe(true);
		expect(limits.take("198.51.100.7")).toBe(false);
		expect(limits.take("::ffff:198.51.100.7")).toBe(false);
		expect(limits.clients()).toBe(1);
	});

	it("keeps an IPv4 address whole, so two in one /24 are two clients", () => {
		const limits = createAttemptLimits(options, () => 0);
		for (let i = 0; i < 3; i++) expect(limits.take("198.51.100.7")).toBe(true);
		expect(limits.take("198.51.100.7")).toBe(false);
		for (let i = 0; i < 3; i++) expect(limits.take("198.51.100.8")).toBe(true);
		expect(limits.clients()).toBe(2);
	});

	it("limits an address that is not globally routable by itself, and never lets it pass", () => {
		const limits = createAttemptLimits(options, () => 0);
		// Docker's gateway, which is how every client looks behind a proxy that
		// is not trusted.
		for (let i = 0; i < 3; i++) expect(limits.take("172.17.0.1")).toBe(true);
		expect(limits.take("172.17.0.1")).toBe(false);
		expect(limits.take("::ffff:172.17.0.1")).toBe(false);
		expect(limits.take("172.17.0.2")).toBe(true);
		for (let i = 0; i < 3; i++) expect(limits.take("::1")).toBe(true);
		expect(limits.take("::1")).toBe(false);
		// A unique-local address stays whole, as before, and is not reduced.
		for (let i = 0; i < 3; i++) expect(limits.take("fd00::1")).toBe(true);
		expect(limits.take("fd00::1")).toBe(false);
		expect(limits.take("fd00::2")).toBe(true);
		// A socket with no address is one client too.
		for (let i = 0; i < 3; i++) expect(limits.take("")).toBe(true);
		expect(limits.take("")).toBe(false);
	});

	it("still holds one keyed hash for a /48, and never the address", () => {
		const limits = createAttemptLimits(options, () => 0);
		limits.take("2001:db8:1:2::3");
		limits.take("2001:db8:1:4::5");
		const held = limits.keys();
		expect(held).toHaveLength(1);
		expect(held[0]).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("the day window, for each client and for the whole install (#341)", () => {
	// A "minute" of 1 s and a "day" of 24 s, counted in 24 buckets of 1 s.
	const options = {
		perClient: 3,
		install: 7,
		windowMs: 1_000,
		perClientDay: 1_000,
		installDay: 20,
		dayMs: 24_000,
		maxClients: 1_000,
	};
	let next = 0;
	const fresh = () => `198.51.100.${next++ % 250}`;

	it("lets exactly the install's day cap through across many minutes and clients, and opens again a day later", () => {
		let now = 0;
		const limits = createAttemptLimits(options, () => now);
		let allowed = 0;
		for (let minute = 0; minute < 24; minute++) {
			now = minute * 1_000;
			for (let i = 0; i < 10; i++) {
				if (limits.take(fresh())) allowed++;
			}
		}
		expect(allowed).toBe(20);
		now = 23_999;
		expect(limits.take(fresh())).toBe(false);
		// The first minute's 7 leave the day with its bucket.
		now = 24_000;
		let again = 0;
		for (let i = 0; i < 10; i++) if (limits.take(fresh())) again++;
		expect(again).toBe(7);
	});

	it("lets exactly a client's day cap through across many minutes, and keeps it apart from another client", () => {
		let now = 0;
		const limits = createAttemptLimits(
			{ ...options, install: 100, installDay: 1_000, perClientDay: 7 },
			() => now,
		);
		let allowed = 0;
		for (let minute = 0; minute < 24; minute++) {
			now = minute * 1_000;
			for (let i = 0; i < 5; i++) {
				if (limits.take("203.0.113.5")) allowed++;
			}
		}
		expect(allowed).toBe(7);
		expect(limits.take("203.0.113.6")).toBe(true);
		now = 24_000;
		expect(limits.take("203.0.113.5")).toBe(true);
	});

	it("counts an attempt that one window refuses in no window", () => {
		let now = 0;
		const limits = createAttemptLimits(
			{ ...options, install: 100, perClientDay: 3 },
			() => now,
		);
		for (let i = 0; i < 3; i++) expect(limits.take("203.0.113.5")).toBe(true);
		now = 1_000;
		// Refused by the client's day cap, 200 times. The install's windows
		// count none of them.
		for (let i = 0; i < 200; i++)
			expect(limits.take("203.0.113.5")).toBe(false);
		let others = 0;
		for (let i = 0; i < 30; i++) if (limits.take(`198.51.100.${i}`)) others++;
		// 20 for the install's day, less the 3 the first client used.
		expect(others).toBe(17);
		// Refused by the install's day cap. The client's minute counts none.
		for (let i = 0; i < 50; i++) expect(limits.take("192.0.2.1")).toBe(false);
		now = 24_000;
		for (let i = 0; i < 3; i++) expect(limits.take("192.0.2.1")).toBe(true);
	});

	it("leaves the install's minute untouched by an attempt the install's day refuses", () => {
		let now = 0;
		const limits = createAttemptLimits(
			{ ...options, perClient: 100 },
			() => now,
		);
		let allowed = 0;
		for (const at of [0, 1_000, 2_000]) {
			now = at;
			for (let i = 0; i < 7; i++) if (limits.take(fresh())) allowed++;
		}
		expect(allowed).toBe(20);
		// The day is full. Fifty attempts in the last moment of it are refused.
		now = 23_900;
		for (let i = 0; i < 50; i++) expect(limits.take(fresh())).toBe(false);
		// The first minute's 7 leave the day, and the minute has room for 7.
		now = 24_000;
		let again = 0;
		for (let i = 0; i < 10; i++) if (limits.take(fresh())) again++;
		expect(again).toBe(7);
	});

	it("forgets clients at their bucket boundaries even when the route stays idle", () => {
		vi.useFakeTimers({ now: 500 });
		try {
			const limits = createAttemptLimits(options);
			expect(vi.getTimerCount()).toBe(0);
			limits.take("203.0.113.5");
			vi.advanceTimersByTime(1_000);
			limits.take("203.0.113.6");
			vi.advanceTimersByTime(22_499);
			expect(limits.clients()).toBe(2);
			vi.advanceTimersByTime(1);
			expect(limits.clients()).toBe(1);
			expect(vi.getTimerCount()).toBe(1);
			vi.advanceTimersByTime(1_000);
			expect(limits.keys()).toEqual([]);
			expect(vi.getTimerCount()).toBe(0);
			limits.take("203.0.113.7");
			expect(vi.getTimerCount()).toBe(1);
			vi.advanceTimersByTime(options.dayMs);
			expect(limits.clients()).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("holds a client for a day after its last attempt, and then forgets it", () => {
		let now = 0;
		const limits = createAttemptLimits(options, () => now);
		limits.take("203.0.113.5");
		now = 5_000;
		limits.take("203.0.113.6");
		expect(limits.clients()).toBe(2);
		now = 24_000;
		limits.take("203.0.113.7");
		expect(limits.clients()).toBe(2);
		now = 29_000;
		limits.take("203.0.113.8");
		expect(limits.clients()).toBe(2);
	});

	it("never holds more clients than the install's day cap", () => {
		let now = 0;
		const limits = createAttemptLimits(
			{ ...options, perClient: 1, install: 1_000, maxClients: 10_000 },
			() => now,
		);
		let most = 0;
		for (let step = 0; step < 2_000; step++) {
			now = step * 50;
			limits.take(`2001:db8:${step.toString(16)}::1`);
			most = Math.max(most, limits.clients());
		}
		expect(most).toBe(20);
	});
});

describe("a successful sign-in gives back only its own day counts (#367)", () => {
	const a = "192.0.2.1";
	const b = "192.0.2.2";
	const options = {
		...AUTH_LIMITS,
		dayMs: 24_000,
		windowMs: 100,
		perClientDay: 2,
		installDay: 3,
	};

	it("holds both places while the checks run, then gives each back once, even out of order", () => {
		const limits = createAttemptLimits(options, () => 0);
		expect(limits.take(a)).toBe(true);
		const first = limits.reserve(a);
		const second = limits.reserve(b);
		expect(limits.reserve(a)).toBeNull();
		expect(limits.reserve(b)).toBeNull();
		second?.();
		first?.();
		first?.();
		expect(limits.take(a)).toBe(true);
		expect(limits.take(a)).toBe(false);
		expect(limits.take(b)).toBe(true);
		expect(limits.take(b)).toBe(false);
	});

	it("gives back only the install count when the client map was full", () => {
		const limits = createAttemptLimits(
			{ ...options, maxClients: 1, installDay: 2 },
			() => 0,
		);
		expect(limits.take(a)).toBe(true);
		const done = limits.reserve(b);
		expect(limits.take(b)).toBe(false);
		done?.();
		expect(limits.take(b)).toBe(true);
		expect(limits.take(a)).toBe(false);
		expect(limits.clients()).toBe(1);
	});

	it("returns the old hour while a later failure stays counted in both days", () => {
		let now = 900;
		const limits = createAttemptLimits(
			{ ...options, installDay: 2 },
			() => now,
		);
		const done = limits.reserve(a);
		now = 1_100;
		expect(limits.take(a)).toBe(true);
		done?.();
		now = 24_000;
		expect(limits.take(a)).toBe(true);
		expect(limits.take(b)).toBe(false);
	});

	it("cannot debit a replacement bucket after a delayed success", () => {
		let now = 0;
		const limits = createAttemptLimits(options, () => now);
		const done = limits.reserve(a);
		now = 1_000;
		expect(limits.take(a)).toBe(true);
		now = options.dayMs;
		expect(limits.take(a)).toBe(true);
		done?.();
		expect(limits.take(a)).toBe(false);
		expect(limits.take(b)).toBe(true);
		expect(limits.take(b)).toBe(false);
	});

	it("keeps both minute limits across an hour and forgets idle successes once the minute ends", () => {
		vi.useFakeTimers({ now: 950 });
		try {
			const limits = createAttemptLimits({
				...options,
				perClient: 1,
				install: 2,
			});
			limits.reserve(a)?.();
			vi.advanceTimersByTime(50);
			expect(limits.take(a)).toBe(false);
			limits.reserve(b)?.();
			expect(limits.take("192.0.2.3")).toBe(false);
			vi.advanceTimersByTime(50);
			expect(limits.clients()).toBe(1);
			vi.advanceTimersByTime(50);
			expect(limits.clients()).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
