import { BlockList } from "node:net";
import {
	ipv6Words,
	normalizeAddress,
	parseProxyEntry,
	parseTranslationPrefix,
} from "@folkstats/core";

/**
 * The client address (#37). This is the one place a request's address is
 * read. See "The client address" in docs/architecture.md.
 *
 * - The address is the socket's peer.
 * - Only when that peer is on the trusted-proxy list is `X-Forwarded-For`
 *   read, and then the address is the right-most entry that is not itself on
 *   the list. A proxy appends the address it saw to the right, so what is left
 *   of a trusted proxy's own entry can be forged by the visitor and is never
 *   chosen.
 * - If every entry is trusted, or the header is missing, empty or has an
 *   entry that is not an address, the socket's address is used.
 * - No other header is read for the address. `Forwarded`, `X-Real-IP` and the
 *   like are ignored.
 *
 * The result is a local value of the caller. It is never stored or logged.
 */

export interface TrustedProxies {
	/** True when the address, in normalised form, is on the list. */
	has(address: string): boolean;
	readonly size: number;
	/** Apply only after the client has been selected. This never grants trust. */
	translate(address: string): string;
}

/**
 * Keep proxy trust and the optional /96 mapping in the same request policy.
 * Only proxy entries contribute to size and has(). Fail at boot without
 * printing an invalid setting.
 */
export function createTrustedProxies(
	entries: readonly string[],
	translationPrefixes: readonly string[] = [],
): TrustedProxies {
	const translations = new Set<string>();
	for (const text of translationPrefixes) {
		const prefix = parseTranslationPrefix(text);
		if (prefix === null)
			throw new Error(
				"METRICS_TRANSLATION_PREFIXES holds an invalid /96 network.",
			);
		translations.add(ipv6Words(prefix.slice(0, -3)).slice(0, 6).join(":"));
	}
	const list = new BlockList();
	for (const text of entries) {
		const entry = parseProxyEntry(text);
		if (entry === null) {
			throw new Error(
				"METRICS_TRUSTED_PROXIES holds an entry that is not an address or a range.",
			);
		}
		const family = entry.family === 4 ? "ipv4" : "ipv6";
		if (entry.prefix === null) list.addAddress(entry.address, family);
		else list.addSubnet(entry.address, entry.prefix, family);
	}
	return {
		size: entries.length,
		translate(address) {
			if (translations.size === 0 || !address.includes(":")) return address;
			const words = ipv6Words(address);
			if (!translations.has(words.slice(0, 6).join(":"))) return address;
			const high = words[6] as number;
			const low = words[7] as number;
			return [high >> 8, high & 255, low >> 8, low & 255].join(".");
		},
		has(address) {
			const normal = normalizeAddress(address);
			if (normal === null) return false;
			return list.check(normal, normal.includes(":") ? "ipv6" : "ipv4");
		},
	};
}

/** One entry of the header as an address. A port and brackets are dropped. */
function entryAddress(entry: string): string | null {
	const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(entry);
	if (bracketed !== null) return normalizeAddress(bracketed[1] as string);
	const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(entry);
	return normalizeAddress(withPort === null ? entry : (withPort[1] as string));
}

/**
 * The address of the client, or the empty string when the socket has none.
 * `forwardedFor` is the value of `X-Forwarded-For` and nothing else.
 */
export function clientAddress(
	socketAddress: string | undefined,
	forwardedFor: string | null | undefined,
	trusted: TrustedProxies,
): string {
	// Do not match an embedded IPv4 address against trusted proxies. Only the
	// actual IPv6 peer/hop may authorize choosing an earlier header entry.
	return trusted.translate(selectClient(socketAddress, forwardedFor, trusted));
}

/** The site backend sends the browser's address directly, without a proxy chain. */
export function reportedAddress(
	text: string,
	trusted?: TrustedProxies,
): string | null {
	const normal = normalizeAddress(text);
	return normal !== null && trusted ? trusted.translate(normal) : normal;
}

function selectClient(
	socketAddress: string | undefined,
	forwardedFor: string | null | undefined,
	trusted: TrustedProxies,
): string {
	const peer =
		socketAddress === undefined ? null : normalizeAddress(socketAddress);
	if (peer === null) return "";
	if (trusted.size === 0 || !trusted.has(peer)) return peer;
	if (forwardedFor === null || forwardedFor === undefined) return peer;
	const entries = forwardedFor.split(",");
	for (let i = entries.length - 1; i >= 0; i--) {
		const address = entryAddress((entries[i] as string).trim());
		// An entry that is not an address: nothing left of it can be believed.
		if (address === null) return peer;
		if (!trusted.has(address)) return address;
	}
	return peer;
}
