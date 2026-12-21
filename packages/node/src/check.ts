/**
 * The rules of one server event (#73), copied from `serverEventSchema` in
 * `packages/core`, so the SDK drops a bad event alone at `track` instead of
 * sending it and having the server refuse its whole batch. The SDK has no
 * runtime dependency, so it cannot import the schema. `check.test.ts` holds
 * this copy against the schema over one table of cases.
 */

export const MAX_SITE_KEY = 64;
export const MAX_NAME = 120;
export const MAX_URL = 2000;
export const MAX_PROPERTIES = 30;
export const MAX_PROPERTY_KEY = 64;
export const MAX_PROPERTY_VALUE = 500;
export const MAX_USER_ID = 256;
/** The most traits of one identify, and the most characters of a value (#178). */
export const MAX_TRAITS = 20;
export const MAX_TRAIT_VALUE = 200;
/** The most bytes of one event's JSON in UTF-8, `MAX_SERVER_EVENT_BYTES`. */
export const MAX_EVENT_BYTES = 8192;
/** The most bytes of a request body the server reads. */
export const MAX_BODY_BYTES = 1024 * 1024;
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * An ISO 8601 time with seconds and `Z` or an offset, and a real day, as zod's
 * `z.iso.datetime({ offset: true })` reads it (zod 4.6.7).
 */
const DATE =
	"(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))";
export const TIME = new RegExp(
	`^${DATE}T(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?(?:Z|([+-](?:[01]\\d|2[0-3]):[0-5]\\d)))$`,
);

/** A control character (C0, DEL or C1), which a name and a user id may not hold. */
const CONTROL = /\p{Cc}/u;

/** False for a NUL or a lone surrogate, which the database cannot store. */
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

function isHttpUrl(value: string): boolean {
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

const text = (value: unknown, min: number, max: number): value is string =>
	typeof value === "string" &&
	value.length >= min &&
	value.length <= max &&
	isStorableText(value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The bytes of a value's JSON in UTF-8, as the server counts them. */
export function wireBytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

const FIELDS = [
	"site",
	"type",
	"name",
	"url",
	"properties",
	"user_id",
	"kind",
	"marker",
	"idempotency_key",
	"time",
] as const;

/** True when the server's schema takes the event. Never throws. */
export function isServerEvent(value: unknown): boolean {
	try {
		if (!isRecord(value)) return false;
		const {
			site,
			type,
			name,
			url,
			properties,
			user_id,
			idempotency_key,
			time,
		} = value;
		if (!text(site, 1, MAX_SITE_KEY)) return false;
		if (type !== "event") return false;
		if (
			value.marker !== undefined &&
			(typeof value.marker !== "string" ||
				!/^[a-zA-Z0-9_-]{1,64}$/.test(value.marker))
		)
			return false;
		if (value.kind !== undefined && value.kind !== "agent") return false;
		if (!text(name, 1, MAX_NAME) || CONTROL.test(name)) return false;
		if (!text(user_id, 1, MAX_USER_ID) || CONTROL.test(user_id)) return false;
		if (typeof idempotency_key !== "string") return false;
		if (!IDEMPOTENCY_KEY.test(idempotency_key)) return false;
		if (url !== undefined) {
			if (typeof url !== "string" || url.length > MAX_URL) return false;
			if (!isHttpUrl(url)) return false;
		}
		if (properties !== undefined) {
			if (!isRecord(properties)) return false;
			const entries = Object.entries(properties);
			if (entries.length > MAX_PROPERTIES) return false;
			for (const [key, item] of entries) {
				if (!text(key, 0, MAX_PROPERTY_KEY)) return false;
				if (typeof item === "string") {
					if (!text(item, 0, MAX_PROPERTY_VALUE)) return false;
				} else if (typeof item === "number") {
					if (!Number.isFinite(item)) return false;
				} else if (typeof item !== "boolean") {
					return false;
				}
			}
		}
		if (time !== undefined) {
			if (typeof time !== "string" || !TIME.test(time)) return false;
		}
		// The size of the event as the server reads it, without unknown keys.
		const known: Record<string, unknown> = {};
		for (const field of FIELDS) {
			if (value[field] !== undefined) known[field] = value[field];
		}
		return wireBytes(known) <= MAX_EVENT_BYTES;
	} catch {
		// A getter that throws, a proxy, anything odd.
		return false;
	}
}

/**
 * True when the server's schema takes the traits of an identify (#178), a
 * copy of `traitsSchema` in `packages/core`. Never throws.
 */
export function isTraits(value: unknown): boolean {
	try {
		if (!isRecord(value)) return false;
		// A plain object only. A Date, a Map or a class with `toJSON` would
		// pass the checks below and send something else.
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return false;
		const entries = Object.entries(value);
		if (entries.length > MAX_TRAITS) return false;
		for (const [key, item] of entries) {
			if (!text(key, 0, MAX_PROPERTY_KEY)) return false;
			if (typeof item === "string") {
				if (!text(item, 0, MAX_TRAIT_VALUE)) return false;
			} else if (typeof item === "number") {
				if (!Number.isFinite(item)) return false;
			} else if (typeof item !== "boolean") {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}
