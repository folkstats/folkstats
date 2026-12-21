import { createHmac, randomBytes } from "node:crypto";
import type { Logger } from "./log.js";

/**
 * The one-address warning (#37). When a proxy is not named in
 * `METRICS_TRUSTED_PROXIES`, every visitor arrives from the proxy's address
 * and hashes to one id. This keeps a short window of the most recent events
 * and tells when nearly all of them share one address.
 *
 * What it keeps, in memory only. For each recent event, a keyed hash of the
 * address and the time. The key is random, made when the process starts and
 * never stored or logged, so the hashes mean nothing outside this process
 * and cannot be turned back into an address. The address itself is not kept.
 * The state it returns holds a flag and a count and no address, no hash and
 * no count of distinct addresses.
 *
 * The window and the thresholds, and why.
 * - The last 200 events, and none older than 10 minutes. 200 events is
 *   enough that one stray visitor does not move the share, and ten minutes
 *   stops a quiet install from judging itself on this morning's events.
 * - At least 50 events before it can be raised. An install that has just
 *   started, or one the owner is trying from their own machine, has too few
 *   events to say anything.
 * - At least 95 percent from one address. A real office or a university
 *   sends many visitors from one address but not almost all of them, and a
 *   bot burst from one address is also a reason to look.
 *
 * It is a warning and never blocks, drops or relabels an event.
 */
export const WINDOW_EVENTS = 200;
export const WINDOW_MS = 10 * 60_000;
export const MIN_EVENTS = 50;
export const SHARE = 0.95;

export interface OneAddressState {
	/** True when nearly all the recent events share one address. */
	raised: boolean;
	/** How many events were looked at. */
	looked: number;
}

export interface AddressWatch {
	/** Notes the address of one accepted event. The address is not kept. */
	observe(address: string): void;
	/** The state now. The only way the warning is read. */
	state(): OneAddressState;
}

export function createAddressWatch(options: {
	logger: Logger;
	now?: () => number;
}): AddressWatch {
	const now = options.now ?? Date.now;
	const key = randomBytes(32);
	const recent: { hash: string; at: number }[] = [];
	const counts = new Map<string, number>();
	let raised = false;

	function drop(entry: { hash: string }) {
		const left = (counts.get(entry.hash) ?? 1) - 1;
		if (left <= 0) counts.delete(entry.hash);
		else counts.set(entry.hash, left);
	}

	function evaluate(): OneAddressState {
		const cutoff = now() - WINDOW_MS;
		while (recent.length > 0 && (recent[0] as { at: number }).at < cutoff) {
			drop(recent.shift() as { hash: string });
		}
		const looked = recent.length;
		let top = 0;
		for (const count of counts.values()) if (count > top) top = count;
		const next = looked >= MIN_EVENTS && top / looked >= SHARE;
		if (next !== raised) {
			raised = next;
			options.logger.log({
				level: next ? "warn" : "info",
				event: next ? "one_address_raised" : "one_address_cleared",
				count: looked,
			});
		}
		return { raised, looked };
	}

	return {
		observe(address) {
			const hash = createHmac("sha256", key)
				.update(address)
				.digest("hex")
				.slice(0, 16);
			recent.push({ hash, at: now() });
			counts.set(hash, (counts.get(hash) ?? 0) + 1);
			while (recent.length > WINDOW_EVENTS)
				drop(recent.shift() as { hash: string });
			evaluate();
		},
		state: evaluate,
	};
}
