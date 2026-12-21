/**
 * Traits on identify (#178). An identify may carry a few facts about the
 * account, such as its plan. They are text written by the site and, from the
 * browser, by its visitor, so they are untrusted.
 *
 * A site declares which traits it accepts in `trait_keys`, at most
 * `MAX_TRAIT_KEYS` keys, empty by default, so nothing is accepted until a
 * site names its traits. A key that is not on the list is dropped. A value
 * that holds an email address is dropped too, unless the site turned on
 * `traits_allow_email`. Each dropped trait is counted, and a dropped trait
 * never drops the identify. What is kept is stored as text.
 *
 * Both identify paths, the backend's `POST /v1/identify` and the browser's
 * identify on `POST /api/event`, call `judgeTraits`, so they pass through the
 * same check.
 */

/** The most keys a site's trait allowlist holds. */
export const MAX_TRAIT_KEYS = 20;

/** Whether a site accepts a trait value that holds an email address, for a site that never chose. */
export const DEFAULT_TRAITS_ALLOW_EMAIL = false;

/**
 * Something of the shape `local@domain.tld` anywhere in the text: a character
 * that is not a space or an at sign, an at sign, a domain with a dot, and one
 * more character. It errs towards dropping, so a value such as `x@y.z` counts.
 * The pattern has no nested repetition, so it runs in time linear in the
 * text, which is at most 200 characters.
 */
const EMAIL = /[^\s@]@[^\s@]+\.[^\s@]/u;

/**
 * True when the text holds something shaped like an email address. The text
 * is read in NFKC first, so fullwidth forms such as `＠` and `．` count as the
 * plain ones. NFKC of 200 characters is at most a few times longer.
 */
export function holdsEmailAddress(text: string): boolean {
	return EMAIL.test(text.normalize("NFKC"));
}

/** A trait's value as the text that is stored, the text JSON gives a number or a boolean. */
export function traitText(value: string | number | boolean): string {
	return typeof value === "string" ? value : String(value);
}

/** The settings `judgeTraits` reads. */
export interface TraitSettings {
	trait_keys: readonly string[];
	traits_allow_email: boolean;
}

/** What is kept of one identify's traits, and how many were dropped and why. */
export interface TraitVerdict {
	/** In the order sent, each value as the text that is stored. */
	kept: { key: string; value: string }[];
	/** Keys not on the allowlist, counted as `trait_not_allowed`. */
	notAllowed: number;
	/** Values that hold an email address, counted as `trait_email`. */
	email: number;
}

/**
 * Judges one identify's traits against a site's settings. The allowlist is
 * looked at first, so a key that is not on it counts as `trait_not_allowed`
 * whatever its value. Only the map's own keys are read. Never throws.
 */
export function judgeTraits(
	traits: Readonly<Record<string, string | number | boolean>>,
	settings: TraitSettings,
): TraitVerdict {
	const allowed = new Set(settings.trait_keys);
	const verdict: TraitVerdict = { kept: [], notAllowed: 0, email: 0 };
	for (const [key, value] of Object.entries(traits)) {
		if (!allowed.has(key)) {
			verdict.notAllowed++;
			continue;
		}
		const text = traitText(value);
		if (
			typeof value === "string" &&
			!settings.traits_allow_email &&
			holdsEmailAddress(text)
		) {
			verdict.email++;
			continue;
		}
		verdict.kept.push({ key, value: text });
	}
	return verdict;
}
