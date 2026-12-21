// The owner helper the stack test, the browser test and the timing run share
// (#47). It claims a stack with the token the harness generated, signs in and
// gives back the cookie and the CSRF token. Tested against a loopback server
// that stands in for the API.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { claimAndSignIn, newOwner, signIn } from "./stack/owner.mjs";

const servers = [];
afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

/** A stand-in for the claim and sign-in routes. `answers` picks each status. */
async function fakeApi(answers = {}) {
	const seen = [];
	const cookie = `mm_session=${randomBytes(32).toString("base64url")}`;
	const csrf = randomBytes(32).toString("base64url");
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (part) => {
			body += part;
		});
		req.on("end", () => {
			seen.push({
				method: req.method,
				url: req.url,
				type: req.headers["content-type"],
				body: JSON.parse(body || "{}"),
			});
			const status = answers[req.url] ?? (req.url === "/v1/claim" ? 204 : 200);
			if (req.url === "/v1/auth/sign-in" && status === 200) {
				res.writeHead(200, {
					"content-type": "application/json",
					"set-cookie": `${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax`,
				});
				res.end(JSON.stringify({ csrf_token: csrf, expires_at: "x" }));
				return;
			}
			res.writeHead(status).end();
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	return {
		origin: `http://127.0.0.1:${server.address().port}`,
		seen,
		cookie,
		csrf,
	};
}

describe("the owner of a stack", () => {
	it("is a new email and password each time, made at run time", () => {
		const a = newOwner();
		const b = newOwner();
		expect(a.email).toMatch(/^owner-[0-9a-f]+@example\.test$/);
		expect(a.password.length).toBeGreaterThanOrEqual(20);
		expect(a.email).not.toBe(b.email);
		expect(a.password).not.toBe(b.password);
	});

	it("claims with the token, signs in, and gives back the cookie and the CSRF token", async () => {
		const api = await fakeApi();
		const token = randomBytes(24).toString("base64url");
		const result = await claimAndSignIn(api.origin, token);
		expect(api.seen.map((r) => `${r.method} ${r.url} ${r.type}`)).toEqual([
			"POST /v1/claim application/json",
			"POST /v1/auth/sign-in application/json",
		]);
		expect(api.seen[0].body).toEqual({
			token,
			email: result.owner.email,
			password: result.owner.password,
		});
		expect(api.seen[1].body).toEqual(result.owner);
		expect(result.headers).toEqual({
			cookie: api.cookie,
			"x-csrf-token": api.csrf,
		});
		expect(result.cookieValue).toBe(api.cookie.slice("mm_session=".length));
	});

	it("fails with the status and nothing it sent when the claim or the sign-in is refused", async () => {
		const token = randomBytes(24).toString("base64url");
		const refused = await fakeApi({ "/v1/claim": 401 });
		const claimError = await claimAndSignIn(refused.origin, token).catch(
			(error) => error,
		);
		expect(claimError.message).toBe("The claim answered 401.");
		const owner = newOwner();
		const wrong = await fakeApi({ "/v1/auth/sign-in": 401 });
		const signInError = await signIn(wrong.origin, owner).catch((e) => e);
		expect(signInError.message).toBe("The sign-in answered 401.");
		for (const error of [claimError, signInError]) {
			expect(error.message).not.toContain(token);
			expect(error.message).not.toContain(owner.password);
		}
	});
});
