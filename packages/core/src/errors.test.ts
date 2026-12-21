import { describe, expect, it } from "vitest";
import {
	ERROR_CODES,
	ERROR_STATUS,
	errorBody,
	errorBodySchema,
} from "./errors.js";

describe("error codes", () => {
	it("are a fixed list, so a new code is a deliberate change to this test", () => {
		expect([...ERROR_CODES]).toEqual([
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
		]);
	});

	it("each has one status", () => {
		expect(ERROR_STATUS).toEqual({
			bad_request: 400,
			validation_failed: 400,
			not_found: 404,
			conflict: 409,
			bad_gateway: 502,
			internal_error: 500,
			query_timeout: 504,
			busy: 503,
			unauthorized: 401,
			forbidden: 403,
			rate_limited: 429,
		});
	});
});

describe("errorBody", () => {
	it("builds the one error shape and the schema accepts it", () => {
		const body = errorBody("not_found", "Not found.", "req-1");
		expect(body).toEqual({
			error: { code: "not_found", message: "Not found.", request_id: "req-1" },
		});
		expect(errorBodySchema.safeParse(body).success).toBe(true);
	});

	it("carries field names only when it is given some", () => {
		const body = errorBody("validation_failed", "No.", "req-1", ["name"]);
		expect(body.error.fields).toEqual(["name"]);
		expect(errorBodySchema.safeParse(body).success).toBe(true);
	});

	it("rejects a code that is not in the list", () => {
		const bad = { error: { code: "nope", message: "x", request_id: "y" } };
		expect(errorBodySchema.safeParse(bad).success).toBe(false);
	});
});
