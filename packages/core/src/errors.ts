import { z } from "zod";

/**
 * The one shape of every error the server itself produces. The list of codes
 * is fixed. A new code is a deliberate change here and in its test, and the
 * CLI and the dashboard read the same list.
 */
export const ERROR_CODES = [
	"bad_request",
	"validation_failed",
	"not_found",
	"conflict",
	"bad_gateway",
	"internal_error",
	"query_timeout",
	"busy",
	"unauthorized",
	"forbidden",
	"rate_limited",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The HTTP status each code is sent with. */
export const ERROR_STATUS = {
	bad_request: 400,
	validation_failed: 400,
	not_found: 404,
	conflict: 409,
	bad_gateway: 502,
	internal_error: 500,
	/** A query ran past its time limit and was stopped (#13). */
	query_timeout: 504,
	/** Every connection of the query pool was in use for too long (#13). */
	busy: 503,
	/** No owner's session, or a wrong token, email or password (#47). */
	unauthorized: 401,
	/** A write without the session's CSRF token, or a form from another origin (#47). */
	forbidden: 403,
	/** Too many attempts at the claim or the sign-in, for the whole install (#47). */
	rate_limited: 429,
} as const satisfies Record<ErrorCode, number>;

export const errorBodySchema = z
	.object({
		error: z.object({
			code: z.enum(ERROR_CODES),
			message: z.string(),
			request_id: z.string(),
			// Names of schema fields that failed. Never a value or a key from the
			// request. A key the schema does not take is named by the object
			// that holds it and the fixed word `(unknown)` (#305).
			fields: z.array(z.string()).optional(),
		}),
	})
	.meta({ id: "ErrorResponse" });

export type ErrorBody = z.infer<typeof errorBodySchema>;

export function errorBody(
	code: ErrorCode,
	message: string,
	requestId: string,
	fields?: string[],
): ErrorBody {
	return {
		error: {
			code,
			message,
			request_id: requestId,
			...(fields === undefined ? {} : { fields }),
		},
	};
}
