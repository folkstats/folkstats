import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EnvError, parseEnv } from "./env.js";

function validEnv(): Record<string, string> {
	return {
		METRICS_DATABASE_URL: `postgres://metrics:${randomBytes(8).toString("hex")}@postgres:5432/metrics`,
		METRICS_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
		METRICS_BOOTSTRAP_TOKEN: randomBytes(32).toString("base64url"),
	};
}

function failure(source: Record<string, string | undefined>): EnvError {
	try {
		parseEnv(source);
	} catch (error) {
		expect(error).toBeInstanceOf(EnvError);
		return error as EnvError;
	}
	throw new Error("parseEnv did not throw");
}

describe("parseEnv", () => {
	it("accepts a valid set and fills the defaults", () => {
		const env = parseEnv(validEnv());
		expect(env.METRICS_LISTEN_PORT).toBe(3210);
		expect(env.METRICS_LISTEN_HOST).toBe("127.0.0.1");
		expect(env.METRICS_PUBLIC_URL).toBe("http://127.0.0.1:3210");
		expect(env.METRICS_DASHBOARD_URL).toBe("http://dashboard:3000");
		expect(env.METRICS_COMMIT).toBe("unknown");
	});

	it("keeps an explicit public URL as an origin", () => {
		const env = parseEnv({
			...validEnv(),
			METRICS_PUBLIC_URL: "https://stats.example.com/",
		});
		expect(env.METRICS_PUBLIC_URL).toBe("https://stats.example.com");
	});

	it("names a missing variable", () => {
		const source = validEnv();
		delete (source as Record<string, string | undefined>)
			.METRICS_ENCRYPTION_KEY;
		const error = failure(source);
		expect(error.message).toContain("METRICS_ENCRYPTION_KEY");
		expect(error.message).toContain("missing");
	});

	it("treats an empty variable as missing", () => {
		const error = failure({ ...validEnv(), METRICS_BOOTSTRAP_TOKEN: "" });
		expect(error.message).toContain("METRICS_BOOTSTRAP_TOKEN");
		expect(error.message).toContain("missing");
	});

	it("names a malformed variable and never shows its value", () => {
		const secret = `not-hex-${randomBytes(12).toString("hex")}-zz`;
		const error = failure({ ...validEnv(), METRICS_ENCRYPTION_KEY: secret });
		expect(error.message).toContain("METRICS_ENCRYPTION_KEY");
		expect(error.message).toContain("malformed");
		expect(error.message).not.toContain(secret);
	});

	it("never shows the value of a malformed connection string", () => {
		const password = randomBytes(12).toString("hex");
		const value = `mysql://metrics:${password}@postgres/metrics`;
		const error = failure({ ...validEnv(), METRICS_DATABASE_URL: value });
		expect(error.message).toContain("METRICS_DATABASE_URL");
		expect(error.message).not.toContain(password);
		expect(error.message).not.toContain(value);
	});

	it("reports every bad variable in one message", () => {
		const error = failure({
			METRICS_LISTEN_PORT: "99999",
			METRICS_DASHBOARD_URL: "http://user:pw@dashboard:3000/path",
		});
		for (const name of [
			"METRICS_DATABASE_URL",
			"METRICS_ENCRYPTION_KEY",
			"METRICS_BOOTSTRAP_TOKEN",
			"METRICS_LISTEN_PORT",
			"METRICS_DASHBOARD_URL",
		]) {
			expect(error.message).toContain(name);
		}
		expect(error.message).not.toContain("99999");
		expect(error.message).not.toContain("pw@");
	});
	it("requires explicit translation networks and normalizes a comma-separated /96 list", () => {
		expect(parseEnv(validEnv()).METRICS_TRANSLATION_PREFIXES).toEqual([]);
		expect(
			parseEnv({ ...validEnv(), METRICS_TRANSLATION_PREFIXES: "" })
				.METRICS_TRANSLATION_PREFIXES,
		).toEqual([]);
		expect(
			parseEnv({
				...validEnv(),
				METRICS_TRANSLATION_PREFIXES: " 64:FF9B::/96, 2001:db8:122:344::/96 ",
			}).METRICS_TRANSLATION_PREFIXES,
		).toEqual(["64:ff9b::/96", "2001:db8:122:344::/96"]);
	});
	it("refuses ambiguous, malformed and unsupported prefix layouts without printing them", () => {
		for (const value of [
			"::/96",
			"::ffff:0:0/96",
			"203.0.113.0/24",
			"64:ff9b:1::/48",
			"64:ff9b::/64",
			"64:ff9b::1/96",
			"64:ff9b::%zone/96",
			"64:ff9b::/96,bad",
			"64:ff9b::/96,",
			"2001:db8:122:344:abcd::/96",
			"2001:db8::",
		]) {
			const error = failure({
				...validEnv(),
				METRICS_TRANSLATION_PREFIXES: value,
			});
			expect(error.message).toContain(
				"METRICS_TRANSLATION_PREFIXES is malformed",
			);
			expect(error.message).not.toContain(value);
		}
	});
	it("has no trusted proxy by default", () => {
		expect(parseEnv(validEnv()).METRICS_TRUSTED_PROXIES).toEqual([]);
		expect(
			parseEnv({ ...validEnv(), METRICS_TRUSTED_PROXIES: "" })
				.METRICS_TRUSTED_PROXIES,
		).toEqual([]);
	});

	it("reads a list of addresses and ranges, spaces and all", () => {
		const env = parseEnv({
			...validEnv(),
			METRICS_TRUSTED_PROXIES:
				" 172.18.0.1, 10.0.0.0/8 ,::ffff:192.0.2.1,fd00::/8 ",
		});
		expect(env.METRICS_TRUSTED_PROXIES).toEqual([
			"172.18.0.1",
			"10.0.0.0/8",
			"192.0.2.1",
			"fd00::/8",
		]);
	});

	it("names a malformed trusted proxy and never shows its value", () => {
		for (const bad of [
			"172.18.0.1,proxy-7f3a.internal",
			"172.18.0.0/40",
			"172.18.0.1,,10.0.0.1",
			"0.0.0.0/0",
		]) {
			const error = failure({ ...validEnv(), METRICS_TRUSTED_PROXIES: bad });
			expect(error.message).toContain("METRICS_TRUSTED_PROXIES");
			expect(error.message).toContain("malformed");
			expect(error.message).not.toContain("proxy-7f3a");
			expect(error.message).not.toContain("172.18.0");
			expect(error.message).not.toContain("/40");
		}
	});

	it("runs the background jobs by default, and turns them off with off (#63)", () => {
		expect(parseEnv(validEnv()).METRICS_JOBS).toBe("on");
		expect(parseEnv({ ...validEnv(), METRICS_JOBS: "" }).METRICS_JOBS).toBe(
			"on",
		);
		expect(parseEnv({ ...validEnv(), METRICS_JOBS: "off" }).METRICS_JOBS).toBe(
			"off",
		);
		expect(parseEnv({ ...validEnv(), METRICS_JOBS: "on" }).METRICS_JOBS).toBe(
			"on",
		);
	});

	it("refuses any other word for the jobs switch, so a typo never turns them off or on by surprise", () => {
		for (const bad of ["false", "0", "OFF", "no"]) {
			const error = failure({ ...validEnv(), METRICS_JOBS: bad });
			expect(error.message).toContain(
				"METRICS_JOBS is malformed (expected on or off)",
			);
		}
	});
});

it("keeps country lookup optional, accepting only an absolute file path", () => {
	const path = "/data/dbip-country-lite-2026-12.csv";
	expect(
		parseEnv({ ...validEnv(), METRICS_COUNTRY_FILE: "" }).METRICS_COUNTRY_FILE,
	).toBeUndefined();
	expect(
		parseEnv({ ...validEnv(), METRICS_COUNTRY_FILE: path })
			.METRICS_COUNTRY_FILE,
	).toBe(path);
	const error = failure({
		...validEnv(),
		METRICS_COUNTRY_FILE: "https://private.example/secret",
	});
	expect(error.message).toContain("METRICS_COUNTRY_FILE");
	expect(error.message).not.toContain("private.example");
});

describe("operator-owned Search Console OAuth", () => {
	const client = {
		METRICS_GOOGLE_CLIENT_ID: "demo.apps.googleusercontent.com",
		METRICS_GOOGLE_CLIENT_SECRET: randomBytes(22).toString("base64url"),
	};

	it("stays off by default, including empty Compose values", () => {
		const env = parseEnv({
			...validEnv(),
			METRICS_GOOGLE_CLIENT_ID: "",
			METRICS_GOOGLE_CLIENT_SECRET: "",
		});
		expect(env.METRICS_GOOGLE_CLIENT_ID).toBeUndefined();
		expect(env.METRICS_GOOGLE_CLIENT_SECRET).toBeUndefined();
	});
	it.each([
		"http://localhost:3210",
		"http://127.0.0.1:3210",
		"https://metrics.example.org",
	])("accepts a complete pair on %s", (url) => {
		expect(
			parseEnv({ ...validEnv(), ...client, METRICS_PUBLIC_URL: url }),
		).toMatchObject(client);
	});
	it.each([
		{ METRICS_GOOGLE_CLIENT_SECRET: "" },
		{ METRICS_GOOGLE_CLIENT_ID: "" },
		{ METRICS_GOOGLE_CLIENT_ID: " secret pasted here " },
		{ METRICS_GOOGLE_CLIENT_ID: "other.example" },
		{ METRICS_GOOGLE_CLIENT_SECRET: "line\nbreak" },
		{ METRICS_PUBLIC_URL: "http://metrics.example.org" },
		{ METRICS_PUBLIC_URL: "http://localhost.example.org" },
	])(
		"rejects incomplete or unsafe setup without printing credentials (%#)",
		(change) => {
			const error = failure({ ...validEnv(), ...client, ...change });
			expect(error.message).toContain(Object.keys(change)[0]);
			expect(error.message).not.toContain(client.METRICS_GOOGLE_CLIENT_SECRET);
			expect(error.message).not.toContain(client.METRICS_GOOGLE_CLIENT_ID);
			expect(error.message).not.toContain("pasted");
		},
	);
});
