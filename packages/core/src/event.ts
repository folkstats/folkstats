import { z } from "zod";
import { MAX_IDENTIFY_PROOF_LENGTH } from "./identify.js";

/**
 * The event a browser or a server sends to `POST /api/event`. One definition,
 * read by the script, the server and the OpenAPI document.
 *
 * Everything in it is written by a stranger. The caps below are part of the
 * schema, so an event over a cap is refused here. The limits that need memory
 * (rates, the number of distinct names and keys) and the host name check are
 * #66's. Lengths count UTF-16 code units, which is what `String.length` and
 * the schema's `max` count.
 *
 * The time of an event is not a field. The server sets it, and a time in a
 * body is dropped like any other unknown key.
 *
 * An `identify` (#83) is not an event. It asks the server to link the
 * sender's open session to a user id, with a proof the site's backend made
 * (see `identify.ts`). It is never stored as an event, and the endpoint
 * answers it as it answers every event.
 */

export const EVENT_TYPES = ["pageview", "event"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** The most bytes of a request body that are read. A body over it is dropped. */
export const MAX_PAYLOAD_BYTES = 8192;
/** The most properties one event may carry. */
export const MAX_PROPERTIES = 30;
export const MAX_PROPERTY_KEY_LENGTH = 64;
/** The longest string value of a property. A number or a boolean has no length. */
export const MAX_PROPERTY_VALUE_LENGTH = 500;
/** A name is a short label, such as `signup` or `checkout_started`. */
export const MAX_EVENT_NAME_LENGTH = 120;
/** The longest address that browsers, proxies and most servers still handle. */
export const MAX_URL_LENGTH = 2000;
export const MAX_REFERRER_LENGTH = 2000;
/** Keys are `mm_` and 32 hex digits, 35 characters. This leaves room to grow. */
export const MAX_SITE_KEY_LENGTH = 64;
/** A user id is the site's own id for an account, such as a database id. */
export const MAX_USER_ID_LENGTH = 256;
/** The most traits one identify may carry (#178). */
export const MAX_TRAITS = 20;
/** The longest string value of a trait. A number or a boolean has no length. */
export const MAX_TRAIT_VALUE_LENGTH = 200;

/** True for an absolute address that starts with http or https. */
export function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * True when the database can store the text. Postgres refuses a NUL in a
 * `text` column and in `jsonb`, and refuses a lone surrogate in `jsonb`
 * (error 22P05), which a stranger can send through JSON as `"\ud800"`. A
 * lone surrogate in a `text` column is silently turned into U+FFFD, which
 * changes what the visitor sent, so it is refused there too. The loop is
 * written out because `String.prototype.isWellFormed` is newer than this
 * package's build target.
 */
export function isStorableText(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const unit = value.charCodeAt(i);
		if (unit === 0) return false;
		if (unit >= 0xd800 && unit <= 0xdbff) {
			const next = value.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i++;
		} else if (unit >= 0xdc00 && unit <= 0xdfff) {
			return false;
		}
	}
	return true;
}

/**
 * Every field of an event, and what becomes of its text. `checked` fields
 * refuse text that `isStorableText` refuses, and the event is dropped like
 * any other invalid one. An `exempt` field does not need the check, for the
 * reason given. A test holds this list against the schema, so a field added
 * to the schema without an entry here fails it.
 */
export const EVENT_FIELD_STORAGE = {
	persistence: {
		status: "exempt",
		why: "A random UUID from the current page, never stored in the database.",
	},
	site: {
		status: "checked",
		why: "Never stored as given, but it is bound into the lookup of the site, and a NUL there makes that query fail. A real key holds only letters and digits.",
	},
	type: {
		status: "exempt",
		why: "A literal of one of two fixed values. No other text can pass.",
	},
	name: {
		status: "checked",
		why: "Stored as given in a text column. A control character, NUL included, is refused as well, so only a lone surrogate needed the new check.",
	},
	url: {
		status: "exempt",
		why: "Only a cleaned host and path, and the values of the allowed parameters, are stored. They are cleaned and encoded first, and the cleaned values are tested in the server for a NUL and a lone surrogate sent raw and percent encoded.",
	},
	referrer: {
		status: "exempt",
		why: "Never stored. Only its host is kept, after cleaning, and a host cannot hold either character.",
	},
	properties: {
		status: "checked",
		why: "Keys and string values are stored as one jsonb value, which refuses both a NUL and a lone surrogate. Numbers and booleans hold no text.",
	},
	click_id: {
		status: "exempt",
		why: "A boolean. It holds no text.",
	},
	test: {
		status: "exempt",
		why: "A boolean. It holds no text.",
	},
	reset: {
		status: "exempt",
		why: "A boolean. It holds no text, and it is read at ingest and never stored.",
	},
	consent: {
		status: "exempt",
		why: "A boolean. It holds no text, and it is read at ingest and never stored.",
	},
	automation: {
		status: "exempt",
		why: "Only the fixed names webdriver and headless. Stored as bits on the session, never as text.",
	},
	marker: {
		status: "exempt",
		why: "The marker of the site's own traffic (#114). It is compared at ingest with the markers of the site's traffic rules and never stored, so a value of any shape is let through and matches no rule, and a wrong tag never drops a site's events.",
	},
	user_id: {
		status: "checked",
		why: "The user of an identify (#83). Stored as given in the text column of an identity link, so a NUL and a lone surrogate are refused, and a control character too.",
	},
	proof: {
		status: "exempt",
		why: "Never stored. It is read as a proof, and anything that is not one links nothing.",
	},
	traits: {
		status: "checked",
		why: "The traits of an identify (#178). A key on the site's allowlist and its value, as text, are stored in text columns, so a key or a string value that holds a NUL or a lone surrogate is refused.",
	},
} as const satisfies Record<
	string,
	{ status: "checked" | "exempt"; why: string }
>;

const storable = (value: string) => isStorableText(value);

const siteKey = z.string().min(1).max(MAX_SITE_KEY_LENGTH).refine(storable);

const url = z.string().max(MAX_URL_LENGTH).refine(isHttpUrl);

// A page with no referrer reports an empty string.
const referrer = z
	.string()
	.max(MAX_REFERRER_LENGTH)
	.refine((value) => value === "" || isHttpUrl(value));

/**
 * The name of a custom event. The tracking plan (#192) declares names by the
 * same rule, so a name the plan holds is one ingest can receive.
 */
export const eventNameSchema = z
	.string()
	.min(1)
	.max(MAX_EVENT_NAME_LENGTH)
	// A control character in a name would reach pages, emails and logs.
	.refine((value) => !/\p{Cc}/u.test(value))
	.refine(storable);

const name = eventNameSchema;

/** The key of a property. The tracking plan (#192) declares keys by the same rule. */
export const propertyKeySchema = z
	.string()
	.max(MAX_PROPERTY_KEY_LENGTH)
	.refine(storable);

/**
 * The property keys an event may not carry (#176). `__proto__` names the
 * prototype of an object in JavaScript, so a reader of the data that builds
 * an object by assignment would change its prototype instead of adding a
 * property. `JSON.parse` makes it an own key of the body, but the schema's
 * record leaves it out of what it gives back without a refusal, whatever its
 * value. So the server looks for it in the body as parsed, before the schema
 * reads it, with `holdsReservedPropertyKey`. The event is kept with its other
 * properties, and the removal is counted as `property_key_reserved`.
 */
export const RESERVED_PROPERTY_KEYS = ["__proto__"] as const;

/** True for a plain object, as `JSON.parse` makes one, and not an array. */
function isJsonObject(value: unknown): value is object {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True when the `properties` of an event body, as `JSON.parse` made it and
 * before the schema reads it, hold a reserved key (#176). Only own keys are
 * read, so nothing comes from a prototype, and nothing is assigned. A body
 * that is not an object, or properties that are not one, hold none, and the
 * schema refuses them on its own.
 */
export function holdsReservedPropertyKey(body: unknown): boolean {
	if (!isJsonObject(body) || !Object.hasOwn(body, "properties")) return false;
	const properties: unknown = (body as { properties: unknown }).properties;
	return (
		isJsonObject(properties) &&
		RESERVED_PROPERTY_KEYS.some((key) => Object.hasOwn(properties, key))
	);
}

/**
 * A key of a site's trait allowlist (#178). The shape of a property key, at
 * least one character, and no control character, because it is shown in
 * pages, the CLI and the config file. Not `__proto__`, which zod leaves out
 * of the traits an identify carries, so it could never be stored.
 */
export const traitKeySchema = z
	.string()
	.min(1)
	.max(MAX_PROPERTY_KEY_LENGTH)
	.refine((value) => !/\p{Cc}/u.test(value))
	.refine((value) => value !== "__proto__")
	.refine(storable);

/**
 * The traits an identify carries (#178). A key is read like a property key,
 * and one that is not on the site's allowlist is dropped and counted, never
 * refused here, so a stray key never costs the identify its link.
 */
export const traitsSchema = z
	.record(
		propertyKeySchema,
		z.union([
			z.string().max(MAX_TRAIT_VALUE_LENGTH).refine(storable),
			// Zod refuses NaN and infinity, as for properties.
			z.number(),
			z.boolean(),
		]),
	)
	.refine((value) => Object.keys(value).length <= MAX_TRAITS)
	.describe(
		`Facts about the account, such as its plan, as a flat map of string, number or boolean values. At most ${MAX_TRAITS} entries, keys up to ${MAX_PROPERTY_KEY_LENGTH} characters and string values up to ${MAX_TRAIT_VALUE_LENGTH} characters. A key or a string value that holds a NUL character or an unpaired surrogate is refused, because the database cannot store it. A key that is not on the site's \`trait_keys\` is dropped and counted as \`trait_not_allowed\`, and a value that holds an email address is dropped and counted as \`trait_email\` unless the site's \`traits_allow_email\` is true. A dropped trait never drops the identify. The rest are stored as text, the latest value for the user on the site, and shown as text and never as markup.`,
	);

/**
 * The site's own id for an account. The same rule for the user of a server
 * event (#73) and of an identity link (#79, #83).
 */
export const userIdSchema = z
	.string()
	.min(1)
	.max(MAX_USER_ID_LENGTH)
	// A control character would reach pages, emails and logs.
	.refine((value) => !/\p{Cc}/u.test(value))
	.refine(storable)
	.describe(
		"The site's own id for the account the event is about, such as a database id. 1 to 256 characters with no control character. Stored with the event as text and shown as text. It is the actor of an event that has no browser behind it. It is not a visitor id and never joins two visitors.",
	);

const properties = z
	.record(
		propertyKeySchema,
		z.union([
			z.string().max(MAX_PROPERTY_VALUE_LENGTH).refine(storable),
			// Zod refuses NaN and infinity. JSON cannot hold them, but 1e999 reads
			// as infinity.
			z.number(),
			z.boolean(),
		]),
	)
	.refine((value) => Object.keys(value).length <= MAX_PROPERTIES)
	.describe(
		"A flat map of string, number or boolean values. At most 30 entries, keys up to 64 characters and string values up to 500 characters. A key or a string value that holds a NUL character or an unpaired surrogate is refused, because the database cannot store it. A key named `__proto__` is removed whatever its value, because it is a hazard for every JavaScript reader of the data, and the event is kept with its other properties and counted as `property_key_reserved`. Stored with the event.",
	);

/**
 * The mark of consent (#93). The tracker puts it on everything it sends once
 * the page has called `consent(true)`.
 */
const consentMark = z
	.boolean()
	.optional()
	.describe(
		"True on everything the tracker script sends after the page called `consent(true)`. A site whose `require_consent` setting is true drops a browser event or identify without it and counts it as `consent_missing`. It is a claim from the browser and not a proof: it catches a script that did not wait for consent, and does not stop a request written by hand. It is read and then dropped, and never stored.",
	);

/**
 * The marker of the site's own traffic (#114), on page views, custom events
 * and identifies. Read and compared, never stored.
 */
export const markerField = z
	.string()
	.optional()
	.describe(
		"The public tracker marker. A matching internal rule counts an event or identify without storing or linking. A bot rule can label the whole shared session, but cannot select a person, agent or crawler. Server marker rules never match. Omitted or unknown values change nothing. The marker is never stored on a visit.",
	);

/** Automation only (#112). No device attributes. */
export const AUTOMATION_FLAGS = ["webdriver", "headless"] as const;
export type AutomationFlag = (typeof AUTOMATION_FLAGS)[number];

const persistence = z
	.uuidv4()
	.describe(
		"Random per-page nonce on a first-party HTTPS tracker. Held only in memory to promote the current page on consent. Never put a cookie or account ID here.",
	);
const common = {
	automation: z
		.array(z.enum(AUTOMATION_FLAGS))
		.min(1)
		.max(2)
		.refine((flags) => new Set(flags).size === flags.length)
		.optional()
		.describe(
			"Distinct automation signs reported on the first event of a page load. Omitted when none. Each is a yes or no, never a device attribute. Anyone can send or omit them. They do not classify or exclude traffic.",
		),
	site: siteKey.describe("The site's public key. Not a secret."),
	referrer: referrer.optional(),
	properties: properties.optional(),
	click_id: z
		.boolean()
		.optional()
		.describe(
			"True when the page address held an ad click id. The tracker script removes the id from the address and sends this instead. The server stores only a yes or no, never the id.",
		),
	test: z
		.boolean()
		.optional()
		.describe(
			"True marks a synthetic test event, such as the one `doctor` sends to see that the pipe works. It is checked and answered like any other event and is then not stored as one. It makes no visitor and no session, it is in no report, and it never counts as fresh data. Only the time of the site's latest test event is kept. The tracker script never sends it.",
		),
	reset: z
		.boolean()
		.optional()
		.describe(
			"True on the first event the tracker script sends after `reset()`, such as when a person signs out. The server ends the visitor's open session, and this event starts a new one with no link to a user. It is read and then dropped, and never stored. Anyone can send it. It ends only the session of the sender's own visitor id, so it can split sessions and never joins any.",
		),
	consent: consentMark,
	persistence: persistence.optional(),
	marker: markerField,
};

/**
 * A page view. A `name` sent with it is ignored. The page requests a site's
 * server reports (#89, `page-request.ts`) take its site, address and referrer.
 */
export const pageviewSchema = z.object({
	...common,
	type: z.literal("pageview"),
	url: url.describe(
		"The page address. The server drops the fragment, a user name, a password, the port and path parameters, and keeps only the allowed query parameters, as text. A click id is stored as a yes or no.",
	),
});

/**
 * A custom event. The address is optional. The server events of
 * `POST /v1/events` (#73) are built from its fields, see `server-event.ts`.
 */
export const customEventSchema = z.object({
	...common,
	type: z.literal("event"),
	name: name.describe("What happened, such as `signup`."),
	url: url.optional(),
});

/**
 * An identify from the browser (#83). The tracker's
 * `identify(userId, proof, traits)` sends it. It is not stored as an event.
 * Its traits (#178) are written by the visitor, because the proof covers the
 * user id only.
 */
export const identifyEventSchema = z.object({
	site: siteKey.describe("The site's public key. Not a secret."),
	type: z.literal("identify"),
	user_id: userIdSchema.describe(
		"The site's own id for the signed-in account, 1 to 256 characters with no control character. With a proof that checks, the server links the sender's open session to it. Shown as text and never as markup.",
	),
	proof: z
		.string()
		.max(MAX_IDENTIFY_PROOF_LENGTH)
		.optional()
		.describe(
			"`v1.<seconds>.<digest>`, made by the site's backend with the site's identify secret for this user id and this site, such as with `identifyProof` from the Node SDK. Valid for 10 minutes after its time, and refused when its time is more than 5 minutes ahead of the server's clock. An identify without a proof, or with one that does not check, links nothing and is counted.",
		),
	traits: traitsSchema
		.optional()
		.describe(
			`${traitsSchema.description} From the browser they are stored only when the identify links the sender's session, or finds it linked to this user already. The proof covers the user id and not the traits, so a visitor who holds a valid proof for their own account can send any allowlisted trait for it. They are stored as written by the browser, and never replace a trait the site's backend sent.`,
		),
	consent: consentMark,
	persistence: persistence.optional(),
	marker: markerField,
});

export const eventSchema = z
	.discriminatedUnion("type", [
		pageviewSchema,
		customEventSchema,
		identifyEventSchema,
		z.strictObject({
			site: siteKey,
			type: z.literal("consent"),
			persistence,
			consent: z
				.boolean()
				.describe(
					"Promote the current page on grant or revoke the visitor cookie on withdrawal. No event is counted.",
				),
		}),
	])
	.meta({ id: "Event" });

export type IngestEvent = z.infer<typeof eventSchema>;
