import { describe, expect, it } from "vitest";
import {
	createBodySlots,
	DEFAULT_BODY_SLOTS,
	STRIPE_IPV6_ALLOCATION_PREFIX,
} from "./body-slots.js";
import { STRIPE_WEBHOOK_ADDRESSES } from "./webhook-addresses.js";

/**
 * The slots for bodies in flight of the Stripe webhook (#29, review). The
 * server holds at most `total` bodies at once, and one client address at
 * most `perAddress` of them, so one address can never take the slots
 * Stripe's deliveries need. An address that is not globally routable has no
 * share of its own, as in the ingest limits of #66.
 */

const A = "203.0.113.7";
const B = "198.51.100.9";

describe("the body slots of the Stripe webhook (#29)", () => {
	it("gives one address at most its share, and another address the rest", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 4 });
		const held = Array.from({ length: 4 }, () => slots.take(A));
		expect(held.map((slot) => slot.ok)).toEqual([true, true, true, true]);
		expect(slots.take(A)).toEqual({ ok: false, reason: "address" });
		expect(slots.take(B).ok).toBe(true);
		expect(slots.held()).toBe(5);
	});

	it("refuses everyone once the server's cap is full", () => {
		const slots = createBodySlots({ shared: 6, perAddress: 4 });
		for (let i = 0; i < 6; i++) {
			expect(slots.take(`203.0.113.${i + 1}`).ok).toBe(true);
		}
		expect(slots.take("203.0.113.99")).toEqual({ ok: false, reason: "server" });
	});

	it("frees a slot when it is released, once, and forgets the address when it holds none", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 1 });
		const first = slots.take(A);
		if (!first.ok) throw new Error("No slot.");
		expect(slots.take(A).ok).toBe(false);
		first.release();
		first.release();
		expect(slots.held()).toBe(0);
		expect(slots.addresses()).toBe(0);
		expect(slots.take(A).ok).toBe(true);
	});

	it("gives an address that is not globally routable no share of its own, only the server's cap", () => {
		for (const shared of [
			"10.0.0.5",
			"127.0.0.1",
			"192.168.1.2",
			"::1",
			"fd00::1",
			"",
		]) {
			const slots = createBodySlots({ shared: 6, perAddress: 2 });
			for (let i = 0; i < 6; i++) {
				expect(slots.take(shared).ok, `${shared} ${i}`).toBe(true);
			}
			expect(slots.take(shared)).toEqual({ ok: false, reason: "server" });
			expect(slots.addresses()).toBe(0);
		}
	});

	it("counts every address of one IPv6 /64 as one", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 4 });
		const taken = Array.from(
			{ length: 12 },
			(_, i) => slots.take(`2001:db8:1:2::${(i + 1).toString(16)}`).ok,
		);
		expect(taken.filter(Boolean)).toHaveLength(4);
		expect(slots.held()).toBe(4);
		expect(slots.addresses()).toBe(1);
	});

	it("keys an IPv6 address by its /48 (#243)", () => {
		expect(STRIPE_IPV6_ALLOCATION_PREFIX).toBe(48);
	});

	it("gives four /64s inside one /56 one share, not four (#243)", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 4 });
		for (const sixtyFour of ["200", "201", "202", "203"]) {
			expect(slots.take(`2001:db8:1:${sixtyFour}::1`).ok, sixtyFour).toBe(true);
		}
		expect(slots.take("2001:db8:1:2ff::1")).toEqual({
			ok: false,
			reason: "address",
		});
		expect(slots.addresses()).toBe(1);
	});

	it("gives every /56 inside one /48 the same share (#243)", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 4 });
		const taken = Array.from(
			{ length: 16 },
			(_, i) => slots.take(`2001:db8:1:${(i * 256).toString(16)}::1`).ok,
		);
		expect(taken.filter(Boolean)).toHaveLength(4);
		expect(slots.held()).toBe(4);
	});

	it("gives two /48s their own shares (#243)", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 2 });
		expect(slots.take("2001:db8:1:2::1").ok).toBe(true);
		expect(slots.take("2001:db8:1:3::1").ok).toBe(true);
		expect(slots.take("2001:db8:1:4::1").ok).toBe(false);
		expect(slots.take("2001:db8:2:2::1").ok).toBe(true);
		expect(slots.take("2001:db8:2:3::1").ok).toBe(true);
		expect(slots.take("2001:db8:2:4::1").ok).toBe(false);
		expect(slots.addresses()).toBe(2);
	});

	it("counts an IPv4-mapped IPv6 address as the IPv4 address it holds", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 2 });
		expect(slots.take(`::ffff:${A}`).ok).toBe(true);
		expect(slots.take("::ffff:cb00:7107").ok).toBe(true);
		expect(slots.take(A)).toEqual({ ok: false, reason: "address" });
		expect(slots.addresses()).toBe(1);
		// IPv4 addresses next to each other keep their own shares, as before.
		expect(slots.take("203.0.113.8").ok).toBe(true);
	});

	it("keeps no address in the clear", () => {
		const slots = createBodySlots({ shared: 16, perAddress: 4 });
		slots.take(A);
		slots.take("2001:db8:1:2::1");
		const keys = slots.keysForTest();
		expect(keys).toHaveLength(2);
		for (const key of keys) {
			// A key is 22 random base64url characters, which can spell 2001 by
			// chance but never a dot or a colon, so the address in the clear is
			// looked for with its separators (#291).
			expect(key).not.toContain("203.0.113");
			expect(key).not.toContain("2001:db8");
			expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
		}
	});
});

/**
 * The kept slots (#318). Some slots only a client address on Stripe's
 * published list of webhook addresses can take, so strangers who fill every
 * shared slot still leave room for Stripe. The kept slots are added beside
 * the shared ones, so an address the list lacks meets exactly the rules it
 * met before.
 */
// Taken from the list, so a change to the list changes no test here.
const [STRIPE = "", STRIPE_TOO = ""] = STRIPE_WEBHOOK_ADDRESSES;

/** The IPv4 address with its last part moved by `step`. */
const beside = (address: string, step: number) => {
	const parts = address.split(".").map(Number);
	parts[3] = ((parts[3] ?? 0) + step + 256) % 256;
	return parts.join(".");
};

/** The IPv4-mapped IPv6 address in its hexadecimal form. */
const mappedHex = (address: string) => {
	const [a = 0, b = 0, c = 0, e = 0] = address.split(".").map(Number);
	return `::ffff:${((a << 8) | b).toString(16)}:${((c << 8) | e).toString(16)}`;
};

/** Sixteen strangers' addresses, each of them taking one shared slot. */
const strangers = (count: number) =>
	Array.from({ length: count }, (_, i) => `203.0.113.${i + 1}`);

describe("the kept slots of the Stripe webhook (#318)", () => {
	it("keeps 4 slots beside the 16 shared ones, and a share of 4", () => {
		expect(DEFAULT_BODY_SLOTS).toEqual({ shared: 16, kept: 4, perAddress: 4 });
	});

	it("still gives an address on Stripe's list a slot when strangers hold every shared slot", () => {
		const slots = createBodySlots();
		for (const stranger of strangers(16)) {
			expect(slots.take(stranger).ok, stranger).toBe(true);
		}
		expect(slots.take("203.0.113.99")).toEqual({ ok: false, reason: "server" });
		expect(slots.take(STRIPE).ok).toBe(true);
		expect(slots.held()).toBe(17);
		expect(slots.heldKept()).toBe(1);
	});

	it("never gives a kept slot to an address that is not on the list", () => {
		const slots = createBodySlots({ shared: 2, kept: 4, perAddress: 4 });
		expect(slots.take("203.0.113.1").ok).toBe(true);
		expect(slots.take("203.0.113.2").ok).toBe(true);
		// The address next to one of Stripe's, an address that is not globally
		// routable and an IPv6 address are all strangers.
		for (const stranger of [
			...[beside(STRIPE, 1), beside(STRIPE, -1)].filter(
				(near) => !STRIPE_WEBHOOK_ADDRESSES.includes(near),
			),
			"10.0.0.5",
			"2001:db8::1",
			"",
		]) {
			expect(slots.take(stranger), stranger).toEqual({
				ok: false,
				reason: "server",
			});
		}
		expect(slots.heldKept()).toBe(0);
	});

	it("matches an IPv4-mapped address of an address on the list", () => {
		const slots = createBodySlots({ shared: 1, kept: 4, perAddress: 4 });
		expect(slots.take("203.0.113.1").ok).toBe(true);
		expect(slots.take(`::ffff:${STRIPE}`).ok).toBe(true);
		expect(slots.take(mappedHex(STRIPE_TOO)).ok).toBe(true);
		expect(slots.heldKept()).toBe(2);
	});

	it("gives an address on the list a kept slot first, then a shared one", () => {
		const slots = createBodySlots({ shared: 16, kept: 2, perAddress: 4 });
		expect(slots.take(STRIPE).ok).toBe(true);
		expect(slots.take(STRIPE).ok).toBe(true);
		expect(slots.heldKept()).toBe(2);
		expect(slots.take(STRIPE).ok).toBe(true);
		expect(slots.heldKept()).toBe(2);
		expect(slots.held()).toBe(3);
	});

	it("gives an address on the list at most its share, across both pools", () => {
		const slots = createBodySlots({ shared: 16, kept: 4, perAddress: 4 });
		for (let i = 0; i < 4; i++)
			expect(slots.take(STRIPE).ok, `${i}`).toBe(true);
		expect(slots.take(STRIPE)).toEqual({ ok: false, reason: "address" });
		expect(slots.take(`::ffff:${STRIPE}`)).toEqual({
			ok: false,
			reason: "address",
		});
		// Another of Stripe's addresses still gets a slot, a shared one now.
		expect(slots.take(STRIPE_TOO).ok).toBe(true);
		expect(slots.heldKept()).toBe(4);
		expect(slots.held()).toBe(5);

		const small = createBodySlots({ shared: 16, kept: 4, perAddress: 2 });
		expect(small.take(STRIPE).ok).toBe(true);
		expect(small.take(STRIPE).ok).toBe(true);
		// The kept slots have room, and the share still says no.
		expect(small.take(STRIPE)).toEqual({ ok: false, reason: "address" });
		expect(small.heldKept()).toBe(2);
	});

	it("refuses an address on the list once every kept and shared slot is held", () => {
		const slots = createBodySlots({ shared: 2, kept: 2, perAddress: 4 });
		expect(slots.take("203.0.113.1").ok).toBe(true);
		expect(slots.take("203.0.113.2").ok).toBe(true);
		expect(slots.take(STRIPE).ok).toBe(true);
		expect(slots.take(STRIPE_TOO).ok).toBe(true);
		expect(slots.take(STRIPE)).toEqual({ ok: false, reason: "server" });
		expect(slots.held()).toBe(4);
	});

	it("frees a kept slot to the kept pool when it is released, once, and forgets the address", () => {
		const slots = createBodySlots({ shared: 1, kept: 1, perAddress: 4 });
		const stripe = slots.take(STRIPE);
		if (!stripe.ok) throw new Error("No slot.");
		expect(slots.heldKept()).toBe(1);
		// The shared slot is still free for a stranger.
		const stranger = slots.take("203.0.113.1");
		expect(stranger.ok).toBe(true);
		expect(slots.take(STRIPE_TOO)).toEqual({ ok: false, reason: "server" });
		stripe.release();
		stripe.release();
		expect(slots.heldKept()).toBe(0);
		expect(slots.held()).toBe(1);
		expect(slots.addresses()).toBe(1);
		// The freed slot is a kept one, so a stranger cannot have it.
		expect(slots.take("203.0.113.2")).toEqual({ ok: false, reason: "server" });
		expect(slots.take(STRIPE_TOO).ok).toBe(true);
	});

	it("frees a shared slot that an address on the list took to the shared pool", () => {
		const slots = createBodySlots({ shared: 1, kept: 1, perAddress: 4 });
		const kept = slots.take(STRIPE);
		const shared = slots.take(STRIPE);
		if (!kept.ok || !shared.ok) throw new Error("No slot.");
		shared.release();
		expect(slots.heldKept()).toBe(1);
		expect(slots.take("203.0.113.1").ok).toBe(true);
		kept.release();
		expect(slots.held()).toBe(1);
		expect(slots.heldKept()).toBe(0);
	});

	it("holds at most the shared and the kept slots, and as many keys", () => {
		const slots = createBodySlots();
		for (const stranger of strangers(40)) slots.take(stranger);
		for (const stripe of STRIPE_WEBHOOK_ADDRESSES) slots.take(stripe);
		expect(slots.held()).toBe(20);
		expect(slots.heldKept()).toBe(4);
		expect(slots.addresses()).toBeLessThanOrEqual(20);
		expect(slots.keysForTest()).toHaveLength(slots.addresses());
	});

	it("answers every address the list lacks as slots with no kept ones would, while a listed address holds a kept slot", () => {
		// Stripe gives seven days' notice of a new address. Until a release
		// lists it, it is a stranger, and a stranger meets the same 16 shared
		// slots and the same share it met with no kept slots at all.
		const now = createBodySlots({ shared: 16, kept: 4, perAddress: 4 });
		const before = createBodySlots({ shared: 16, kept: 0, perAddress: 4 });
		const added = "198.51.100.77";
		const sequence = [
			...Array.from({ length: 6 }, () => added),
			...strangers(14),
			added,
			STRIPE,
			added,
		];
		const answer = (
			slots: ReturnType<typeof createBodySlots>,
			address: string,
		) => {
			const slot = slots.take(address);
			return slot.ok ? "ok" : slot.reason;
		};
		const nowAnswers: string[] = [];
		const beforeAnswers: string[] = [];
		for (const address of sequence) {
			if (address === STRIPE) {
				// A delivery from a listed address takes a kept slot, and the
				// strangers' answers after it do not change.
				expect(now.take(STRIPE).ok).toBe(true);
				continue;
			}
			nowAnswers.push(answer(now, address));
			beforeAnswers.push(answer(before, address));
		}
		expect(nowAnswers).toEqual(beforeAnswers);
		expect(nowAnswers).toContain("server");
		expect(nowAnswers).toContain("address");
	});

	it("keeps no address in the clear for an address on the list either", () => {
		const slots = createBodySlots();
		slots.take(STRIPE);
		for (const key of slots.keysForTest()) {
			expect(key).not.toContain(STRIPE.split(".").slice(0, 2).join("."));
			expect(key).toMatch(/^[A-Za-z0-9_-]{22}$/);
		}
	});
});
