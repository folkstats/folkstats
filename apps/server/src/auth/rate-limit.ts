import { createHmac, randomBytes } from "node:crypto";
import { normalizeAddress } from "@folkstats/core";
import { addressBucketKey } from "../ingest-limits.js";

/**
 * The attempt limits of the claim and the sign-in (#47, #164, #341).
 *
 * Each route has four. For each client, 10 in a sliding minute and 240 in
 * the last day, so a stranger who floods the sign-in cannot keep the owner
 * out alone. For the whole install, 60 in a minute and 1,440 in a day, which
 * bound guessing from many addresses at once. The day bounds guessing over
 * hours to 1,440 passwords a day, where the minute alone let through 86,400.
 * Six clients fill the install's cap in either window, as before. Every
 * window is checked before any counts, so an attempt that one window refuses
 * is counted by none, and a limit opens again once the attempts it counted
 * have left its window. All of it is held in memory and a restart of the
 * server forgets it, which is the owner's way out of a lockout that a
 * stranger left behind. The facts and the trade are in "The attempt limit"
 * in docs/architecture.md.
 *
 * The day is counted in 24 buckets of an hour, so an attempt leaves it
 * between 23 and 24 hours after it was made. At most 1,440 failed attempts fit in
 * any 23 hours, and up to 2,880 in some 24 hours (240 and 480 for one
 * client). The buckets line up with the clock's hours, so when one falls out
 * is public, and a stranger who keeps the day full keeps the owner out for
 * as long as they send. A bucket holds the hour it counts and a count, so a
 * client holds at most 24 buckets. A sign-in gives its day counts back
 * once the session exists. Both minute counts remain (#367).
 *
 * A client is known by an HMAC-SHA-256 of its address, reduced first by
 * `addressBucketKey` as the ingest limits and the Stripe webhook reduce it
 * (#317). An IPv4 address is kept whole, and an IPv4-mapped IPv6 address is
 * the IPv4 address it holds. An IPv6 address is its /48, so one person
 * cannot step through the addresses of their own allocation for a fresh
 * limit each time. Six clients fill the install's cap (60 divided by 10), and
 * a /48 is what a free tunnel broker hands out routed, so a narrower prefix
 * would give one stranger enough clients for nothing to keep the owner out.
 * An address that is not globally routable (a private
 * network, loopback, link-local, carrier NAT, unique-local, or no address at
 * all) gets no reduction and is a client of its own by its whole address,
 * as before. It is never let through with the install's cap alone, which
 * would let a stranger behind a proxy that hides clients guess six times as
 * fast. Behind such a proxy every person is one client either way, and the
 * way out is `METRICS_TRUSTED_PROXIES`.
 *
 * The HMAC's key is 32 random
 * bytes made when the limiter is made, at process start, and never written
 * anywhere, so the hash means nothing outside this process and dies with it.
 * The address itself is hashed at once and not kept. No address and no hash
 * is ever logged or put in an answer. An entry is forgotten once the
 * attempts it counted have left both windows, at most 24 hours after
 * its last one. Successful sign-ins can still occupy the minute. No more
 * than `maxClients` are held either way. When that many are held, a new
 * client is limited by the install's caps alone and the map does not grow.
 */
export const AUTH_LIMITS = {
	perClient: 10,
	install: 60,
	windowMs: 60_000,
	perClientDay: 240,
	installDay: 1_440,
	dayMs: 86_400_000,
	maxClients: 10_000,
};

/** The day is counted in this many buckets. */
export const DAY_BUCKETS = 24;

export type AuthLimits = typeof AUTH_LIMITS;

/** The prefix an IPv6 address is counted by (#317). */
export const AUTH_IPV6_PREFIX = 48;

/**
 * What a client is counted by, before it is hashed. A routable address
 * reduced as above, and any other address whole. A reduced IPv6 key ends in
 * `/48` and a whole one has no `/`, so the two never meet.
 */
function clientOf(address: string): string {
	return (
		addressBucketKey(address, AUTH_IPV6_PREFIX) ??
		normalizeAddress(address) ??
		address
	);
}

/**
 * Attempts in the last day, counted in `DAY_BUCKETS` buckets. A slot is
 * reused when its hour comes round again, so the count holds 24 hours and
 * 24 counts, never the time of an attempt.
 */
interface Bucket {
	hour: number;
	count: number;
}

function createDayCount(dayMs: number) {
	const width = dayMs / DAY_BUCKETS;
	const buckets = new Array<Bucket | undefined>(DAY_BUCKETS);
	const hourOf = (at: number) => Math.floor(at / width);
	return {
		total(at: number) {
			const oldest = hourOf(at) - DAY_BUCKETS;
			let sum = 0;
			for (const bucket of buckets) {
				if (bucket && bucket.hour > oldest) sum += bucket.count;
			}
			return sum;
		},
		add(at: number): Bucket {
			const hour = hourOf(at);
			const i = ((hour % DAY_BUCKETS) + DAY_BUCKETS) % DAY_BUCKETS;
			// Replace the object on reuse. A delayed success still owns a
			// count in the old bucket and cannot touch its replacement.
			let bucket = buckets[i];
			if (bucket?.hour !== hour) {
				bucket = { hour, count: 0 };
				buckets[i] = bucket;
			}
			bucket.count++;
			return bucket;
		},
	};
}

// The receipt holds only the counters it incremented and no client address,
// hash or request. Each increment has exactly one receipt.
function receipt(
	install: Bucket,
	client: Bucket | undefined,
	tidy: () => void,
) {
	let returned = false;
	return () => {
		if (returned) return;
		returned = true;
		install.count--;
		if (client) client.count--;
		tidy();
	};
}

interface Client {
	/** The times of the attempts in the last minute. */
	minute: number[];
	day: ReturnType<typeof createDayCount>;
}

export interface AttemptLimits {
	/** True when one more attempt from this address may go ahead, and counts it. */
	take(address: string): boolean;
	/** Like take, but returns a one-shot refund of both days, or null if refused. */
	reserve(address: string): (() => void) | null;
	/** How many clients are held, for a test. */
	clients(): number;
	/** The keys held, for a test that checks they are hashes. */
	keys(): string[];
}

export function createAttemptLimits(
	options: AuthLimits,
	clock?: () => number,
): AttemptLimits {
	const now = clock ?? Date.now;
	const key = randomBytes(32);
	const installMinute: number[] = [];
	const installDay = createDayCount(options.dayMs);
	const clients = new Map<string, Client>();
	const width = options.dayMs / DAY_BUCKETS;
	const hourOf = (at: number) => Math.floor(at / width);
	let swept = now();

	const live = (times: number[], at: number) => {
		while (times.length > 0 && (times[0] as number) <= at - options.windowMs) {
			times.shift();
		}
		return times;
	};
	// One timer per active route. A success can leave only the minute
	// holding a client, even across an hour boundary. Sweep at its end or
	// the next bucket boundary, whichever comes first. A supplied test
	// clock advances through calls alone.
	let timer: NodeJS.Timeout | undefined;
	const schedule = (at: number, minuteEnd = Infinity) => {
		if (clock || timer || clients.size === 0) return;
		const boundary = Math.min((hourOf(at) + 1) * width, minuteEnd);
		timer = setTimeout(() => sweep(now()), Math.ceil(boundary - at));
		timer.unref();
	};

	const sweep = (at: number) => {
		clearTimeout(timer);
		timer = undefined;
		let minuteEnd = Infinity;
		for (const [client, held] of clients) {
			if (held.day.total(at) !== 0) continue;
			const last = live(held.minute, at).at(-1);
			if (last === undefined) clients.delete(client);
			else minuteEnd = Math.min(minuteEnd, last + options.windowMs);
		}
		swept = at;
		schedule(at, minuteEnd);
	};

	const tidy = () => sweep(now());
	const reserve = (address: string) => {
		const at = now();
		// Once a minute, and whenever an hour has left the day, so no client
		// outlives the attempts that keep it.
		if (at - swept >= options.windowMs || hourOf(at) !== hourOf(swept)) {
			sweep(at);
		}
		// The address is used on this line and not kept.
		const client = createHmac("sha256", key)
			.update(clientOf(address))
			.digest("hex");
		const held = clients.get(client);
		// Full, and a new client. Look for entries that aged out, at most
		// once a second, so a flood of new addresses costs little.
		if (
			held === undefined &&
			clients.size >= options.maxClients &&
			at - swept >= Math.min(1_000, options.windowMs)
		) {
			sweep(at);
		}
		// Every window is checked before any counts.
		if (held !== undefined) {
			if (live(held.minute, at).length >= options.perClient) return null;
			if (held.day.total(at) >= options.perClientDay) return null;
		} else if (options.perClient < 1 || options.perClientDay < 1) {
			return null;
		}
		if (live(installMinute, at).length >= options.install) return null;
		if (installDay.total(at) >= options.installDay) return null;
		installMinute.push(at);
		const installBucket = installDay.add(at);
		let counted = held;
		if (counted === undefined) {
			// Full: this client is limited by the install's caps alone.
			if (clients.size >= options.maxClients)
				return receipt(installBucket, undefined, tidy);
			counted = { minute: [], day: createDayCount(options.dayMs) };
			clients.set(client, counted);
		}
		counted.minute.push(at);
		const clientBucket = counted.day.add(at);
		schedule(at);
		return receipt(installBucket, clientBucket, tidy);
	};
	return {
		reserve,
		take: (address) => reserve(address) !== null,
		clients: () => clients.size,
		keys: () => [...clients.keys()],
	};
}
