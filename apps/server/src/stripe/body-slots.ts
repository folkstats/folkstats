import { createHmac, randomBytes } from "node:crypto";
import { normalizeAddress } from "@folkstats/core";
import { addressBucketKey } from "../ingest-limits.js";
import { STRIPE_WEBHOOK_ADDRESSES } from "./webhook-addresses.js";

/**
 * The slots for bodies in flight of the Stripe webhook (#29, review). The
 * server reads or holds at most `shared` bodies at once from any client, and
 * one client address at most `perAddress` of them, so one address can never
 * take the slots Stripe's deliveries need. Beside them are `kept` slots that
 * only a client address on Stripe's published list of webhook addresses can
 * take (#318, `webhook-addresses.ts`), so strangers who fill every shared
 * slot still leave room for Stripe. All of it is decided before anything is
 * read and before anything about the site is known.
 *
 * The kept slots (#318).
 *
 * - They are added beside the shared ones, not carved out of them, so an
 *   address the list lacks, such as one Stripe adds before a release lists
 *   it, meets exactly the 16 shared slots and the share it met before.
 * - An address on the list takes a kept slot first and a shared one when the
 *   kept slots are held. Every other address takes only shared slots.
 * - The share counts both pools together, so an address on the list holds at
 *   most `perAddress` in all, as before.
 * - The address is compared with the list after `normalizeAddress`, so an
 *   IPv4-mapped address matches. It comes from `clientAddress`, which reads
 *   `X-Forwarded-For` only from a trusted proxy, so a stranger cannot claim
 *   one of Stripe's addresses. Behind a proxy that is not trusted every
 *   request looks like the proxy, and the kept slots do nothing.
 * - A kept slot only lets a body be read. The signature check is the same.
 *   Stripe's addresses deliver for every Stripe account, so anyone with one
 *   can make Stripe send events here and take kept slots with them. Stripe
 *   sends those bodies at its own pace, so they cannot stall a body, but the
 *   route holds a slot from before the body is read until the answer is
 *   made, which includes the site and secrets lookups before the signature
 *   check (#351 is to release it sooner). See "Bursts and addresses" in
 *   docs/stripe-notes.md for what that costs and what the kept slots
 *   promise.
 *
 * The address is reduced as the ingest limits of #66 reduce it, through
 * `addressBucketKey`. An IPv4 address counts whole, and an IPv4-mapped IPv6
 * address as the IPv4 address it holds. An address that is not globally
 * routable (a private network, loopback, link-local, carrier NAT,
 * unique-local or unspecified, which is what every client looks like behind
 * a proxy that is not trusted) has no share of its own and meets only the
 * server's cap, so a misconfigured proxy cannot shrink the cap for everyone
 * to one share.
 *
 * An IPv6 address counts by its /48 (#243), not by its /64 as in the ingest
 * limits. The /48 is the block a free tunnel broker hands out routed, and
 * wider than what a home line or a cloud network gets by default, so a share for each /64 or /56 would let one free account fill
 * every slot. It is a price and not the boundary of one person. One person
 * can hold several /48s, from several tunnels or several cloud networks, and
 * several /48s or several IPv4 addresses can still fill the server's 16
 * slots (#318). No real delivery comes over IPv6, because every address
 * Stripe publishes for its webhook is IPv4, so the wider share falls only
 * on strangers and on the operator's own tools that reach the route over
 * IPv6. The facts and their dates are in "Bursts and addresses" in
 * docs/stripe-notes.md. If Stripe ever publishes IPv6 addresses for its
 * webhook, this prefix is decided again.
 *
 * On a host with only IPv6 behind NAT64 or SIIT, every IPv4 client, Stripe
 * included, arrives inside one translation /96 and so counts as one /48.
 * Nothing reads the IPv4 address out of it yet (#329).
 *
 * The reduced address is hashed at once by an HMAC-SHA-256 whose key is 32
 * random bytes made when the slots are made, at process start, and never
 * written. Only the first 16 bytes of the hash are kept, as the key of a map
 * in memory, and only while that address or /48 has a body in
 * flight, which is the time a request takes from before its body is read
 * until its answer is made. The entry is forgotten when its last slot is
 * released, so the map has at most `shared` plus `kept` keys. Whether the
 * address is on Stripe's list is decided in memory and not kept. No address
 * and no hash is ever stored, logged or put in an answer.
 */

/** The prefix an IPv6 address is counted by (#243). */
export const STRIPE_IPV6_ALLOCATION_PREFIX = 48;

/**
 * 16 shared slots and a share of 4, as since #29. 4 kept slots, one
 * address's share, because the notes assume fewer than 4 deliveries at once
 * from one of Stripe's addresses. At 1 MiB a body that is at most 20 MiB
 * held.
 */
export const DEFAULT_BODY_SLOTS = {
	shared: 16,
	kept: 4,
	perAddress: 4,
} as const;

export type Slot =
	| { ok: true; release(): void }
	| { ok: false; reason: "server" | "address" };

export interface BodySlots {
	/** A slot for a body from this address, or why there is none. */
	take(address: string): Slot;
	/** Slots held now, for the whole server, kept and shared. */
	held(): number;
	/** Kept slots held now (#318). */
	heldKept(): number;
	/** Addresses that hold a slot now. */
	addresses(): number;
	/** The keys of the map, for a test that checks no address is kept. */
	keysForTest(): string[];
}

export function createBodySlots(
	options: {
		shared?: number;
		kept?: number;
		perAddress?: number;
		/** Who may take the kept slots. Defaults to Stripe's published list. */
		keptFor?: readonly string[];
	} = {},
): BodySlots {
	const shared = options.shared ?? DEFAULT_BODY_SLOTS.shared;
	const kept = options.kept ?? DEFAULT_BODY_SLOTS.kept;
	const perAddress = options.perAddress ?? DEFAULT_BODY_SLOTS.perAddress;
	const listed = new Set(
		(options.keptFor ?? STRIPE_WEBHOOK_ADDRESSES).map((entry) => {
			const normal = normalizeAddress(entry);
			if (normal === null) throw new Error("A kept address is not an address.");
			return normal;
		}),
	);
	const key = randomBytes(32);
	const byAddress = new Map<string, number>();
	let heldShared = 0;
	let heldKept = 0;

	/** True when the address may take a kept slot. Not kept. */
	const onList = (address: string): boolean => {
		const normal = normalizeAddress(address);
		return normal !== null && listed.has(normal);
	};

	/** The address is used on this line and not kept. Null for no share of its own. */
	const hashed = (address: string): string | null => {
		const bucketKey = addressBucketKey(address, STRIPE_IPV6_ALLOCATION_PREFIX);
		if (bucketKey === null) return null;
		return createHmac("sha256", key)
			.update(bucketKey)
			.digest()
			.subarray(0, 16)
			.toString("base64url");
	};

	return {
		take(address) {
			const pool =
				heldKept < kept && onList(address)
					? "kept"
					: heldShared < shared
						? "shared"
						: null;
			if (pool === null) return { ok: false, reason: "server" };
			const id = hashed(address);
			if (id !== null && (byAddress.get(id) ?? 0) >= perAddress) {
				return { ok: false, reason: "address" };
			}
			if (pool === "kept") heldKept += 1;
			else heldShared += 1;
			if (id !== null) byAddress.set(id, (byAddress.get(id) ?? 0) + 1);
			let released = false;
			return {
				ok: true,
				release() {
					if (released) return;
					released = true;
					if (pool === "kept") heldKept -= 1;
					else heldShared -= 1;
					if (id === null) return;
					const left = (byAddress.get(id) ?? 1) - 1;
					if (left <= 0) byAddress.delete(id);
					else byAddress.set(id, left);
				},
			};
		},
		held: () => heldShared + heldKept,
		heldKept: () => heldKept,
		addresses: () => byAddress.size,
		keysForTest: () => [...byAddress.keys()],
	};
}
