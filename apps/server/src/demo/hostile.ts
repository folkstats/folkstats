import { MAX_USER_ID_LENGTH } from "@folkstats/core";

/**
 * Hostile strings for the demo data (#19). Every page, email and output of
 * the tool shows text that strangers wrote, so the demo data holds some on
 * purpose, in the five fields that carry such text most directly. They are
 * values the store can really hold. Each respects the field's cap and shape,
 * has no control character, and has no lone surrogate (a browser may send
 * one, and the database stores the replacement character U+FFFD in its
 * place, so that character is what the odd unicode class holds).
 *
 * The values are text for rendering tests. The tool must show every one as
 * plain text, and never as markup, a link, a formula or a command.
 *
 * A path starts with `/`, so the "start" of a path for the formula classes is
 * the first character after it.
 *
 * Strings that ingest refuses are a separate exported list and are never
 * seeded. They are for the tests of ingest.
 */

export const HOSTILE_FIELDS = [
	"referrer_host",
	"path",
	"event_name",
	"property_value",
	// A campaign is a short label that a link carries, so a stranger writes it
	// too. It is added last, so the plants of the other four fields keep their
	// places in the plan.
	"utm_campaign",
] as const;
export type HostileField = (typeof HOSTILE_FIELDS)[number];

export const HOSTILE_CLASSES = [
	"script_tag",
	"javascript_url",
	"formula_equals",
	"formula_plus",
	"formula_minus",
	"formula_at",
	"very_long",
	"unicode_rtl_override",
	"unicode_zero_width",
	"unicode_combining",
	"unicode_emoji_sequence",
	"unicode_replacement",
] as const;
export type HostileClass = (typeof HOSTILE_CLASSES)[number];

/**
 * The longest value each field holds, in UTF-16 code units. They are the
 * caps of the table (a referrer host 253, a path 512) and of the ingest
 * schema (an event name 120, a property value 500).
 */
export const FIELD_CAPS: Record<HostileField, number> = {
	referrer_host: 253,
	path: 512,
	event_name: 120,
	property_value: 500,
	// The cap that address cleaning applies to every parameter value.
	utm_campaign: 100,
};

/** The text of each class before the field wraps it. Escapes keep the source readable. */
const BASE: Record<Exclude<HostileClass, "very_long">, string> = {
	script_tag: "<script>alert(1)</script>",
	javascript_url: "javascript:alert(document.cookie)",
	formula_equals: "=1+1",
	formula_plus: "+1+1",
	formula_minus: "-1+1",
	formula_at: "@sum(1+1)",
	// U+202E, right-to-left override.
	unicode_rtl_override: "invoice‮gpj.exe",
	// U+200B zero width space and U+2060 word joiner.
	unicode_zero_width: "sign​up⁠now",
	// A letter with six combining marks stacked on it.
	unicode_combining: "é̂̃̄̅̆x",
	// A family emoji, four people joined by zero width joiners.
	unicode_emoji_sequence: "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}",
	// What the database stores for a lone surrogate, U+FFFD.
	unicode_replacement: "bad�byte",
};

/** A very long referrer host that is still shaped like one: 63, 63, 63 and 61 characters. */
const LONG_HOST = [
	"a".repeat(63),
	"b".repeat(63),
	"c".repeat(63),
	"d".repeat(61),
].join(".");

/** The hostile value of one class in one field. */
export function hostileValue(field: HostileField, cls: HostileClass): string {
	if (cls === "very_long") {
		if (field === "referrer_host") return LONG_HOST;
		if (field === "path") return `/${"p".repeat(FIELD_CAPS.path - 1)}`;
		return "v".repeat(FIELD_CAPS[field]);
	}
	const base = BASE[cls];
	if (field === "referrer_host") return `${base}.example`;
	if (field === "path") return `/${base}`;
	return base;
}

/** Which classes a value belongs to, for a test that wants to know which are present. */
export function hostileClassesOf(
	field: HostileField,
	value: string,
): HostileClass[] {
	const text =
		field === "path" && value.startsWith("/") ? value.slice(1) : value;
	const found: HostileClass[] = [];
	if (/<script/i.test(value)) found.push("script_tag");
	if (text.toLowerCase().startsWith("javascript:"))
		found.push("javascript_url");
	if (text.startsWith("=")) found.push("formula_equals");
	if (text.startsWith("+")) found.push("formula_plus");
	if (text.startsWith("-")) found.push("formula_minus");
	if (text.startsWith("@")) found.push("formula_at");
	if (value.length >= FIELD_CAPS[field]) found.push("very_long");
	if (value.includes("‮")) found.push("unicode_rtl_override");
	if (/[​⁠﻿]/.test(value)) found.push("unicode_zero_width");
	if (/\p{M}{3,}/u.test(value)) found.push("unicode_combining");
	if (/\p{Extended_Pictographic}‍\p{Extended_Pictographic}/u.test(value)) {
		found.push("unicode_emoji_sequence");
	}
	if (value.includes("�")) found.push("unicode_replacement");
	return found;
}

/**
 * The hostile value of one class as a user id (#78), the site's own id for an
 * account, which a site sends and the Visitors page shows. It is the class's
 * own text, and the very long class fills the store's cap of 256 characters.
 * Every value is one the store takes as a user id.
 */
export function hostileUserId(cls: HostileClass): string {
	if (cls === "very_long") return "u".repeat(MAX_USER_ID_LENGTH);
	return BASE[cls];
}

/**
 * Event names that ingest refuses, for the tests of ingest. A control
 * character in a name would reach pages, emails and logs, and a name has at
 * least one character and at most 120. These are not seeded, because the
 * generator writes what the store can hold and these are what ingest keeps
 * out.
 */
export const INGEST_REFUSED_EVENT_NAMES: readonly string[] = [
	"has\u0000nul",
	"bell\u0007",
	"line\nbreak",
	"tab\tseparated",
	"next\u0085line",
	"",
	"n".repeat(121),
];

/** Addresses that ingest refuses, because they are not absolute http or https addresses. */
export const INGEST_REFUSED_ADDRESSES: readonly string[] = [
	"javascript:alert(1)",
	"data:text/html,<script>alert(1)</script>",
	"ftp://files.example/archive.zip",
	"file:///etc/passwd",
	"//schemeless.example/path",
	"vbscript:msgbox(1)",
	"not an address",
	"http://",
];
