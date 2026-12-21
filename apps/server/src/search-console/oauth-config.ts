import type { Env } from "@folkstats/core";
import type { GoogleOAuthClient } from "./oauth-client.js";

export const SEARCH_OAUTH_CALLBACK = "/v1/search-console/oauth/callback";

/** Only this installation adapter knows how the operator supplies the client. */
export function googleClient(
	env: Pick<
		Env,
		| "METRICS_PUBLIC_URL"
		| "METRICS_GOOGLE_CLIENT_ID"
		| "METRICS_GOOGLE_CLIENT_SECRET"
	>,
): GoogleOAuthClient | undefined {
	const {
		METRICS_GOOGLE_CLIENT_ID: clientId,
		METRICS_GOOGLE_CLIENT_SECRET: clientSecret,
	} = env;
	if (!clientId || !clientSecret) return undefined;
	return {
		clientId,
		clientSecret,
		redirectUri: env.METRICS_PUBLIC_URL + SEARCH_OAUTH_CALLBACK,
	};
}
