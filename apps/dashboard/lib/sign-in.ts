import { serverApi } from "@/lib/api/owner";

/**
 * The words the server puts after `/sign-in?error=` when it sends a form back
 * (#47), and the sentence the page shows for each. The value in the address
 * is only ever a key of this list. Anything else shows nothing, so a link
 * someone made cannot put text on the page.
 */
export const SIGN_IN_ERRORS: Record<string, string> = {
	claim: "The bootstrap token was not accepted.",
	"sign-in": "The email or the password was not accepted.",
	invalid:
		"Check the email, and that the password has at least 12 characters that are not spaces.",
	busy: "Too many attempts. Try again later. The person who runs the server can clear this with a restart.",
};

export function signInError(params: URLSearchParams): string | null {
	const word = params.get("error");
	if (word === null || !Object.hasOwn(SIGN_IN_ERRORS, word)) return null;
	return SIGN_IN_ERRORS[word] ?? null;
}

/**
 * Whether the install can still be claimed, from `GET /v1/claim`. True for a
 * 204, false for a 404, and null when the answer cannot be read, so the page
 * can say the server did not answer.
 */
export async function loadClaimOpen(): Promise<boolean | null> {
	try {
		const api = await serverApi();
		if (api === null) return null;
		const { response } = await api.GET("/v1/claim");
		if (response.status === 204) return true;
		if (response.status === 404) return false;
		return null;
	} catch {
		return null;
	}
}
