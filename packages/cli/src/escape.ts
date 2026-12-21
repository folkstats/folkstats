/**
 * The one escaping function for text that came from the server (#77).
 *
 * A site name, a host name, a key name and the message of an error are
 * written by a person, a key or a stranger, and a terminal acts on some
 * characters instead of showing them. An escape sequence can clear the
 * screen, move the cursor or make a link, a carriage return can overwrite a
 * line, and a bidi override can make a name read backwards. So every string
 * from the server goes through this before it is printed.
 *
 * The characters it escapes are every control character (`\p{Cc}`, which is
 * C0, DEL and C1), every format character (`\p{Cf}`, which holds the bidi
 * controls, zero width characters, the byte order mark and the tag
 * characters) and the line and paragraph separators U+2028 and U+2029.
 *
 * - `human` shows each one as `\u{…}` in lower case hex and doubles a
 *   backslash, so text that spells an escape cannot pass for one.
 * - `json` takes a document that `JSON.stringify` wrote, which has already
 *   escaped C0, and writes the rest as JSON escapes of four hex digits each. The document
 *   parses back to the same value. The characters can only be inside a string
 *   there, because the rest of a JSON document is ASCII.
 */
/** In a JSON document C0 is already escaped inside strings, and a line break outside one is layout. */
const UNSAFE_IN_JSON = /[\u{7f}-\u{9f}\p{Cf}\u{2028}\u{2029}]/gu;
const UNSAFE_OR_BACKSLASH = /[\p{Cc}\p{Cf}\u{2028}\u{2029}\\]/gu;

const hex4 = (unit: number) => `\\u${unit.toString(16).padStart(4, "0")}`;

export function escapeText(
	text: string,
	form: "human" | "json" = "human",
): string {
	if (form === "json") {
		return text.replace(UNSAFE_IN_JSON, (char) => {
			let out = "";
			for (let i = 0; i < char.length; i += 1) out += hex4(char.charCodeAt(i));
			return out;
		});
	}
	return text.replace(UNSAFE_OR_BACKSLASH, (char) =>
		char === "\\" ? "\\\\" : `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
	);
}
