import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { isStorableText, MAX_USER_ID } from "./check.js";

/**
 * Proven identify in the SDK (#83). A copy of the proof in `packages/core`
 * (`identify.ts`), because the SDK has no runtime dependency, and
 * `identify.test.ts` holds the copy against it. Read "`identify` has to be
 * proven" in docs/architecture.md for what the proof is and what it is not.
 *
 * Nothing here throws, prints or logs, and the secret is never kept.
 */

const CONTEXT = "molted-metrics identify proof v1";
const CONTROL = /\p{Cc}/u;

/** True for a user id the server takes: 1 to 256 characters with no control character. */
export function isUserId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length >= 1 &&
		value.length <= MAX_USER_ID &&
		!CONTROL.test(value) &&
		isStorableText(value)
	);
}

export interface ProofOptions {
	/** The site's identify secret, `mmis_...`. Read it from the environment. */
	secret: string;
	/** The site's public key, the one the tracker script uses. */
	siteKey: string;
	/** When the proof is made. Default now. */
	now?: Date;
}

/**
 * The proof for one signed-in user, to put in the page your backend renders
 * for them and pass to the tracker's `identify(userId, proof)`. Valid for 10
 * minutes. Null when the user id would be refused or the options are not
 * usable. Never throws.
 */
export function identifyProof(
	userId: string,
	options: ProofOptions,
): string | null {
	try {
		const { secret, siteKey } = options;
		const now = options.now ?? new Date();
		if (!isUserId(userId)) return null;
		if (typeof secret !== "string" || secret === "") return null;
		if (typeof siteKey !== "string" || siteKey === "") return null;
		const ms = now instanceof Date ? now.getTime() : Number.NaN;
		if (!Number.isFinite(ms)) return null;
		const seconds = Math.floor(ms / 1000);
		const hmac = createHmac("sha256", Buffer.from(secret, "utf8"));
		for (const part of [CONTEXT, siteKey, userId, String(seconds)]) {
			const bytes = Buffer.from(part, "utf8");
			const length = Buffer.alloc(4);
			length.writeUInt32BE(bytes.length);
			hmac.update(length);
			hmac.update(bytes);
		}
		return `v1.${seconds}.${hmac.digest().toString("base64url")}`;
	} catch {
		return null;
	}
}

/** An incoming request: Node's own, or a Fetch `Request`. */
export type IncomingRequest = IncomingMessage | Request;

export interface IdentifyOptions {
	/** Mark only the session linked to this account as an agent. Never copy from a request. */
	kind?: "agent";
	/**
	 * A header your own proxies set to the browser's address, such as
	 * `x-forwarded-for`. Name it only when proxies you run set it, because a
	 * browser can send any header. Without it the socket's address is read,
	 * and a Fetch `Request`, which has no socket, gives `no_address`.
	 */
	addressHeader?: string;
	/**
	 * How many proxies you run in front of this backend, each of which adds
	 * an entry to `addressHeader`. The entry this many from the right is read,
	 * the one your outermost proxy added. 1 unless given. A count that is not
	 * a whole number of at least 1, or more entries than the header holds,
	 * gives `no_address`.
	 */
	proxies?: number;
	/**
	 * Facts about the account, such as its plan, as a plain flat object of
	 * strings, numbers and booleans (#178). At most 20, keys up to 64 characters and
	 * strings up to 200. The server keeps only the keys named in the site's
	 * `trait_keys`, drops a value that holds an email address unless the
	 * site's `traits_allow_email` is true, and stores the rest as text, the
	 * latest value for the user. Traits the server would refuse are left out
	 * and the identify is sent without them, with `traitsLeftOut` in the
	 * result.
	 */
	traits?: Record<string, string | number | boolean>;
}

/** One header of either kind of request, or undefined. */
function header(request: IncomingRequest, name: string): string | undefined {
	const headers = (request as { headers?: unknown }).headers;
	if (headers === null || typeof headers !== "object") return undefined;
	if (typeof (headers as Headers).get === "function") {
		return (headers as Headers).get(name) ?? undefined;
	}
	const value = (headers as Record<string, unknown>)[name.toLowerCase()];
	if (Array.isArray(value)) return value.join(", ");
	return typeof value === "string" ? value : undefined;
}

/** One address with no port and no brackets, or null. */
function addressOf(text: string): string | null {
	let value = text.trim();
	const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
	if (bracketed !== null) value = bracketed[1] as string;
	const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
	if (withPort !== null) value = withPort[1] as string;
	return isIP(value) === 0 ? null : value;
}

/**
 * The browser's address and user agent as the request holds them, or null
 * when there is no address. Never throws.
 */
export function clientOf(
	request: IncomingRequest,
	options: IdentifyOptions | undefined,
): { address: string; userAgent: string } | null {
	try {
		if (request === null || typeof request !== "object") return null;
		let address: string | null = null;
		const name = options?.addressHeader;
		if (typeof name === "string" && name !== "") {
			const proxies = options?.proxies ?? 1;
			if (!Number.isInteger(proxies) || proxies < 1) return null;
			const entries = (header(request, name) ?? "").split(",");
			address = addressOf(entries[entries.length - proxies] ?? "");
		} else {
			const socket = (request as { socket?: { remoteAddress?: unknown } })
				.socket;
			const remote = socket?.remoteAddress;
			address = typeof remote === "string" ? addressOf(remote) : null;
		}
		if (address === null) return null;
		return { address, userAgent: header(request, "user-agent") ?? "" };
	} catch {
		return null;
	}
}
