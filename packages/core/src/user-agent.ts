/**
 * The word matcher for user agents (#57), shared by the declared bots of the
 * server and the traffic rules of #114, whose schema refuses a token that an
 * ordinary browser's user agent holds. One matcher, so the refusal and the
 * match at ingest can never disagree.
 *
 * A user agent is written by a stranger, so the match is plain text and
 * nothing else. It is cut to `MAX_USER_AGENT_LENGTH` characters, folded to
 * lower case in ASCII only (a letter from another script stays itself and
 * matches nothing), and searched with `indexOf` for each token, with a word
 * boundary on each side of a token that has a letter or a digit there. No
 * regular expression runs on it. Each token is searched at most once for each
 * position of the cut string, so the work is bounded by the cap. `MatchWork`
 * counts it, so a test can bound it without a clock.
 */

/** The most characters of a user agent that are read. The rest is ignored. */
export const MAX_USER_AGENT_LENGTH = 512;

/** Counts the work of one match, so a test can bound it without a clock. */
export interface MatchWork {
	steps: number;
}

/** Lower case for A to Z only. Every other character is left as it is. */
export function asciiLower(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[i];
	}
	return out;
}

/** True for an ASCII letter or digit, the characters a word is made of. */
function isWordCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) ||
		(code >= 97 && code <= 122) ||
		(code >= 65 && code <= 90)
	);
}

/** True when the user agent is missing, empty, or only spaces and tabs. */
export function isBlankUserAgent(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code !== 32 && code !== 9) return false;
	}
	return true;
}

/** Where the token first stands as a whole word in the text, or -1. */
export function firstWordAt(
	text: string,
	token: string,
	work?: MatchWork,
): number {
	let from = 0;
	for (;;) {
		if (work !== undefined) work.steps++;
		const at = text.indexOf(token, from);
		if (at < 0) return -1;
		const end = at + token.length;
		// A boundary is checked only on a side where the token has a letter or
		// a digit, so a token such as `(Mastodon/` matches a version after it.
		const before =
			at === 0 ||
			!isWordCode(token.charCodeAt(0)) ||
			!isWordCode(text.charCodeAt(at - 1));
		const after =
			end === text.length ||
			!isWordCode(token.charCodeAt(token.length - 1)) ||
			!isWordCode(text.charCodeAt(end));
		if (before && after) return at;
		from = at + 1;
	}
}

/**
 * The user agent as the matcher reads it, cut to `MAX_USER_AGENT_LENGTH` and
 * folded to lower case in ASCII, or null when it is missing or blank.
 */
export function foldUserAgent(
	userAgent: string | null | undefined,
): string | null {
	const cut = (userAgent ?? "").slice(0, MAX_USER_AGENT_LENGTH);
	return isBlankUserAgent(cut) ? null : asciiLower(cut);
}

/**
 * True when a token, folded with `asciiLower`, stands as a whole word in a
 * user agent folded with `foldUserAgent`.
 */
export function hasWord(
	text: string,
	token: string,
	work?: MatchWork,
): boolean {
	return firstWordAt(text, token, work) >= 0;
}
