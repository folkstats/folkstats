import {
	NAME_CAP_KEYS,
	NAME_CAP_SETTINGS,
	type NameCapSetting,
} from "@folkstats/core";
import type { RegisterStore } from "./store/event-store.js";
import type { SiteSettings } from "./store/site-store.js";

/**
 * The register of event names and property keys, and the caps on it (#180).
 * See "The register of names and keys" in docs/architecture.md.
 *
 * The public event endpoint takes names and keys a stranger invents, so each
 * site may create at most `max_event_names` distinct names and
 * `max_property_keys` distinct keys through its events, from the browser and
 * from its backend (#196). The register is stored (migration 0019) and is
 * written by the store in the transaction of the events that carry a name or
 * key, so it holds exactly what was stored. This module holds it in memory,
 * so ingest and the server event route decide the caps with no query for
 * each event.
 *
 * - A site's stored register is read once, on the site's first event that
 *   reaches the caps. Events that arrive while it is read wait for that one
 *   read. A read that fails is forgotten, so the next event reads again, and
 *   the event that waited is not stored.
 * - `check` decides from memory and changes nothing. `admit` adds what an
 *   accepted event kept. Ingest and the server event route call them with
 *   nothing awaited between, so two events can never both take the last
 *   place under a cap. The route does it for each event whose idempotency
 *   key is new, inside the transaction that writes it, so a duplicate is
 *   never judged and adds nothing.
 * - A name or key the site's tracking plan declares is never refused. It is
 *   still added to the register when an event carries it.
 *
 * Memory. One entry for each site that has had an event since the process
 * started, which a site that exists and is not archived is the only way to
 * get. Events grow an entry up to the site's caps and no further. A stored
 * register that already holds more, because of a declared name, a cap
 * lowered later, or server events stored before #196 held them to the caps,
 * is held whole and nothing new is admitted. At the largest caps an entry
 * holds at most 10000 names of 120 characters and 10000 keys of 64.
 *
 * The register in memory belongs to one process, as the limits on rate do,
 * so two server processes would each admit up to the cap. A name admitted
 * here whose event the buffer, or the transaction of a server event, then
 * could not store is held until the process ends and is not in the stored
 * register.
 *
 * Nothing here logs. A name or key is text a visitor wrote.
 */

export { NAME_CAP_KEYS, NAME_CAP_SETTINGS, type NameCapSetting };

/** A whole number inside the setting's bounds. */
function isNameCap(key: NameCapSetting, value: unknown): value is number {
	const bounds = NAME_CAP_SETTINGS[key];
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= bounds.min &&
		value <= bounds.max
	);
}

/**
 * The caps as stored settings hold them. A key that is missing, or holds a
 * value that is not a whole number inside its bounds, reads as its default.
 */
export function readNameCaps(
	stored: Record<string, unknown>,
): Record<NameCapSetting, number> {
	return Object.fromEntries(
		NAME_CAP_KEYS.map((key) => [
			key,
			isNameCap(key, stored[key])
				? stored[key]
				: NAME_CAP_SETTINGS[key].default,
		]),
	) as Record<NameCapSetting, number>;
}

/** The names and keys a site's tracking plan declares, which the caps never refuse. */
export interface DeclaredNames {
	names: ReadonlySet<string>;
	/** Every key the plan declares, of page views and of every event. */
	keys: ReadonlySet<string>;
}

/** What the caps say about one event. */
export type CapVerdict =
	| { drop: "event_name_cap" }
	| {
			drop: null;
			/** The keys to remove, each new to the site and past its cap. */
			remove: readonly string[];
	  };

export interface CapSubject {
	type: "pageview" | "event";
	/** Null for a page view, which has no name and is never capped. */
	name: string | null;
	properties: Readonly<Record<string, unknown>>;
}

export interface NameRegister {
	/**
	 * Null when the site's register is in memory. Otherwise a promise that
	 * settles once it is, and rejects when the read failed.
	 */
	ready(siteId: string): Promise<void> | null;
	/**
	 * What the caps say about one event. Reads memory only and changes
	 * nothing. Throws when the site's register is not in memory.
	 */
	check(
		site: { id: string; settings: Pick<SiteSettings, NameCapSetting> },
		event: CapSubject,
		declared: DeclaredNames | null,
	): CapVerdict;
	/** Adds the name and the keys an accepted event kept. */
	admit(siteId: string, name: string | null, keys: Iterable<string>): void;
	/** How many names and keys are held for a site, or null. For a test. */
	held(siteId: string): { names: number; keys: number } | null;
}

interface Entry {
	names: Set<string>;
	keys: Set<string>;
	/** Set while the stored register is read. */
	loading: Promise<void> | null;
}

export function createNameRegister(options: {
	store: RegisterStore;
}): NameRegister {
	const entries = new Map<string, Entry>();

	function loaded(siteId: string): Entry {
		const entry = entries.get(siteId);
		if (entry === undefined || entry.loading !== null) {
			throw new Error("The site's register is not in memory yet.");
		}
		return entry;
	}

	return {
		ready(siteId) {
			const held = entries.get(siteId);
			if (held !== undefined) return held.loading;
			// Made before the read, so events that arrive meanwhile wait for it.
			const entry: Entry = { names: new Set(), keys: new Set(), loading: null };
			entries.set(siteId, entry);
			entry.loading = (async () => {
				try {
					const stored = await options.store.readRegister(siteId);
					for (const name of stored.names) entry.names.add(name);
					for (const key of stored.keys) entry.keys.add(key);
					entry.loading = null;
				} catch (error) {
					entries.delete(siteId);
					throw error;
				}
			})();
			return entry.loading;
		},
		check(site, event, declared) {
			const entry = loaded(site.id);
			const caps = readNameCaps(site.settings);
			if (
				event.type === "event" &&
				event.name !== null &&
				!entry.names.has(event.name) &&
				declared?.names.has(event.name) !== true &&
				entry.names.size >= caps.max_event_names
			) {
				return { drop: "event_name_cap" };
			}
			let room = caps.max_property_keys - entry.keys.size;
			const remove: string[] = [];
			for (const key of Object.keys(event.properties)) {
				if (entry.keys.has(key) || declared?.keys.has(key) === true) continue;
				if (room > 0) room--;
				else remove.push(key);
			}
			return { drop: null, remove };
		},
		admit(siteId, name, keys) {
			const entry = entries.get(siteId);
			if (entry === undefined) return;
			if (name !== null) entry.names.add(name);
			for (const key of keys) entry.keys.add(key);
		},
		held(siteId) {
			const entry = entries.get(siteId);
			return entry === undefined
				? null
				: { names: entry.names.size, keys: entry.keys.size };
		},
	};
}
