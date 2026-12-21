import { judgeTraits } from "@folkstats/core";
import type { DropSink } from "./drops.js";
import type { EventStore, TraitSource } from "./store/event-store.js";
import type { Site } from "./store/site-store.js";

/**
 * Traits on identify (#178). Both identify paths hand their traits here, so
 * they pass through the same check: the site's allowlist, then the email
 * shape (`judgeTraits` in `packages/core`). Each dropped trait is counted
 * with its site, and what is kept is written with its source.
 *
 * - The backend's `POST /v1/identify` calls it once the identify is accepted
 *   (the key is the proof of what the backend says), whether a session was
 *   found or not, and answers the counts.
 * - The browser's identify on `POST /api/event` calls it only when the
 *   identify linked the sender's session, or found it linked to this user
 *   already. The proof covers the user id and not the traits, so a browser
 *   trait is the visitor's word, and the store never lets it replace a
 *   backend trait.
 *
 * A dropped trait never drops the identify. Nothing here logs, and the
 * counts hold nothing from the request.
 */

/** The counts of one identify's traits, which `POST /v1/identify` answers. */
export interface TraitCounts {
	stored: number;
	dropped: { trait_not_allowed: number; trait_email: number };
}

// Inspect only the original JSON. The schema omits this key before the
// allowlist runs, and the submitted value must never reach storage (#242).
export function holdsReservedTraitKey(raw: unknown): boolean {
	if (!raw || typeof raw !== "object" || !Object.hasOwn(raw, "traits"))
		return false;
	const { traits } = raw as { traits: unknown };
	return (
		traits !== null &&
		typeof traits === "object" &&
		Object.hasOwn(traits, "__proto__")
	);
}

export interface TraitInput {
	reservedTrait?: boolean;
	site: Site;
	userId: string;
	traits: Readonly<Record<string, string | number | boolean>>;
	source: TraitSource;
	/** When the identify came. */
	at: Date;
}

export interface TraitRecorder {
	/** Judges, counts and writes. Rejects when the write fails. */
	record(input: TraitInput): Promise<TraitCounts>;
}

export interface TraitRecorderOptions {
	store: Pick<EventStore, "writeTraits">;
	drops: DropSink;
}

export function createTraitRecorder(
	options: TraitRecorderOptions,
): TraitRecorder {
	const { store, drops } = options;
	return {
		async record(input) {
			const verdict = judgeTraits(input.traits, input.site.settings);
			let stored = verdict.kept.length;
			if (stored > 0) {
				const late = await store.writeTraits({
					siteId: input.site.id,
					userId: input.userId,
					traits: verdict.kept,
					source: input.source,
					at: input.at,
				});
				verdict.notAllowed += late.notAllowed;
				verdict.email += late.email;
				stored -= late.notAllowed + late.email;
			}
			const notAllowed = verdict.notAllowed + (input.reservedTrait ? 1 : 0);
			// One count for each dropped trait, by reason.
			for (let i = 0; i < notAllowed; i++) {
				drops.note(input.site.id, "trait_not_allowed");
			}
			for (let i = 0; i < verdict.email; i++) {
				drops.note(input.site.id, "trait_email");
			}
			return {
				stored,
				dropped: {
					trait_not_allowed: notAllowed,
					trait_email: verdict.email,
				},
			};
		},
	};
}
