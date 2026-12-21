import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	API_KEY_PREFIX,
	bearerKeyOf,
	hashApiKey,
	KEY_ID_LENGTH,
	keyRuleFor,
	mayCreateKey,
	newApiKey,
	parseApiKey,
	SCOPES,
	scopeAllows,
} from "./keys.js";

/**
 * The API key's shape, its hash and the scope check (#55). The key is made at
 * run time in every test. A key-shaped literal would trip the secret scan.
 */

describe("an API key", () => {
	it("is mmk_, a public id of 12 characters, and a secret of 32 random bytes in base64url", () => {
		const made = newApiKey();
		expect(made.key.startsWith(API_KEY_PREFIX)).toBe(true);
		expect(made.id).toMatch(/^[a-z0-9]{12}$/);
		expect(KEY_ID_LENGTH).toBe(12);
		expect(made.key).toBe(`${API_KEY_PREFIX}${made.id}_${made.secret}`);
		expect(made.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(made.secret, "base64url")).toHaveLength(32);
		const other = newApiKey();
		expect(other.id).not.toBe(made.id);
		expect(other.secret).not.toBe(made.secret);
	});

	it("is stored as the SHA-256 of the whole key, and never as the key", () => {
		const { key } = newApiKey();
		const hash = hashApiKey(key);
		expect(hash).toEqual(createHash("sha256").update(key).digest());
		expect(hash).toHaveLength(32);
		expect(hash.toString("utf8")).not.toContain(key);
	});

	it("parses back to its id, and anything of another shape parses to nothing", () => {
		const made = newApiKey();
		expect(parseApiKey(made.key)).toEqual({ id: made.id, key: made.key });
		for (const bad of [
			"",
			made.secret,
			`${made.key}x`,
			made.key.slice(0, -1),
			made.key.toUpperCase(),
			`mmx_${made.id}_${made.secret}`,
			`${API_KEY_PREFIX}${made.id.toUpperCase()}_${made.secret}`,
			`${API_KEY_PREFIX}${made.id}-${made.secret}`,
			` ${made.key}`,
			`${made.key}\n`,
		]) {
			expect(parseApiKey(bad), JSON.stringify(bad.slice(0, 8))).toBeNull();
		}
	});

	it("is read from `Authorization: Bearer <key>` only", () => {
		const { key } = newApiKey();
		expect(bearerKeyOf(`Bearer ${key}`)).toBe(key);
		expect(bearerKeyOf(`bearer ${key}`)).toBe(key);
		for (const bad of [
			key,
			`Basic ${key}`,
			`Bearer  ${key}`,
			`Bearer ${key} x`,
			"Bearer",
			"",
		]) {
			expect(bearerKeyOf(bad)).toBeNull();
		}
	});
});

describe("the scopes", () => {
	it("are ingest, revenue, read, manage and markers", () => {
		expect(SCOPES).toEqual(["ingest", "revenue", "read", "manage", "markers"]);
	});

	it("give each scope only itself, so an ingest key cannot write revenue and a read key cannot write", () => {
		expect(scopeAllows(["ingest"], "revenue")).toBe(false);
		expect(scopeAllows(["ingest"], "ingest")).toBe(true);
		expect(scopeAllows(["revenue"], "ingest")).toBe(false);
		expect(scopeAllows(["read"], "manage")).toBe(false);
		expect(scopeAllows(["manage"], "read")).toBe(false);
		expect(scopeAllows(["read", "manage"], "manage")).toBe(true);
		expect(scopeAllows(["ingest", "read", "manage"], "revenue")).toBe(false);
	});
});

describe("the rule of each route for a key", () => {
	const ID = "00000000-0000-4000-8000-000000000001";
	const rule = (method: string, path: string) => {
		const found = keyRuleFor(method, path);
		return found === null
			? null
			: {
					scope: found.scope,
					siteId: found.siteId,
					everySite: found.everySite,
				};
	};

	it("gives reads to `read` and writes to `manage`", () => {
		expect(rule("GET", "/v1/sites")).toEqual({
			scope: "read",
			siteId: null,
			everySite: false,
		});
		expect(rule("GET", "/v1/sites/summary")?.scope).toBe("read");
		expect(rule("GET", `/v1/sites/${ID}`)).toEqual({
			scope: "read",
			siteId: ID,
			everySite: false,
		});
		for (const kind of [
			"totals",
			"timeseries",
			"breakdown",
			"actors",
			"journey",
			"buyer-paths",
			"purchase-time",
			"funnel",
		]) {
			expect(rule("POST", `/v1/sites/${ID}/query/${kind}`)).toEqual({
				scope: "read",
				siteId: ID,
				everySite: false,
			});
		}
		expect(rule("GET", `/v1/sites/${ID}/query/live`)?.scope).toBe("read");
		expect(rule("GET", "/v1/keys")?.scope).toBe("manage");
		expect(rule("POST", "/v1/sites")).toEqual({
			scope: "manage",
			siteId: null,
			everySite: true,
		});
		expect(rule("PATCH", `/v1/sites/${ID}`)?.scope).toBe("manage");
		expect(rule("PUT", `/v1/sites/${ID}/pin`)?.siteId).toBe(ID);
		expect(rule("DELETE", `/v1/sites/${ID}/pin`)?.scope).toBe("manage");
		expect(rule("POST", `/v1/sites/${ID}/pin`)?.scope).toBe("manage");
		expect(rule("POST", `/v1/sites/${ID}/pin`)?.siteId).toBe(ID);
		expect(rule("POST", `/v1/sites/${ID}/identify-secret`)?.siteId).toBe(ID);
		const imports = `/v1/sites/${ID}/history`;
		for (const [method, path] of [
			["POST", imports],
			["GET", imports],
			["GET", `${imports}/${ID}`],
			["GET", `${imports}/${ID}/verify`],
			["DELETE", `${imports}/${ID}`],
			["POST", `${imports}/${ID}/activate`],
			["POST", `${imports}/${ID}/rollback`],
			["POST", `${imports}/${ID}/chunks`],
		] as const)
			expect(rule(method, path)).toEqual({
				scope: "manage",
				siteId: ID,
				everySite: false,
			});
		expect(rule("GET", `${imports}/${ID}/activate`)).toBeNull();
		expect(rule("POST", "/v1/keys")?.scope).toBe("manage");
		expect(rule("DELETE", "/v1/keys/abcdefghijkl")?.scope).toBe("manage");
	});

	it("never lets a key reach the session routes, a method it does not name or a path it does not know", () => {
		for (const [method, path] of [
			["POST", "/v1/auth/sign-out"],
			["GET", "/v1/auth/session"],
			["DELETE", "/v1/sites"],
			["POST", `/v1/sites/${ID}`],
			["POST", `/v1/sites/${ID}/query/live`],
			["GET", `/v1/sites/${ID}/query/actors`],
			["GET", `/v1/sites/${ID}/query/journey`],
			["GET", `/v1/sites/${ID}/query/buyer-paths`],
			["GET", `/v1/sites/${ID}/query/purchase-time`],
			["GET", "/v1/no-such-route"],
			["GET", `/v1/sites/${ID}/x/y`],
		] as const) {
			expect(rule(method, path), `${method} ${path}`).toBeNull();
		}
	});
});

describe("no escalation when a key makes a key", () => {
	const SITE_A = "00000000-0000-4000-8000-00000000000a";
	const SITE_B = "00000000-0000-4000-8000-00000000000b";

	it("lets the owner combine the general scopes", () => {
		expect(
			mayCreateKey(
				{ kind: "owner" },
				{ scopes: ["ingest", "revenue", "read", "manage"], siteId: null },
			),
		).toBe("ok");
	});

	it("lets a key make a key with scopes it holds, for its own site or a narrower one", () => {
		const unrestricted = {
			kind: "key" as const,
			scopes: ["read", "manage"] as const,
			siteId: null,
		};
		expect(
			mayCreateKey(unrestricted, { scopes: ["read"], siteId: SITE_A }),
		).toBe("ok");
		expect(
			mayCreateKey(unrestricted, { scopes: ["read", "manage"], siteId: null }),
		).toBe("ok");
		const restricted = { ...unrestricted, siteId: SITE_A };
		expect(mayCreateKey(restricted, { scopes: ["read"], siteId: SITE_A })).toBe(
			"ok",
		);
	});

	it("refuses a scope the key does not hold", () => {
		const key = {
			kind: "key" as const,
			scopes: ["manage"] as const,
			siteId: null,
		};
		expect(
			mayCreateKey(key, { scopes: ["manage", "read"], siteId: null }),
		).toBe("forbidden");
		expect(mayCreateKey(key, { scopes: ["revenue"], siteId: null })).toBe(
			"forbidden",
		);
	});

	it("refuses a site key an unrestricted key, and answers another site as if it did not exist", () => {
		const key = {
			kind: "key" as const,
			scopes: ["read", "manage"] as const,
			siteId: SITE_A,
		};
		expect(mayCreateKey(key, { scopes: ["read"], siteId: null })).toBe(
			"forbidden",
		);
		expect(mayCreateKey(key, { scopes: ["read"], siteId: SITE_B })).toBe(
			"not_found",
		);
	});
});
