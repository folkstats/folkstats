/**
 * Hostile strings in the style of the demo data (#19), for the CLI's tests.
 * The demo data holds text that strangers could write. The CLI shows names
 * that a person or a key wrote through the API, and a terminal acts on some
 * characters instead of showing them. Each value here carries one kind of
 * such character, between ordinary letters, so a test can see both that the
 * dangerous part is escaped and that the rest is still readable.
 *
 * The values are built with escapes so the source shows what they hold.
 */
export const HOSTILE_TERMINAL = {
	/** ESC [ 2 J clears the screen, ESC [ H moves the cursor home. */
	clear_screen: "shop\u001b[2J\u001b[Hhome",
	/** An OSC 8 hyperlink, which some terminals make clickable. */
	osc_hyperlink: "\u001b]8;;https://evil.example/\u0007click\u001b]8;;\u0007",
	/** ESC [ 31 m paints the rest red. */
	colour: "\u001b[31mred",
	/** A carriage return, which lets the text after it overwrite the line. */
	carriage_return: "safe\rfake",
	/** A line break, which could forge a second line of output. */
	line_break: "first\nsecond",
	/** U+009B, the one byte CSI of C1, which some terminals honour. */
	c1_csi: "a\u009b2Jb",
	/** U+0085, next line, from C1. */
	c1_next_line: "a\u0085b",
	/** DEL. */
	delete: "a\u007fb",
	/** NUL and BEL. */
	nul_bell: "a\u0000b\u0007c",
	/** U+202E, right-to-left override, so the name reads backwards. */
	rtl_override: "invoice\u{202e}gpj.exe",
	/** U+2066 and U+2069, an isolate around text. */
	bidi_isolate: "a\u{2066}b\u{2069}c",
	/** U+200B zero width space and U+2060 word joiner, which hide in a name. */
	zero_width: "sign\u{200b}up\u{2060}now",
	/** U+FEFF, a byte order mark in the middle of a name. */
	byte_order_mark: "a\u{feff}b",
	/** U+E0041, a tag character outside the basic plane. */
	tag_character: "a\u{e0041}b",
	/** U+2028, a line separator, which some terminals break on. */
	line_separator: "a\u{2028}b",
	/** A backslash, so an escape in the output is never ambiguous. */
	backslash: "a\\u{1b}b",
} as const;

export type HostileKind = keyof typeof HOSTILE_TERMINAL;

/** Characters that must never reach a terminal as they are. */
export const RAW_UNSAFE = /[\p{Cc}\p{Cf}\u{2028}\u{2029}]/u;
