import { randomBytes } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTrustedProxies } from "../client-address.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	get,
	ownerSession,
	type RawResponse,
	serveApp,
	testOptions,
} from "../test-helpers.js";
import { AUTH_LIMITS } from "./rate-limit.js";
import { hashToken, newToken } from "./tokens.js";

/**
 * The claim, the owner's sign-in, the session gate on /v1 and the CSRF token
 * (#47), through the real listener. Every guard here was broken once on
 * purpose and its test seen to fail. The pull request says which.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

// Built at run time. A literal that looks like a token or a password would
// trip the secret scan.
const makeToken = () => randomBytes(24).toString("base64url");
const makePassword = () => `pw-${randomBytes(12).toString("hex")}`;

async function boot(
	options: {
		token?: string | null;
		attempts?: number;
		owners?: ReturnType<typeof fakeOwnerStore>;
		trusted?: string[];
	} = {},
) {
	const owners = options.owners ?? fakeOwnerStore();
	const token = options.token === undefined ? makeToken() : options.token;
	const sites = fakeSiteStore();
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				owners,
				sites,
				...(token === null ? {} : { bootstrapToken: token }),
				...(options.trusted === undefined
					? {}
					: { trustedProxies: createTrustedProxies(options.trusted) }),
				...(options.attempts === undefined
					? {}
					: {
							authLimits: {
								...AUTH_LIMITS,
								perClient: options.attempts,
								maxClients: 100,
							},
						}),
			}),
		),
	);
	cleanups.push(served.close);
	const port = served.port;
	const origin = `http://127.0.0.1:${port}`;
	const json = (
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) =>
		get(port, path, {
			method,
			headers: {
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...headers,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const form = (
		path: string,
		fields: Record<string, string>,
		headers: Record<string, string> = { origin },
	) =>
		get(port, path, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				...headers,
			},
			body: new URLSearchParams(fields).toString(),
		});
	return { owners, token, sites, port, origin, json, form };
}

const code = (res: RawResponse) => {
	const body = JSON.parse(res.body.toString());
	expect(errorBodySchema.safeParse(body).success).toBe(true);
	return body.error.code as string;
};

const setCookie = (res: RawResponse) => res.headers["set-cookie"] ?? [];
const cookieOf = (res: RawResponse) =>
	(setCookie(res)[0] ?? "").split(";")[0] as string;

async function claimed(options: Parameters<typeof boot>[0] = {}) {
	const app = await boot(options);
	const email = `Owner-${randomBytes(3).toString("hex")}@Example.Test`;
	const password = makePassword();
	const res = await app.json("POST", "/v1/claim", {
		token: app.token,
		email,
		password,
	});
	expect(res.status, res.body.toString()).toBe(204);
	return { ...app, email, password };
}

async function signedIn(options: Parameters<typeof boot>[0] = {}) {
	const app = await claimed(options);
	const res = await app.json("POST", "/v1/auth/sign-in", {
		email: app.email,
		password: app.password,
	});
	expect(res.status, res.body.toString()).toBe(200);
	const body = JSON.parse(res.body.toString());
	return {
		...app,
		cookie: cookieOf(res),
		csrf: body.csrf_token as string,
	};
}

describe("before the install is claimed", () => {
	it("answers 401 on /v1, and the claim is open", async () => {
		const app = await boot();
		const sites = await app.json("GET", "/v1/sites");
		expect(sites.status).toBe(401);
		expect(code(sites)).toBe("unauthorized");
		const summary = await app.json("GET", "/v1/sites/summary");
		expect(summary.status).toBe(401);
		const open = await app.json("GET", "/v1/claim");
		expect(open.status).toBe(204);
		const signIn = await app.json("POST", "/v1/auth/sign-in", {
			email: "a@example.test",
			password: makePassword(),
		});
		expect(signIn.status).toBe(401);
		expect(setCookie(signIn)).toEqual([]);
	});

	it("refuses the claim with no token configured, as if it were not there", async () => {
		const app = await boot({ token: null });
		expect((await app.json("GET", "/v1/claim")).status).toBe(404);
		const res = await app.json("POST", "/v1/claim", {
			token: makeToken(),
			email: "a@example.test",
			password: makePassword(),
		});
		expect(res.status).toBe(404);
		expect(app.owners.owner).toBeNull();
	});
});

describe("the claim", () => {
	it("makes the owner once, with a hashed password and a lower case email, and does not sign in", async () => {
		const app = await claimed();
		expect(app.owners.owner?.email).toBe(app.email.toLowerCase());
		expect(app.owners.owner?.passwordHash).toMatch(/^\$argon2id\$/);
		expect(app.owners.owner?.passwordHash).not.toContain(app.password);
		expect(app.owners.sessions.size).toBe(0);
		expect((await app.json("GET", "/v1/claim")).status).toBe(404);
	});

	it("answers 404 to a second claim, even with the right token, and keeps the first owner", async () => {
		const app = await claimed();
		const first = app.owners.owner;
		const again = await app.json("POST", "/v1/claim", {
			token: app.token,
			email: "second@example.test",
			password: makePassword(),
		});
		expect(again.status).toBe(404);
		expect(code(again)).toBe("not_found");
		expect(app.owners.owner).toEqual(first);
		const form = await app.form("/v1/claim", {
			token: app.token as string,
			email: "second@example.test",
			password: makePassword(),
		});
		expect(form.status).toBe(303);
		expect(form.headers.location).toBe("/sign-in");
		expect(app.owners.owner).toEqual(first);
	});

	it("refuses a wrong token with 401 and makes no owner", async () => {
		const app = await boot();
		const token = app.token as string;
		for (const wrong of [makeToken(), `${token}x`, token.slice(1), " "]) {
			const res = await app.json("POST", "/v1/claim", {
				token: wrong,
				email: "a@example.test",
				password: makePassword(),
			});
			expect(res.status, wrong).toBe(401);
			expect(code(res)).toBe("unauthorized");
		}
		expect(app.owners.owner).toBeNull();
		expect((await app.json("GET", "/v1/claim")).status).toBe(204);
	});

	it("is limited for the whole install, and a limited attempt is refused even with the right token", async () => {
		const app = await boot({ attempts: 3 });
		for (let i = 0; i < 3; i++) {
			const res = await app.json("POST", "/v1/claim", {
				token: makeToken(),
				email: "a@example.test",
				password: makePassword(),
			});
			expect(res.status).toBe(401);
		}
		const limited = await app.json("POST", "/v1/claim", {
			token: app.token,
			email: "a@example.test",
			password: makePassword(),
		});
		expect(limited.status).toBe(429);
		expect(code(limited)).toBe("rate_limited");
		expect(app.owners.owner).toBeNull();
	});

	it("lets only one of two claims made at once through", async () => {
		const app = await boot();
		const [a, b] = await Promise.all(
			["a@example.test", "b@example.test"].map((email) =>
				app.json("POST", "/v1/claim", {
					token: app.token,
					email,
					password: makePassword(),
				}),
			),
		);
		expect([a?.status, b?.status].sort()).toEqual([204, 404]);
	});

	it("names only schema fields when the body is wrong, and never echoes it", async () => {
		const app = await boot();
		const short = randomBytes(3).toString("hex");
		const res = await app.json("POST", "/v1/claim", {
			token: app.token,
			email: `not-an-email-${short}`,
			password: short,
		});
		expect(res.status).toBe(400);
		const body = JSON.parse(res.body.toString());
		expect(body.error.code).toBe("validation_failed");
		expect(body.error.fields.sort()).toEqual(["email", "password"]);
		const text = `${res.body.toString()}${res.rawHeaders.join("\n")}`;
		expect(text).not.toContain(short);
		expect(text).not.toContain(app.token);
	});

	it("drops a key the claim and the sign-in do not take and never answers 400 for it (#305)", async () => {
		const app = await boot();
		// Unknown keys, built at runtime: one shaped like a secret, one with
		// control characters and one that is very long (#305).
		const unknownKeys = [
			["sk", "live", randomBytes(12).toString("hex")].join("_"),
			`ctl${randomBytes(4).toString("hex")}\u0000\u001b[2J\n`,
			`long${randomBytes(4).toString("hex")}${"q".repeat(5_000)}`,
		];
		for (const unknown of unknownKeys) {
			const wrong = await app.json("POST", "/v1/claim", {
				token: makeToken(),
				email: "a@example.test",
				password: makePassword(),
				[unknown]: "x",
			});
			expect(wrong.status).toBe(401);
			const bad = await app.json("POST", "/v1/claim", {
				token: app.token,
				email: "not-an-email",
				password: makePassword(),
				[unknown]: "x",
			});
			expect(bad.status).toBe(400);
			expect(JSON.parse(bad.body.toString()).error.fields).toEqual(["email"]);
			const signIn = await app.json("POST", "/v1/auth/sign-in", {
				email: "a@example.test",
				password: makePassword(),
				[unknown]: "x",
			});
			expect(signIn.status).toBe(401);
			for (const res of [wrong, bad, signIn]) {
				expect(
					`${res.body.toString()}${res.rawHeaders.join("\n")}`,
				).not.toContain(unknown.slice(0, 12));
			}
		}
	});

	it("refuses a password with fewer than 12 characters that are not white space (#164)", async () => {
		const app = await boot();
		for (const password of [
			" ".repeat(40),
			`${" ".repeat(20)}abc`,
			"\t\n a b c d e f g h i j k \n",
		]) {
			const res = await app.json("POST", "/v1/claim", {
				token: app.token,
				email: "a@example.test",
				password,
			});
			expect(res.status, JSON.stringify(password)).toBe(400);
			expect(JSON.parse(res.body.toString()).error.fields).toEqual([
				"password",
			]);
		}
		expect(app.owners.owner).toBeNull();
		// Twelve that are not white space, with spaces between, is a password.
		const res = await app.json("POST", "/v1/claim", {
			token: app.token,
			email: "a@example.test",
			password: "a b c d e f g h i j k l",
		});
		expect(res.status).toBe(204);
	});

	it("takes a form from this origin and answers with a redirect to the sign-in page", async () => {
		const app = await boot();
		const res = await app.form("/v1/claim", {
			token: app.token as string,
			email: "Form@Example.Test",
			password: makePassword(),
		});
		expect(res.status).toBe(303);
		expect(res.headers.location).toBe("/sign-in");
		expect(app.owners.owner?.email).toBe("form@example.test");
	});

	it("sends a form with a wrong token back to the sign-in page with a fixed word", async () => {
		const app = await boot();
		const res = await app.form("/v1/claim", {
			token: makeToken(),
			email: "a@example.test",
			password: makePassword(),
		});
		expect(res.status).toBe(303);
		expect(res.headers.location).toBe("/sign-in?error=claim");
		expect(app.owners.owner).toBeNull();
	});

	it("refuses a form that does not show it came from this origin", async () => {
		const app = await boot();
		const fields = {
			token: app.token as string,
			email: "a@example.test",
			password: makePassword(),
		};
		const cases: Record<string, string>[] = [
			{},
			{ origin: "http://evil.example.test" },
			{ origin: "null" },
			{ "sec-fetch-site": "cross-site", origin: app.origin },
			{ "sec-fetch-site": "same-site" },
		];
		for (const headers of cases) {
			const res = await app.form("/v1/claim", fields, headers);
			expect(res.status, JSON.stringify(headers)).toBe(403);
			expect(code(res)).toBe("forbidden");
		}
		expect(app.owners.owner).toBeNull();
	});
});

describe("the sign-in", () => {
	it("sets an HttpOnly, Secure, SameSite=Lax cookie that opens /v1, and gives the CSRF token", async () => {
		const app = await claimed();
		const res = await app.json("POST", "/v1/auth/sign-in", {
			email: app.email.toUpperCase(),
			password: app.password,
		});
		expect(res.status).toBe(200);
		const cookies = setCookie(res);
		expect(cookies).toHaveLength(1);
		expect(cookies[0]).toMatch(
			/^mm_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/,
		);
		const body = JSON.parse(res.body.toString());
		expect(Object.keys(body).sort()).toEqual(["csrf_token", "expires_at"]);
		expect(body.csrf_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		// The answer never holds the email or the password.
		expect(res.body.toString()).not.toContain(app.password);
		expect(res.body.toString().toLowerCase()).not.toContain(
			app.email.toLowerCase(),
		);
		// Only the hash of the token is stored.
		const token = cookieOf(res).slice("mm_session=".length);
		expect([...app.owners.sessions.keys()]).toEqual([
			hashToken(token).toString("hex"),
		]);
		const sites = await app.json("GET", "/v1/sites", undefined, {
			cookie: cookieOf(res),
		});
		expect(sites.status).toBe(200);
	});

	it("refuses a wrong password and an unknown email with the same 401, and sets no cookie", async () => {
		const app = await claimed();
		for (const body of [
			{ email: app.email, password: makePassword() },
			{ email: "someone@example.test", password: app.password },
			{ email: app.email, password: `${app.password}x` },
		]) {
			const res = await app.json("POST", "/v1/auth/sign-in", body);
			expect(res.status).toBe(401);
			expect(code(res)).toBe("unauthorized");
			expect(setCookie(res)).toEqual([]);
		}
		expect(app.owners.sessions.size).toBe(0);
	});

	it("limits a client behind a trusted proxy by its address, an IPv6 one by its /48 (#317)", async () => {
		const app = await claimed({ attempts: 2, trusted: ["127.0.0.1"] });
		const from = (address: string, password: string) =>
			app.json(
				"POST",
				"/v1/auth/sign-in",
				{ email: app.email, password },
				{ "x-forwarded-for": address },
			);
		// Two /64s of one /48 are one client.
		expect((await from("2001:db8:1:2::1", makePassword())).status).toBe(401);
		expect((await from("2001:db8:1:3::1", makePassword())).status).toBe(401);
		const limited = await from("2001:db8:1:4::1", app.password);
		expect(limited.status).toBe(429);
		expect(code(limited)).toBe("rate_limited");
		expect(setCookie(limited)).toEqual([]);
		// Another /48, and an IPv4 address, are not.
		expect((await from("2001:db8:2::1", makePassword())).status).toBe(401);
		expect((await from("198.51.100.7", app.password)).status).toBe(200);
	});

	it("is limited for the whole install, apart from the claim's limit", async () => {
		const app = await claimed({ attempts: 2 });
		for (let i = 0; i < 2; i++) {
			const res = await app.json("POST", "/v1/auth/sign-in", {
				email: app.email,
				password: makePassword(),
			});
			expect(res.status).toBe(401);
		}
		const limited = await app.json("POST", "/v1/auth/sign-in", {
			email: app.email,
			password: app.password,
		});
		expect(limited.status).toBe(429);
		expect(code(limited)).toBe("rate_limited");
		expect(setCookie(limited)).toEqual([]);
		const form = await app.form("/v1/auth/sign-in", {
			email: app.email,
			password: app.password,
		});
		expect(form.status).toBe(303);
		expect(form.headers.location).toBe("/sign-in?error=busy");
	});

	it("takes a form from this origin, sets the cookie and sends the browser to the first page", async () => {
		const app = await claimed();
		const res = await app.form("/v1/auth/sign-in", {
			email: app.email,
			password: app.password,
		});
		expect(res.status).toBe(303);
		expect(res.headers.location).toBe("/");
		expect(cookieOf(res)).toMatch(/^mm_session=[A-Za-z0-9_-]{43}$/);
		const wrong = await app.form("/v1/auth/sign-in", {
			email: app.email,
			password: makePassword(),
		});
		expect(wrong.status).toBe(303);
		expect(wrong.headers.location).toBe("/sign-in?error=sign-in");
		expect(setCookie(wrong)).toEqual([]);
	});

	it("refuses a form from another origin, so a page elsewhere cannot sign a person in", async () => {
		const app = await claimed();
		const res = await app.form(
			"/v1/auth/sign-in",
			{ email: app.email, password: app.password },
			{ origin: "http://evil.example.test" },
		);
		expect(res.status).toBe(403);
		expect(setCookie(res)).toEqual([]);
		const json = await app.json(
			"POST",
			"/v1/auth/sign-in",
			{ email: app.email, password: app.password },
			{ "sec-fetch-site": "cross-site" },
		);
		expect(json.status).toBe(403);
		expect(app.owners.sessions.size).toBe(0);
	});
});

describe("the session gate", () => {
	const newSite = () => ({
		name: "A site",
		slug: `s${randomBytes(4).toString("hex")}`,
		hostnames: [`s${randomBytes(4).toString("hex")}.example.test`],
	});

	it("refuses a write signed in with the cookie but without the CSRF token, or with a wrong one", async () => {
		const app = await signedIn();
		const without = await app.json("POST", "/v1/sites", newSite(), {
			cookie: app.cookie,
		});
		expect(without.status).toBe(403);
		expect(code(without)).toBe("forbidden");
		const wrong = await app.json("POST", "/v1/sites", newSite(), {
			cookie: app.cookie,
			"x-csrf-token": newToken(),
		});
		expect(wrong.status).toBe(403);
		expect(app.sites.sites).toHaveLength(0);
		const right = await app.json("POST", "/v1/sites", newSite(), {
			cookie: app.cookie,
			"x-csrf-token": app.csrf,
		});
		expect(right.status).toBe(201);
		const site = JSON.parse(right.body.toString());
		for (const [method, path, body] of [
			["PATCH", `/v1/sites/${site.id}`, { name: "B" }],
			["PUT", `/v1/sites/${site.id}/pin`, undefined],
			["DELETE", `/v1/sites/${site.id}/pin`, undefined],
		] as const) {
			const res = await app.json(method, path, body, { cookie: app.cookie });
			expect(res.status, `${method} ${path}`).toBe(403);
		}
		// A read needs no CSRF token.
		const read = await app.json("GET", `/v1/sites/${site.id}`, undefined, {
			cookie: app.cookie,
		});
		expect(read.status).toBe(200);
	});

	it("refuses the CSRF token of another session", async () => {
		const app = await signedIn();
		const other = await ownerSession(app.owners);
		const res = await app.json("POST", "/v1/sites", newSite(), {
			cookie: app.cookie,
			"x-csrf-token": other.csrf,
		});
		expect(res.status).toBe(403);
	});

	it("refuses a cookie that is not a live session", async () => {
		const owners = fakeOwnerStore();
		const app = await boot({ owners });
		const expired = await ownerSession(
			owners,
			new Date(Date.now() - 31 * 86_400_000),
		);
		for (const cookie of [
			`mm_session=${newToken()}`,
			"mm_session=short",
			expired.cookie,
			"other=1",
		]) {
			const res = await app.json("GET", "/v1/sites", undefined, { cookie });
			expect(res.status, cookie).toBe(401);
		}
	});

	it("tells the signed-in owner the email and the CSRF token, and no one else", async () => {
		const app = await signedIn();
		const res = await app.json("GET", "/v1/auth/session", undefined, {
			cookie: app.cookie,
		});
		expect(res.status).toBe(200);
		const body = JSON.parse(res.body.toString());
		expect(body.email).toBe(app.email.toLowerCase());
		expect(body.csrf_token).toBe(app.csrf);
		expect(body.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect((await app.json("GET", "/v1/auth/session")).status).toBe(401);
	});
});

describe("the sign-out", () => {
	it("deletes the session, so the cookie replayed afterwards is refused", async () => {
		const app = await signedIn();
		const out = await app.json("POST", "/v1/auth/sign-out", undefined, {
			cookie: app.cookie,
			"x-csrf-token": app.csrf,
		});
		expect(out.status).toBe(204);
		expect(setCookie(out)).toEqual([
			"mm_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
		]);
		expect(app.owners.sessions.size).toBe(0);
		const replayed = await app.json("GET", "/v1/sites", undefined, {
			cookie: app.cookie,
		});
		expect(replayed.status).toBe(401);
		const again = await app.json("POST", "/v1/auth/sign-out", undefined, {
			cookie: app.cookie,
			"x-csrf-token": app.csrf,
		});
		expect(again.status).toBe(401);
	});

	it("needs the CSRF token, and without it the session lives on", async () => {
		const app = await signedIn();
		const out = await app.json("POST", "/v1/auth/sign-out", undefined, {
			cookie: app.cookie,
		});
		expect(out.status).toBe(403);
		const still = await app.json("GET", "/v1/sites", undefined, {
			cookie: app.cookie,
		});
		expect(still.status).toBe(200);
	});

	it("takes a form with the token in a field and sends the browser to the sign-in page", async () => {
		const app = await signedIn();
		const out = await app.form(
			"/v1/auth/sign-out",
			{ csrf_token: app.csrf },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(out.status).toBe(303);
		expect(out.headers.location).toBe("/sign-in");
		const replayed = await app.json("GET", "/v1/sites", undefined, {
			cookie: app.cookie,
		});
		expect(replayed.status).toBe(401);
	});

	it("refuses a form with a wrong token in the field", async () => {
		const app = await signedIn();
		const out = await app.form(
			"/v1/auth/sign-out",
			{ csrf_token: newToken() },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(out.status).toBe(403);
		expect(app.owners.sessions.size).toBe(1);
	});
});

describe("the pin from a form (#147)", () => {
	/** A signed-in owner with one site, and that site's pinned state as the store holds it. */
	async function withSite() {
		const app = await signedIn();
		const made = await app.json(
			"POST",
			"/v1/sites",
			{
				name: "A site",
				slug: `s${randomBytes(4).toString("hex")}`,
				hostnames: [`s${randomBytes(4).toString("hex")}.example.test`],
			},
			{ cookie: app.cookie, "x-csrf-token": app.csrf },
		);
		expect(made.status, made.body.toString()).toBe(201);
		const id = JSON.parse(made.body.toString()).id as string;
		const pinned = () =>
			app.sites.sites.find((site) => site.id === id)?.pinnedAt !== null;
		return { ...app, id, pinned, path: `/v1/sites/${id}/pin` };
	}

	it("pins and unpins from a form on this origin and sends the browser back to the Sites page", async () => {
		const app = await withSite();
		const on = await app.form(
			app.path,
			{ csrf_token: app.csrf, pinned: "true" },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(on.status, on.body.toString()).toBe(303);
		expect(on.headers.location).toBe("/");
		expect(app.pinned()).toBe(true);
		// Pinning a pinned site changes nothing.
		const again = await app.form(
			app.path,
			{ csrf_token: app.csrf, pinned: "true" },
			{ "sec-fetch-site": "same-origin", cookie: app.cookie },
		);
		expect(again.status).toBe(303);
		expect(app.pinned()).toBe(true);
		const off = await app.form(
			app.path,
			{ csrf_token: app.csrf, pinned: "false" },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(off.status).toBe(303);
		expect(off.headers.location).toBe("/");
		expect(app.pinned()).toBe(false);
	});

	it("takes JSON with the CSRF header and answers the pinned state", async () => {
		const app = await withSite();
		const headers = { cookie: app.cookie, "x-csrf-token": app.csrf };
		const on = await app.json("POST", app.path, { pinned: true }, headers);
		expect(on.status, on.body.toString()).toBe(200);
		expect(JSON.parse(on.body.toString())).toEqual({
			id: app.id,
			pinned: true,
		});
		expect(app.pinned()).toBe(true);
		const off = await app.json("POST", app.path, { pinned: false }, headers);
		expect(JSON.parse(off.body.toString())).toEqual({
			id: app.id,
			pinned: false,
		});
		expect(app.pinned()).toBe(false);
	});

	it("refuses a form from another origin, even with the right CSRF token, and the pin does not change", async () => {
		const app = await withSite();
		const cases: Record<string, string>[] = [
			{ origin: "http://evil.example.test" },
			{ origin: "null" },
			{},
			{ "sec-fetch-site": "cross-site", origin: app.origin },
			{ "sec-fetch-site": "same-site" },
		];
		for (const headers of cases) {
			const res = await app.form(
				app.path,
				{ csrf_token: app.csrf, pinned: "true" },
				{ ...headers, cookie: app.cookie },
			);
			expect(res.status, JSON.stringify(headers)).toBe(403);
			expect(code(res)).toBe("forbidden");
			expect(app.pinned(), JSON.stringify(headers)).toBe(false);
		}
		// JSON that a browser marks as sent by another origin is refused too.
		const json = await app.json(
			"POST",
			app.path,
			{ pinned: true },
			{
				cookie: app.cookie,
				"x-csrf-token": app.csrf,
				"sec-fetch-site": "cross-site",
			},
		);
		expect(json.status).toBe(403);
		expect(app.pinned()).toBe(false);
	});

	it("refuses a form without the CSRF field, and the pin does not change", async () => {
		const app = await withSite();
		const res = await app.form(
			app.path,
			{ pinned: "true" },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(res.status).toBe(403);
		expect(code(res)).toBe("forbidden");
		expect(app.pinned()).toBe(false);
	});

	it("refuses a form with a wrong CSRF field, or the token of another session, and the pin does not change", async () => {
		const app = await withSite();
		const other = await ownerSession(app.owners);
		for (const token of [newToken(), other.csrf, ""]) {
			const res = await app.form(
				app.path,
				{ csrf_token: token, pinned: "true" },
				{ origin: app.origin, cookie: app.cookie },
			);
			expect(res.status).toBe(403);
			expect(code(res)).toBe("forbidden");
		}
		expect(app.pinned()).toBe(false);
	});

	it("sends a form without a session to the sign-in page and pins nothing", async () => {
		const app = await withSite();
		const res = await app.form(
			app.path,
			{ csrf_token: app.csrf, pinned: "true" },
			{ origin: app.origin },
		);
		expect(res.status).toBe(303);
		expect(res.headers.location).toBe("/sign-in");
		expect(app.pinned()).toBe(false);
	});

	it("refuses a body without a pinned value of true or false, naming the field only", async () => {
		const app = await withSite();
		for (const pinned of ["yes", "1", ""]) {
			const res = await app.form(
				app.path,
				{ csrf_token: app.csrf, pinned },
				{ origin: app.origin, cookie: app.cookie },
			);
			expect(res.status, pinned).toBe(400);
			const body = JSON.parse(res.body.toString());
			expect(body.error.code).toBe("validation_failed");
			expect(res.body.toString()).not.toContain(app.csrf);
		}
		const headers = { cookie: app.cookie, "x-csrf-token": app.csrf };
		for (const body of [{}, { pinned: "true" }, { pinned: true, extra: 1 }]) {
			const res = await app.json("POST", app.path, body, headers);
			expect(res.status, JSON.stringify(body)).toBe(400);
		}
		const text = await get(app.port, app.path, {
			method: "POST",
			headers: { ...headers, "content-type": "text/plain" },
			body: "pinned=true",
		});
		expect(text.status).toBe(400);
		expect(app.pinned()).toBe(false);
	});

	it("answers 404 for a site that does not exist", async () => {
		const app = await withSite();
		const missing = "00000000-0000-4000-8000-00000000abcd";
		const form = await app.form(
			`/v1/sites/${missing}/pin`,
			{ csrf_token: app.csrf, pinned: "true" },
			{ origin: app.origin, cookie: app.cookie },
		);
		expect(form.status).toBe(404);
		const json = await app.json(
			"POST",
			`/v1/sites/${missing}/pin`,
			{ pinned: true },
			{ cookie: app.cookie, "x-csrf-token": app.csrf },
		);
		expect(json.status).toBe(404);
	});
});
