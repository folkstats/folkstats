import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { authUrl, exchange } from "./oauth-client.js";
import { credentialSchema, inspect } from "./provider.js";

const client = {
	clientId: "fake.apps.googleusercontent.com",
	clientSecret: randomUUID(),
	redirectUri: "https://admin.test/callback",
};
const scope = "https://www.googleapis.com/auth/webmasters.readonly";
const code = randomUUID(),
	verifier = randomUUID(),
	state = randomUUID();
const token = {
	access_token: randomUUID(),
	refresh_token: randomUUID(),
	token_type: "Bearer",
	expires_in: 3600,
	scope,
};
const property = "https://site.test/docs/";
const grant = {
	type: "oauth" as const,
	client_id: client.clientId,
	refresh_token: token.refresh_token,
};
const endpoint = "https://oauth2.googleapis.com/token";
const sites = "https://www.googleapis.com/webmasters/v3/sites";
const entry = { siteUrl: property, permissionLevel: "siteRestrictedUser" };

it("asks only for offline read access with the configured redirect and S256 challenge", () => {
	const challenge = randomUUID();
	const url = new URL(authUrl(client, state, challenge));
	expect(url.origin + url.pathname).toBe(
		"https://accounts.google.com/o/oauth2/v2/auth",
	);
	expect(Object.fromEntries(url.searchParams)).toEqual({
		client_id: client.clientId,
		redirect_uri: client.redirectUri,
		response_type: "code",
		access_type: "offline",
		scope,
		prompt: "consent",
		code_challenge_method: "S256",
		code_challenge: challenge,
		state,
	});
});
it("exchanges once through fixed endpoints and discards access tokens and unverified entries", async () => {
	const requests: Request[] = [];
	const result = await exchange(client, code, verifier, async (r) => {
		requests.push(r);
		return r.url === endpoint
			? Response.json(token)
			: Response.json({
					siteEntry: [
						entry,
						entry,
						{
							siteUrl: "https://other.test/",
							permissionLevel: "siteUnverifiedUser",
						},
					],
				});
	});
	expect(result).toEqual({ credential: grant, properties: [property] });
	expect(credentialSchema.safeParse(result.credential).success).toBe(false);
	expect(requests.map((r) => [r.url, r.method, r.redirect])).toEqual([
		[endpoint, "POST", "error"],
		[sites, "GET", "error"],
	]);
	const body = new URLSearchParams(await requests[0]?.text());
	expect(Object.fromEntries(body)).toEqual({
		grant_type: "authorization_code",
		code,
		client_id: client.clientId,
		client_secret: client.clientSecret,
		redirect_uri: client.redirectUri,
		code_verifier: verifier,
	});
	expect(requests[1]?.headers.get("authorization")).toBe(
		`Bearer ${token.access_token}`,
	);
});
it("never lists with a missing refresh token, extra scope, ambiguous scope or expired token", async () => {
	for (const patch of [
		{ refresh_token: undefined },
		{ refresh_token: "" },
		{ scope: `${scope} extra` },
		{ scope: undefined },
		{ expires_in: 0 },
	]) {
		let calls = 0;
		await expect(
			exchange(client, code, verifier, async () => {
				calls++;
				return Response.json({ ...token, ...patch });
			}),
		).rejects.toThrow("Search Console unavailable");
		expect(calls).toBe(1);
	}
});
it("discards provider errors and bounds the property list", async () => {
	for (const fail of [
		() => {
			throw Error(code);
		},
		() => Response.json({ error: code }, { status: 403 }),
		() => Response.json({ siteEntry: [], extra: "x".repeat(1024 * 1024) }),
	]) {
		await expect(
			exchange(client, code, verifier, async (r) =>
				r.url === endpoint ? Response.json(token) : fail(),
			),
		).rejects.toThrow(/^Search Console unavailable$/);
	}
});
it("won't refresh with a missing or different client, and rechecks scope, exact property and permission", async () => {
	let calls = 0;
	const refused = async () => {
		calls++;
		return Response.json({ error: "invalid_grant" }, { status: 400 });
	};
	for (const changed of [undefined, { ...client, clientId: "other" }]) {
		expect(
			(await inspect(grant, property, refused, new Date(), changed)).state,
		).not.toBe("connected");
	}
	expect(calls).toBe(0);
	expect(
		(await inspect(grant, property, refused, new Date(), client)).state,
	).toBe("expired_or_revoked");
	for (const [reply, expected] of [
		[{ ...entry, siteUrl: `${property}other/` }, "mismatch"],
		[{ ...entry, permissionLevel: "siteUnverifiedUser" }, "denied"],
		[entry, "connected"],
	] as const) {
		const requests: Request[] = [];
		const check = await inspect(
			grant,
			property,
			async (r) => {
				requests.push(r);
				return Response.json(
					r.url === endpoint
						? { ...token, scope: undefined, refresh_token: undefined }
						: reply,
				);
			},
			new Date(),
			client,
		);
		expect(check.state).toBe(expected);
		expect(
			Object.fromEntries(new URLSearchParams(await requests[0]?.text())),
		).toEqual({
			grant_type: "refresh_token",
			client_id: client.clientId,
			client_secret: client.clientSecret,
			refresh_token: token.refresh_token,
		});
		expect(requests[1]?.url).toBe(`${sites}/${encodeURIComponent(property)}`);
	}
	expect(
		(
			await inspect(
				grant,
				property,
				async (r) =>
					Response.json(
						r.url === endpoint ? { ...token, scope: "extra" } : entry,
					),
				new Date(),
				client,
			)
		).state,
	).not.toBe("connected");
});
