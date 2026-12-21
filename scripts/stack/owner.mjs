// The owner of a stack a harness starts (#47). Since the claim and the
// sign-in, every /v1 route needs the owner's session, so the stack test, the
// browser test and the timing run claim their stack with the bootstrap token
// the harness generated for it, sign in as a person does, and send the
// session's cookie and CSRF token with every request. Nothing here turns a
// check off.
//
// The token, the email and the password are made at run time and are never
// printed. An error names the step and the status only.
import { randomBytes } from "node:crypto";

/** A new owner for one run. */
export function newOwner() {
	return {
		email: `owner-${randomBytes(4).toString("hex")}@example.test`,
		password: randomBytes(24).toString("base64url"),
	};
}

const post = (origin, path, body) =>
	fetch(`${origin}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

/** Makes the owner with the token. Throws when the claim does not answer 204. */
export async function claim(origin, token, owner) {
	const res = await post(origin, "/v1/claim", { token, ...owner });
	await res.arrayBuffer();
	if (res.status !== 204) {
		throw new Error(`The claim answered ${res.status}.`);
	}
}

/**
 * Signs in and returns the headers a signed-in request carries, and the
 * cookie's value for a browser context.
 */
export async function signIn(origin, owner) {
	const res = await post(origin, "/v1/auth/sign-in", owner);
	if (res.status !== 200) {
		await res.arrayBuffer();
		throw new Error(`The sign-in answered ${res.status}.`);
	}
	const body = await res.json();
	const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
	const cookieValue = cookie.startsWith("mm_session=")
		? cookie.slice("mm_session=".length)
		: "";
	if (cookieValue === "" || typeof body.csrf_token !== "string") {
		throw new Error("The sign-in answered without a session.");
	}
	return {
		cookieValue,
		headers: { cookie, "x-csrf-token": body.csrf_token },
	};
}

/** Claims the stack with a new owner and signs in. */
export async function claimAndSignIn(origin, token) {
	const owner = newOwner();
	await claim(origin, token, owner);
	return { owner, ...(await signIn(origin, owner)) };
}

/** The cookie as a browser context takes it, for `context.addCookies`. */
export function browserCookie(origin, cookieValue) {
	return {
		name: "mm_session",
		value: cookieValue,
		domain: new URL(origin).hostname,
		path: "/",
		httpOnly: true,
		secure: true,
		sameSite: "Lax",
	};
}
