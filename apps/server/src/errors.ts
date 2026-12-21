import {
	COOKIE_LIFETIME_RULE,
	ERROR_STATUS,
	type ErrorCode,
	errorBody,
} from "@folkstats/core";
import type { Context } from "hono";
import type { AppEnv } from "./app.js";

/**
 * Every error the server itself produces goes out through here, in the one
 * shape from `@folkstats/core`. A message is fixed text written in this
 * file. It never holds a value, a key or a path taken from the request, and
 * never the message of an exception.
 */
export const MESSAGES: Record<ErrorCode, string> = {
	bad_request: "The request could not be read.",
	validation_failed: "The request did not match the schema.",
	not_found: "Nothing is served at this path.",
	conflict: "Another record already holds a value that has to be unique.",
	bad_gateway: "The dashboard did not answer.",
	internal_error:
		"Something went wrong on the server. Quote the request id when you report it.",
	query_timeout:
		"The query took too long and was stopped. Try a shorter range or fewer filters.",
	busy: "The server is busy with other queries. Try again in a moment.",
	unauthorized: "Sign in first. The credentials were missing or refused.",
	forbidden: "The request was refused.",
	rate_limited: "Too many attempts. Try again later.",
};

/** Call only after site scope and authorization checks. */
export function sendPrivacyRefusal(c: Context<AppEnv>) {
	return c.json(
		errorBody(
			"forbidden",
			"This feature is unavailable in Privacy mode.",
			c.get("requestId"),
		),
		403,
	);
}

/** Config-backed funnels can be changed only by a managing key (#88). */
export function sendConfigReadOnly(c: Context<AppEnv>) {
	return c.json(
		errorBody(
			"forbidden",
			"This funnel is read-only here. Edit metrics.config.json and run apply.",
			c.get("requestId"),
		),
		403,
	);
}

export function sendError<C extends ErrorCode>(
	c: Context<AppEnv>,
	code: C,
	fields?: string[],
) {
	return c.json(
		errorBody(code, MESSAGES[code], c.get("requestId"), fields),
		ERROR_STATUS[code],
	);
}

/**
 * The name `fields` gives a key the schema does not take (#305). The key is
 * the client's, so it is never echoed. This fixed word stands in its place,
 * after the path of the object that holds it, such as `filters[].(unknown)`,
 * or alone for the top of the body or the query. It cannot be the name of a
 * schema field, because a field name is only letters, digits, `_` and `-`
 * (`FIELD_NAME` here and `FIELD` in the tracking plan's routes), so it never
 * holds a parenthesis.
 */
export const UNKNOWN_FIELD = "(unknown)";

/** The message of a validation failure that names an unknown field. */
export const UNKNOWN_FIELD_MESSAGE =
	"The request did not match the schema. A field this route does not take is named (unknown) in fields, after the object that holds it.";

/**
 * The answer to a request that does not match its schema. Every validation
 * hook sends it, with the names from `failedFields` or, for the tracking
 * plan, `planFields`. Messages use fixed text, including the duration help for
 * a rejected site cookie lifetime. Never return the raw Zod message.
 */
export function sendValidationFailure(c: Context<AppEnv>, fields: string[]) {
	const unknown = fields.some(
		(name) => name === UNKNOWN_FIELD || name.endsWith(`.${UNKNOWN_FIELD}`),
	);
	return c.json(
		errorBody(
			"validation_failed",
			unknown
				? UNKNOWN_FIELD_MESSAGE
				: fields.includes("settings.cookie_lifetime")
					? COOKIE_LIFETIME_RULE
					: MESSAGES.validation_failed,
			c.get("requestId"),
			fields,
		),
		ERROR_STATUS.validation_failed,
	);
}

/**
 * The names of the schema fields that failed, from a zod error.
 *
 * A name comes from the path of an issue, which follows the schema. A list
 * index is written as `[]` so no number is echoed. A key the schema does
 * not take (an unrecognized key) is named by the path of the object that
 * holds it and the fixed word `(unknown)`, never by the key itself, which
 * is the client's (#305). An issue about an invalid record key is dropped.
 * A schema that accepts keys the client chooses, a record or a catchall,
 * would name them in a path, so a route must not use one under this hook
 * without its own review.
 * No value, no key of an issue and no zod message is ever read here.
 */
export const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const MAX_FIELDS = 20;

export function failedFields(
	issues: readonly {
		code: string;
		path: readonly PropertyKey[];
	}[],
): string[] {
	const names = new Set<string>();
	for (const issue of issues) {
		if (issue.code === "invalid_key") continue;
		const unknown = issue.code === "unrecognized_keys";
		let name = "";
		let usable = unknown || issue.path.length > 0;
		for (const part of issue.path) {
			if (typeof part === "number") {
				name += "[]";
			} else if (typeof part === "string" && FIELD_NAME.test(part)) {
				name += name === "" ? part : `.${part}`;
			} else {
				usable = false;
			}
		}
		if (unknown)
			name = name === "" ? UNKNOWN_FIELD : `${name}.${UNKNOWN_FIELD}`;
		if (usable) names.add(name);
		if (names.size >= MAX_FIELDS) break;
	}
	return [...names];
}
