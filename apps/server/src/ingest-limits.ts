import { createHmac, randomBytes } from "node:crypto";
import {
	blockListOf,
	EVENT_LIMIT_KEYS,
	EVENT_LIMIT_SETTINGS,
	type EventLimitSetting,
	ipv6Words,
	normalizeAddress,
	SHARED_ADDRESS_RANGES,
} from "@folkstats/core";
import type { SiteSettings } from "./store/site-store.js";

/**
 * The limits on rate of `POST /api/event` (#66), and of `GET /api/event`
 * (#54). See "Ingest limits" in
 * docs/architecture.md.
 *
 * Token buckets. A bucket holds at most its burst and refills at its rate, a
 * request takes one token, and a request that finds the bucket empty is
 * dropped and counted. There are two for events, one for each site and one for
 * each client address on each site, and two more, tighter ones, for the
 * browser identify (#83), whose cost is a read of the site's identify secret
 * and a transaction, and two as tight for the ids of a page (#54,
 * `ids-route.ts`), whose cost is a read of an open session. The limits of
 * events are site settings, so a busy site can raise them. Those of the
 * identify and of the ids are fixed.
 *
 * The two kinds of bucket are taken at different points (the review of #66).
 * The address's bucket is looked at before the site is looked up, and a token
 * of it is taken by every request that costs a lookup, valid or not, so a
 * flood from one address costs no query. The site's bucket is taken only by
 * an event that passed every check that costs nothing, so events a stranger
 * gets refused (on another host, an excluded path, an identify with no proof)
 * spend none of what the site's real visitors need.
 *
 * Only an address that is globally routable has a bucket. An address of a
 * private network, loopback, link-local, carrier NAT, unique-local or the
 * unspecified address is a hop or a network many people share, not one
 * visitor, so it is limited by the site's bucket alone. Without
 * `METRICS_TRUSTED_PROXIES` every request of an install behind a proxy comes
 * from such an address. An IPv6 address is keyed by its /64, which one
 * subscriber usually holds whole. The Stripe webhook keys it by its /48
 * through the same function (#243, `stripe/body-slots.ts`).
 *
 * The address is used as the attempt limit of #164 uses it. It is hashed at
 * once, with the site key, by an HMAC-SHA-256 whose key is 32 random bytes
 * made when the limiter is made, at process start, and never written
 * anywhere. Only the first 16 bytes of the hash are kept, as the key of a map
 * in memory. No address and no hash is ever stored, logged or put in an
 * answer, and a restart forgets every bucket. The site key is in the hash so
 * that one address on two sites is two buckets with nothing in common.
 *
 * A bucket that has refilled to its burst is the same as no bucket, so it is
 * forgotten. The maps are swept every `sweepMs`, and once a second at most
 * while one is full. A map never holds more than `maxAddresses` entries. When
 * it is full, a new address is limited by its site's bucket alone and the map
 * does not grow.
 */

export interface Rate {
	perMinute: number;
	burst: number;
}

/**
 * The limits of events that a site may tune, with their defaults. They live
 * in `packages/core` since #82, so the config file's schema has the same
 * bounds.
 */
export { EVENT_LIMIT_KEYS, EVENT_LIMIT_SETTINGS, type EventLimitSetting };

/** A whole number inside the setting's bounds. */
export function isEventLimit(key: EventLimitSetting, value: unknown): boolean {
	const bounds = EVENT_LIMIT_SETTINGS[key];
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= bounds.min &&
		value <= bounds.max
	);
}

/**
 * The limits as stored settings hold them. A key that is missing, or holds a
 * value that is not a whole number inside its bounds, reads as its default.
 */
export function readEventLimits(
	stored: Record<string, unknown>,
): Record<EventLimitSetting, number> {
	return Object.fromEntries(
		EVENT_LIMIT_KEYS.map((key) => [
			key,
			isEventLimit(key, stored[key])
				? (stored[key] as number)
				: EVENT_LIMIT_SETTINGS[key].default,
		]),
	) as Record<EventLimitSetting, number>;
}

export const INGEST_LIMITS = {
	/** The browser identify, for each site and for each address on a site. Fixed. */
	identify: {
		site: { perMinute: 600, burst: 200 },
		address: { perMinute: 30, burst: 10 },
	},
	/**
	 * The ids of a page, `GET /api/event` (#54), whose cost is the read of an
	 * open session that memory may not hold. As tight as the identify's. Fixed.
	 */
	ids: {
		site: { perMinute: 600, burst: 200 },
		address: { perMinute: 30, burst: 10 },
	},
	/** The most address buckets each map holds, each kind apart. */
	maxAddresses: 100_000,
	/** The most site buckets each map holds. A site is one entry. */
	maxSites: 10_000,
	/** How often the maps forget the buckets that have refilled. */
	sweepMs: 10_000,
};

export type IngestLimitOptions = typeof INGEST_LIMITS;

/** How long a body may take to arrive before it is cut off and counted. */
export const BODY_TIME_LIMIT_MS = 5_000;

type EventSettings = Pick<SiteSettings, EventLimitSetting>;

export type LimitKind = "event" | "identify" | "ids";

/** A request refused by its address's bucket, with the site the bucket was made for. */
export interface AddressRefusal {
	reason: "address_rate" | "identify_address_rate" | "ids_address_rate";
	siteId: string | null;
}

export interface IngestLimiter {
	/**
	 * Before the site is looked up. The refusal when the bucket of this address
	 * for this site key is empty, or null. Takes nothing.
	 */
	peek(
		kind: LimitKind,
		siteKey: string,
		address: string,
	): AddressRefusal | null;
	/**
	 * After the lookup, for every request that made one. Takes a token of the
	 * address's bucket, made with the site's limits when it is new, or the
	 * refusal. `site` is null for a key no site has.
	 */
	takeAddress(
		kind: LimitKind,
		siteKey: string,
		address: string,
		site: { id: string; settings: EventSettings } | null,
	): AddressRefusal | null;
	/**
	 * Gives back one token of the site's bucket and one of the address's
	 * bucket, never past their burst, for an event that turned out to be a
	 * page view already counted from the other origin (#89). So a page that
	 * the script sends and the site's server reports spends one token of each,
	 * as a page from one of them does. Nothing else is ever given back. With
	 * `siteToo` false only the address's token is given back, for a page of
	 * the site's own traffic (#114), which never took a token of the site.
	 */
	giveBack(
		kind: LimitKind,
		siteKey: string,
		address: string,
		site: { id: string; settings: EventSettings },
		siteToo?: boolean,
	): void;
	/** After the checks that cost nothing. Takes a token of the site's bucket, or the refusal. */
	takeSite(
		kind: LimitKind,
		site: { id: string; settings: EventSettings },
	): "site_rate" | "identify_site_rate" | "ids_site_rate" | null;
	/** How many address buckets are held, of every kind together, for a test. */
	addresses(): number;
	/** The keys of the address buckets held, for a test that checks they are hashes. */
	keys(): string[];
}

/**
 * Addresses that are a hop or a network many people share, not one visitor.
 * The list lives in `packages/core`, because the `traffic_rules` check of
 * `doctor` (#273) reads the same one. IPv4-mapped IPv6 addresses are turned
 * into IPv4 before they are checked.
 */
const SHARED = blockListOf(SHARED_ADDRESS_RANGES);

/**
 * The network of `prefix` bits of an IPv6 address in the form
 * `normalizeAddress` gives, as the groups that hold those bits, the bits past
 * the prefix set to zero.
 */
function network(address: string, prefix: number): string {
	const groups = ipv6Words(address);
	const kept = Math.ceil(prefix / 16);
	return groups
		.slice(0, kept)
		.map((group, i) => {
			const bits = Math.min(16, prefix - i * 16);
			return (group & ((0xffff << (16 - bits)) & 0xffff)).toString(16);
		})
		.join(":");
}

/**
 * What an address is counted by, for the ingest limits and for the Stripe
 * webhook's share of bodies (#29, #243), the one place an address is reduced
 * before it is hashed. An IPv4 address whole, and an IPv4-mapped IPv6
 * address as the IPv4 address it holds. An IPv6 address by its network of
 * `v6Prefix` bits, the /64 unless the caller says otherwise. Null for an
 * address that is shared (above) and for text that is not an address, which
 * get no bucket or share of their own.
 */
export function addressBucketKey(text: string, v6Prefix = 64): string | null {
	if (!Number.isInteger(v6Prefix) || v6Prefix < 1 || v6Prefix > 128) {
		throw new Error("An IPv6 prefix is a whole number from 1 to 128.");
	}
	const address = normalizeAddress(text);
	if (address === null) return null;
	const v6 = address.includes(":");
	if (SHARED.check(address, v6 ? "ipv6" : "ipv4")) return null;
	return v6 ? `${network(address, v6Prefix)}::/${v6Prefix}` : address;
}

interface Bucket {
	tokens: number;
	at: number;
	/** Tokens a millisecond. Kept so a sweep knows when the bucket is full again. */
	rate: number;
	burst: number;
	/** The site a bucket of an address was made for, from its lookup, or null. */
	siteId: string | null;
}

/** A map of buckets with a cap on its size. */
function bucketMap(max: number, sweepMs: number, now: () => number) {
	const buckets = new Map<string, Bucket>();
	let swept = now();
	let sweptFull = Number.NEGATIVE_INFINITY;

	const refill = (bucket: Bucket, at: number) => {
		bucket.tokens = Math.min(
			bucket.burst,
			bucket.tokens + Math.max(0, at - bucket.at) * bucket.rate,
		);
		bucket.at = at;
	};
	const sweep = (at: number) => {
		for (const [key, bucket] of buckets) {
			refill(bucket, at);
			if (bucket.tokens >= bucket.burst) buckets.delete(key);
		}
		swept = at;
	};

	const perMs = (rate: Rate) => rate.perMinute / 60_000;

	/** The bucket of `key` refilled to `at` at the rate it holds, or undefined. */
	const peek = (key: string, at: number): Bucket | undefined => {
		if (at - swept >= sweepMs) sweep(at);
		const bucket = buckets.get(key);
		if (bucket !== undefined) refill(bucket, at);
		return bucket;
	};

	return {
		buckets,
		peek,
		/** The bucket of `key`, refilled to `at` and set to this rate, or undefined. */
		find(key: string, rate: Rate, at: number): Bucket | undefined {
			const bucket = peek(key, at);
			if (bucket === undefined) return undefined;
			// The site may have changed its limits since the last event.
			bucket.rate = perMs(rate);
			bucket.burst = rate.burst;
			bucket.tokens = Math.min(bucket.tokens, rate.burst);
			return bucket;
		},
		/** A new full bucket for `key`, or null when the map is full. */
		add(key: string, rate: Rate, at: number): Bucket | null {
			if (buckets.size >= max) {
				// Forget what has refilled, at most once a second, so a flood of
				// new addresses costs little.
				if (at - sweptFull < 1_000) return null;
				sweptFull = at;
				sweep(at);
				if (buckets.size >= max) return null;
			}
			const bucket = {
				tokens: rate.burst,
				at,
				rate: perMs(rate),
				burst: rate.burst,
				siteId: null,
			};
			buckets.set(key, bucket);
			return bucket;
		},
	};
}

export function eventRates(settings: EventSettings): {
	site: Rate;
	address: Rate;
} {
	return {
		site: {
			perMinute: settings.site_events_per_minute,
			burst: settings.site_event_burst,
		},
		address: {
			perMinute: settings.address_events_per_minute,
			burst: settings.address_event_burst,
		},
	};
}

/** The limits of a key no site has, which are the defaults. */
const DEFAULT_EVENT_RATES = eventRates(readEventLimits({}));

export function createIngestLimiter(
	options: IngestLimitOptions = INGEST_LIMITS,
	now: () => number = Date.now,
): IngestLimiter {
	const key = randomBytes(32);
	const maps = {
		event: {
			sites: bucketMap(options.maxSites, options.sweepMs, now),
			addresses: bucketMap(options.maxAddresses, options.sweepMs, now),
		},
		identify: {
			sites: bucketMap(options.maxSites, options.sweepMs, now),
			addresses: bucketMap(options.maxAddresses, options.sweepMs, now),
		},
		ids: {
			sites: bucketMap(options.maxSites, options.sweepMs, now),
			addresses: bucketMap(options.maxAddresses, options.sweepMs, now),
		},
	};

	/** The address is used on this line and not kept. Null for no bucket. */
	const hashed = (siteKey: string, address: string): string | null => {
		const bucketKey = addressBucketKey(address);
		if (bucketKey === null) return null;
		return createHmac("sha256", key)
			.update(`${siteKey}\n${bucketKey}`)
			.digest()
			.subarray(0, 16)
			.toString("base64url");
	};

	const rates = (
		kind: LimitKind,
		site: { settings: EventSettings } | null,
	): { site: Rate; address: Rate } =>
		kind === "identify"
			? options.identify
			: kind === "ids"
				? options.ids
				: site === null
					? DEFAULT_EVENT_RATES
					: eventRates(site.settings);

	const addressRefusal = (
		kind: LimitKind,
		siteId: string | null,
	): AddressRefusal => ({
		reason:
			kind === "identify"
				? "identify_address_rate"
				: kind === "ids"
					? "ids_address_rate"
					: "address_rate",
		siteId,
	});

	return {
		peek(kind, siteKey, address) {
			const hash = hashed(siteKey, address);
			if (hash === null) return null;
			const bucket = maps[kind].addresses.peek(hash, now());
			if (bucket === undefined || bucket.tokens >= 1) return null;
			return addressRefusal(kind, bucket.siteId);
		},
		takeAddress(kind, siteKey, address, site) {
			const hash = hashed(siteKey, address);
			if (hash === null) return null;
			const at = now();
			const rate = rates(kind, site).address;
			const map = maps[kind].addresses;
			// Full: this address is limited by its site's bucket alone.
			const bucket = map.find(hash, rate, at) ?? map.add(hash, rate, at);
			if (bucket === null) return null;
			bucket.siteId = site?.id ?? null;
			if (bucket.tokens < 1) return addressRefusal(kind, bucket.siteId);
			bucket.tokens -= 1;
			return null;
		},
		giveBack(kind, siteKey, address, site, siteToo = true) {
			const at = now();
			const back = (bucket: Bucket | undefined) => {
				if (bucket !== undefined) {
					bucket.tokens = Math.min(bucket.burst, bucket.tokens + 1);
				}
			};
			if (siteToo) back(maps[kind].sites.peek(site.id, at));
			const hash = hashed(siteKey, address);
			if (hash !== null) back(maps[kind].addresses.peek(hash, at));
		},
		takeSite(kind, site) {
			const at = now();
			const rate = rates(kind, site).site;
			const map = maps[kind].sites;
			// The site map holds every site of an install of the target size. A
			// site it cannot hold is limited by its address buckets alone.
			const bucket = map.find(site.id, rate, at) ?? map.add(site.id, rate, at);
			if (bucket === null) return null;
			if (bucket.tokens < 1) {
				return kind === "identify"
					? "identify_site_rate"
					: kind === "ids"
						? "ids_site_rate"
						: "site_rate";
			}
			bucket.tokens -= 1;
			return null;
		},
		addresses: () =>
			maps.event.addresses.buckets.size +
			maps.identify.addresses.buckets.size +
			maps.ids.addresses.buckets.size,
		keys: () => [
			...maps.event.addresses.buckets.keys(),
			...maps.identify.addresses.buckets.keys(),
			...maps.ids.addresses.buckets.keys(),
		],
	};
}
