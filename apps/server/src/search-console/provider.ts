import { createPrivateKey, sign } from "node:crypto";
import { z } from "@hono/zod-openapi";
import type { GoogleOAuthClient, OAuthCredential } from "./oauth-client.js";

// The Google JSON file has other fields, including URLs. Never trust
// destinations from a downloaded key. Only these two values are sealed.
export const credentialSchema = z
	.object({
		type: z.literal("service_account"),
		client_email: z
			.string()
			.max(254)
			.regex(/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/),
		private_key: z.string().max(6000).startsWith("-----BEGIN PRIVATE KEY-----"),
	})
	.strict();
export type Credential = z.infer<typeof credentialSchema>;
export type Sender = (request: Request) => Promise<Response>;
export type FailureState =
	| "denied"
	| "expired_or_revoked"
	| "unreachable"
	| "mismatch"
	| "quota";
const audience = "https://oauth2.googleapis.com/token";
export const scope = "https://www.googleapis.com/auth/webmasters.readonly";
const encode = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
function assertion(credential: Credential, now: Date) {
	const key = createPrivateKey(credential.private_key);
	if (
		key.asymmetricKeyType !== "rsa" ||
		(key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
	)
		throw Error();
	const iat = Math.floor(now.getTime() / 1000);
	const parts = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iss: credential.client_email, scope, aud: audience, iat, exp: iat + 300 })}`;
	return `${parts}.${sign("RSA-SHA256", Buffer.from(parts), key).toString("base64url")}`;
}
export function providerFailure(code: number, data: unknown): FailureState {
	const error = z
		.object({
			error: z.union([
				z.string(),
				z.object({
					errors: z.array(z.object({ reason: z.string() })).optional(),
				}),
			]),
		})
		.safeParse(data).data?.error;
	if (
		code === 429 ||
		(typeof error === "object" &&
			error.errors?.some((row) =>
				[
					"rateLimitExceeded",
					"userRateLimitExceeded",
					"quotaExceeded",
					"dailyLimitExceeded",
				].includes(row.reason),
			))
	)
		return "quota";
	if (
		code === 401 ||
		error === "invalid_grant" ||
		error === "invalid_client" ||
		error === "disabled_client"
	)
		return "expired_or_revoked";
	if (
		code === 403 ||
		code === 404 ||
		error === "access_denied" ||
		error === "unauthorized_client"
	)
		return "denied";
	return "unreachable";
}
// Bound both responses, including an unexpected error page.
export async function read(response: Response, max = 16384) {
	let size = 0;
	const parts = [];
	if (!response.body) return null;
	for await (const part of response.body) {
		size += part.byteLength;
		if (size > max) throw Error();
		parts.push(part);
	}
	try {
		return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
	} catch {
		return null;
	}
}
export const sitesUrl = "https://www.googleapis.com/webmasters/v3/sites";
export const siteEntry = z.object({
	siteUrl: z.string(),
	permissionLevel: z.string(),
});
export function readable(permission: string) {
	return ["siteRestrictedUser", "siteFullUser", "siteOwner"].includes(
		permission,
	);
}
export const tokenSchema = z.object({
	access_token: z.string().min(1),
	token_type: z.literal("Bearer"),
	expires_in: z.number().positive(),
	scope: z.literal(scope).optional(),
});
export async function requestToken(
	send: Sender,
	signal: AbortSignal,
	fields: Record<string, string>,
) {
	const response = await send(
		new Request(audience, {
			method: "POST",
			body: new URLSearchParams(fields),
			redirect: "error",
			signal,
		}),
	);
	const data = await read(response);
	return {
		data,
		failure: response.ok ? undefined : providerFailure(response.status, data),
	};
}

// Each probe, import and confirmation obtains a fresh token and verifies
// permission on the one selected property. Only the interactive exchange lists.
export async function inspect(
	credential: Credential | OAuthCredential,
	property: string,
	send: Sender,
	now: Date,
	client?: GoogleOAuthClient,
): Promise<{ state: "connected"; token: string } | { state: FailureState }> {
	let fields: Record<string, string>;
	if (credential.type === "oauth") {
		if (!client || credential.client_id !== client.clientId)
			return { state: "expired_or_revoked" };
		fields = {
			grant_type: "refresh_token",
			client_id: client.clientId,
			client_secret: client.clientSecret,
			refresh_token: credential.refresh_token,
		};
	} else {
		try {
			fields = {
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion: assertion(credential, now),
			};
		} catch {
			return { state: "expired_or_revoked" };
		}
	}
	try {
		const signal = AbortSignal.timeout(10000);
		const { data, failure } = await requestToken(send, signal, fields);
		if (failure) return { state: failure };
		const token = tokenSchema.safeParse(data);
		if (!token.success) return { state: "unreachable" };
		const result = await send(
			new Request(`${sitesUrl}/${encodeURIComponent(property)}`, {
				redirect: "error",
				headers: { authorization: `Bearer ${token.data.access_token}` },
				signal,
			}),
		);
		const answer = await read(result);
		if (!result.ok) return { state: providerFailure(result.status, answer) };
		const grant = siteEntry.safeParse(answer);
		if (!grant.success) return { state: "unreachable" };
		if (grant.data.siteUrl !== property) return { state: "mismatch" };
		if (!readable(grant.data.permissionLevel)) return { state: "denied" };
		return { state: "connected", token: token.data.access_token };
	} catch {
		return { state: "unreachable" };
	}
}
