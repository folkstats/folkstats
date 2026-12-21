/**
 * What counts as no visible character. A value of only white space, of zero
 * width characters, of bidirectional controls or of other default ignorable
 * code points draws nothing, so a cell or a chip that holds it would look
 * empty. `hasVisibleCharacter` is the one function that decides, and
 * `VisitorText` shows a marker when it says no.
 *
 * Invisible is any of white space (`White_Space`), the default ignorable code
 * points (zero width space, joiners, word joiner, the byte order mark, soft
 * hyphen, variation selectors, tag characters, the Hangul and combining grapheme
 * fillers and the bidirectional controls among them), control and format
 * characters, and the blank braille pattern. Everything else is visible,
 * including a lone combining mark, which draws a dotted circle.
 */
const INVISIBLE =
	/[\p{White_Space}\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}⠀]/gu;

/** True when the value has at least one character that draws something. */
export function hasVisibleCharacter(value: string): boolean {
	return value.replace(INVISIBLE, "") !== "";
}

const MAX_NAMED = 10;

/**
 * A plain sentence for a value with nothing visible, naming its length and its
 * code points, so the real value is available to read. It is made of the
 * characters' numbers and never of the characters.
 */
export function describeBlank(value: string): string {
	const points = [...value].map((char) => char.codePointAt(0) as number);
	if (points.length === 0) return "Empty, no characters.";
	const counts = new Map<number, number>();
	for (const point of points) counts.set(point, (counts.get(point) ?? 0) + 1);
	const named = [...counts]
		.slice(0, MAX_NAMED)
		.map(
			([point, n]) =>
				`U+${point.toString(16).toUpperCase().padStart(4, "0")} x ${n}`,
		)
		.join(", ");
	const more = counts.size > MAX_NAMED ? " and more" : "";
	const noun = points.length === 1 ? "character" : "characters";
	return `${points.length} ${noun}, ${named}${more}.`;
}
