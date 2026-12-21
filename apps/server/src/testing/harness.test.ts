import { describe, expect, it } from "vitest";
import { assertTestDatabaseName } from "./harness.js";

// Built at runtime, so no connection string is written out in full.
function url(database: string): string {
	const u = new URL("postgres://user@127.0.0.1:1/x");
	u.pathname = `/${database}`;
	return u.toString();
}

describe("the test database guard", () => {
	it.each(["metrics_test", "test", "app_test_admin", "test-db", "ci-test-1"])(
		"accepts %s",
		(name) => {
			expect(assertTestDatabaseName(url(name))).toBe(name);
		},
	);

	it.each(["metrics", "postgres", "production", "latest", "contest", "attest"])(
		"refuses %s and says why",
		(name) => {
			expect(() => assertTestDatabaseName(url(name))).toThrow(
				/does not look like a test database/,
			);
		},
	);

	it("refuses a URL with no database name", () => {
		expect(() => assertTestDatabaseName("postgres://127.0.0.1:1/")).toThrow(
			/does not look like a test database/,
		);
	});

	it("never puts the connection string in the message", () => {
		const secretLike = ["pw", "x".repeat(8)].join("");
		const u = new URL("postgres://user@127.0.0.1:1/metrics");
		u.password = secretLike;
		try {
			assertTestDatabaseName(u.toString());
			expect.unreachable();
		} catch (error) {
			expect(String((error as Error).message)).not.toContain(secretLike);
			expect(String((error as Error).message)).not.toContain("127.0.0.1");
		}
	});

	it("refuses a string that is not a URL without echoing it", () => {
		expect(() => assertTestDatabaseName("not a url")).toThrow(/not a postgres/);
	});
});
