import { z } from "@hono/zod-openapi";
import {
	read,
	readable,
	requestToken,
	type Sender,
	scope,
	siteEntry,
	sitesUrl,
	tokenSchema,
} from "./provider.js";

export type GoogleOAuthClient = {
	clientId: string;
	clientSecret: string;
	redirectUri: string;
};
// Only this shape goes in the sealed grant. Keep client secrets on the server
// and discard the short-lived access token at the end of each operation.
export const oauthCredentialSchema = z
	.object({
		type: z.literal("oauth"),
		client_id: z.string().min(1).max(512),
		refresh_token: z.string().min(1).max(4096),
	})
	.strict();
export type OAuthCredential = z.infer<typeof oauthCredentialSchema>;

export function authUrl(
	client: GoogleOAuthClient,
	state: string,
	challenge: string,
) {
	const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
	url.search = new URLSearchParams({
		client_id: client.clientId,
		redirect_uri: client.redirectUri,
		response_type: "code",
		access_type: "offline",
		scope,
		prompt: "consent",
		code_challenge_method: "S256",
		code_challenge: challenge,
		state,
	}).toString();
	return url.href;
}

const offline = tokenSchema.extend({
	scope: z.literal(scope),
	refresh_token: oauthCredentialSchema.shape.refresh_token,
});
const list = z.object({ siteEntry: z.array(siteEntry).optional() });
export async function exchange(
	client: GoogleOAuthClient,
	code: string,
	verifier: string,
	send: Sender = fetch,
): Promise<{ credential: OAuthCredential; properties: string[] }> {
	try {
		const signal = AbortSignal.timeout(10000);
		const { data, failure } = await requestToken(send, signal, {
			grant_type: "authorization_code",
			code,
			client_id: client.clientId,
			client_secret: client.clientSecret,
			redirect_uri: client.redirectUri,
			code_verifier: verifier,
		});
		if (failure) throw Error();
		const token = offline.parse(data);
		const result = await send(
			new Request(sitesUrl, {
				redirect: "error",
				signal,
				headers: { authorization: `Bearer ${token.access_token}` },
			}),
		);
		const answer = await read(result, 512 * 1024);
		if (!result.ok) throw Error();
		const entries = list.parse(answer).siteEntry ?? [];
		return {
			credential: {
				type: "oauth",
				client_id: client.clientId,
				refresh_token: token.refresh_token,
			},
			properties: [
				...new Set(
					entries
						.filter((e) => readable(e.permissionLevel))
						.map((e) => e.siteUrl),
				),
			],
		};
	} catch {
		// No upstream detail (including transport errors) can cross the route.
		throw new Error("Search Console unavailable");
	}
}
