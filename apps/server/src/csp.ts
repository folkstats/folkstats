import { randomBytes } from "node:crypto";

/**
 * The content security policy of every dashboard response (#44). The server
 * makes it, and the dashboard does not. The forwarder gives the policy to the
 * dashboard on the request, and Next.js reads the nonce from it and stamps it
 * on its own inline scripts. The same policy goes on the answer.
 *
 * Scripts run from this origin or by the nonce of the request. There is no
 * `unsafe-inline` and no `unsafe-eval` for scripts, and no other host in any
 * directive. There is no `upgrade-insecure-requests`, because the dashboard
 * is served over plain http on a local install. Styles come from this origin
 * only, with no nonce, no `unsafe-inline` for elements and none for attributes,
 * because the dashboard writes no inline style into its HTML. See "The content
 * security policy of the dashboard" in docs/architecture.md.
 */

/** 18 random bytes are 144 bits, and 24 base64 characters with no padding. */
const NONCE_BYTES = 18;
const NONCE = /^[A-Za-z0-9+/]{24}$/;

/** A new nonce from the system's random source. One per request, never reused. */
export function makeNonce(): string {
	return randomBytes(NONCE_BYTES).toString("base64");
}

/**
 * The policy for a nonce. A nonce that is not the shape `makeNonce` makes is
 * refused, so no other text can reach a header through it.
 */
export function dashboardPolicy(nonce: string): string {
	if (!NONCE.test(nonce)) throw new Error("The nonce has the wrong shape.");
	return [
		"default-src 'self'",
		`script-src 'self' 'nonce-${nonce}'`,
		"style-src 'self'",
		"img-src 'self'",
		"font-src 'self'",
		"connect-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
	].join("; ");
}
