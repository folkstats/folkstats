/**
 * What the server does with the addresses of an event (#32). The rules are in
 * `cleanUrl` in `packages/core`, which is pure. This module applies it with a
 * site's settings, decides whether the event is dropped, and counts the ones
 * that are.
 *
 * It sits in the ingest path after the body is validated and before anything
 * else is done with the event, so an event on an excluded path never reaches a
 * visitor, a session or the buffer.
 */

import { type CleanedAddress, cleanUrl } from "@folkstats/core";
import { FLUSH_INTERVAL_MS } from "./event-buffer.js";
import type { PreparedEvent } from "./ingest.js";
import type { Logger } from "./log.js";
import type { SiteSettings } from "./store/site-store.js";

/** The fields of the page address that are stored. */
export interface StoredAddress {
	/** Null when the event had no address. Null exactly when `path` is. */
	hostname: string | null;
	path: string | null;
	params: Record<string, string>;
	hasClickId: boolean;
}

export interface EventAddresses {
	/** What goes to the store. */
	address: StoredAddress;
	/**
	 * The referrer, cleaned by the same function and not stored. Its host is
	 * #43's. It is never logged.
	 */
	referrer: CleanedAddress | null;
}

/**
 * Cleans the page address and the referrer for the site, or returns null when
 * the page address is on a path the site excludes. Never throws.
 */
export function cleanEventAddress(
	event: PreparedEvent,
	settings: Pick<SiteSettings, "excluded_paths" | "allowed_params">,
): EventAddresses | null {
	const page =
		event.url === null
			? null
			: cleanUrl(event.url, {
					allowedParams: settings.allowed_params,
					excludedPaths: settings.excluded_paths,
				});
	if (page?.excluded) return null;
	return {
		address: {
			hostname: page?.hostname ?? null,
			path: page?.path ?? null,
			params: page?.params ?? {},
			// The script takes a click id out of the address and says so.
			hasClickId: (page?.hasClickId ?? false) || event.clickId,
		},
		referrer: event.referrer === null ? null : cleanUrl(event.referrer),
	};
}

export interface ExcludedCounter {
	/** One event was dropped on an excluded path. */
	note(): void;
	/** How many events were dropped since the server started. */
	count(): number;
}

/**
 * The count of events dropped on an excluded path, and the one log line that
 * reports it. The line is `event_excluded` with a count and nothing else. At
 * most one is written per flush interval, with the number dropped since the
 * last one, so a busy excluded path cannot flood the log. A path is never in
 * the line. Until the drop counters get a home (#66, #97) this is where the
 * number lives.
 */
export function createExcludedCounter(logger: Logger): ExcludedCounter {
	let total = 0;
	let pending = 0;
	let lastAt = Number.NEGATIVE_INFINITY;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const emit = () => {
		if (timer !== null) clearTimeout(timer);
		timer = null;
		if (pending === 0) return;
		logger.log({ level: "info", event: "event_excluded", count: pending });
		pending = 0;
		lastAt = Date.now();
	};
	return {
		note() {
			total++;
			pending++;
			if (timer !== null) return;
			const wait = lastAt + FLUSH_INTERVAL_MS - Date.now();
			if (wait <= 0) {
				emit();
				return;
			}
			timer = setTimeout(emit, wait);
			timer.unref();
		},
		count: () => total,
	};
}
