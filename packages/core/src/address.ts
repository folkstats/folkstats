import { BlockList, isIP } from "node:net";

/**
 * Reading network addresses. Used for the trusted-proxy setting and, on the
 * server, for the client address. Only `node:net` is used for parsing. An
 * address that cannot be read is null and never throws.
 */

const MAPPED_DOTTED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/;
const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;

/**
 * The address in one spelling, or null when the text is not an address. An
 * IPv6 address is lower case and compressed. An IPv4-mapped IPv6 address
 * (`::ffff:203.0.113.7`) becomes its IPv4 form, so the same host never has
 * two spellings. A bracket pair and an IPv6 zone are dropped. A port is not
 * accepted here.
 */
export function normalizeAddress(text: string): string | null {
	let value = text.trim();
	if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
	const zone = value.indexOf("%");
	if (zone !== -1) value = value.slice(0, zone);
	const family = isIP(value);
	if (family === 4) return value;
	if (family !== 6) return null;
	let canonical: string;
	try {
		canonical = new URL(`http://[${value}]`).hostname.slice(1, -1);
	} catch {
		return null;
	}
	const dotted = MAPPED_DOTTED.exec(canonical);
	if (dotted !== null) return dotted[1] as string;
	const hex = MAPPED_HEX.exec(canonical);
	if (hex !== null) {
		const high = Number.parseInt(hex[1] as string, 16);
		const low = Number.parseInt(hex[2] as string, 16);
		return [high >> 8, high & 255, low >> 8, low & 255].join(".");
	}
	return canonical;
}

/** Expand an IPv6 address already canonicalized by normalizeAddress. */
export function ipv6Words(address: string): number[] {
	const [head = "", tail] = address.split("::");
	const front = head === "" ? [] : head.split(":");
	const back = tail === undefined || tail === "" ? [] : tail.split(":");
	const zeros = Array.from(
		{ length: 8 - front.length - back.length },
		() => "0",
	);
	return [...front, ...zeros, ...back].map((group) =>
		Number.parseInt(group, 16),
	);
}

/**
 * The /96 layout of RFC 6052 §2.2. The reserved octet at bits 64–71
 * must be zero. Refuse host bits, zones and the native ::/96 range
 * (including loopback). Mapped IPv4 already normalizes to family 4.
 */
export function parseTranslationPrefix(text: string): string | null {
	const raw = text.trim();
	if (!/^[a-fA-F0-9:.]+\/96$/.test(raw)) return null;
	const prefix = normalizeAddress(raw.slice(0, -3));
	if (!prefix?.includes(":") || prefix === "::") return null;
	const words = ipv6Words(prefix);
	if ((words[4] as number) > 255 || words[6] !== 0 || words[7] !== 0)
		return null;
	return `${prefix}/96`;
}

/** One entry of the trusted-proxy list, a single address or a range. */
export interface ProxyEntry {
	/** The normalised text, with `/prefix` for a range. */
	text: string;
	address: string;
	family: 4 | 6;
	/** Null for a single address. */
	prefix: number | null;
}

/**
 * A single address or an address with a prefix length, or null. A range that
 * covers every address (prefix 0) is refused, because it would make every
 * peer a trusted proxy and defeat the setting.
 */
export function parseProxyEntry(text: string): ProxyEntry | null {
	const parts = text.trim().split("/");
	if (parts.length > 2) return null;
	const address = normalizeAddress(parts[0] as string);
	if (address === null) return null;
	const family = isIP(address) === 4 ? 4 : 6;
	if (parts.length === 1) {
		return { text: address, address, family, prefix: null };
	}
	const prefixText = parts[1] as string;
	if (!/^\d{1,3}$/.test(prefixText)) return null;
	const prefix = Number(prefixText);
	if (prefix < 1 || prefix > (family === 4 ? 32 : 128)) return null;
	return { text: `${address}/${prefix}`, address, family, prefix };
}

/**
 * Addresses that are a hop or a network many people share, not one visitor:
 * this network and the unspecified address, private networks, carrier NAT,
 * loopback, link-local and unique-local. The ingest limits of #66 give such
 * an address no bucket of its own, and the `traffic_rules` check of `doctor`
 * (#273) warns about an address rule on one while the server trusts no proxy,
 * because without `METRICS_TRUSTED_PROXIES` every request of an install behind
 * a proxy or Docker's published port comes from such an address. One list, so
 * the two never disagree.
 */
export const SHARED_ADDRESS_RANGES: readonly ProxyEntry[] = [
	"0.0.0.0/8", // this network, and unspecified
	"10.0.0.0/8", // private
	"100.64.0.0/10", // shared, carrier NAT
	"127.0.0.0/8", // loopback
	"169.254.0.0/16", // link-local
	"172.16.0.0/12", // private, Docker's bridges
	"192.168.0.0/16", // private
	"::", // unspecified
	"::1", // loopback
	"fe80::/10", // link-local
	"fc00::/7", // unique-local
].map((text) => parseProxyEntry(text) as ProxyEntry);

const familyName = (family: 4 | 6) => (family === 4 ? "ipv4" : "ipv6");

/** A list of the entries given, for `BlockList.check`. */
export function blockListOf(entries: readonly ProxyEntry[]): BlockList {
	const list = new BlockList();
	for (const entry of entries) {
		if (entry.prefix === null) {
			list.addAddress(entry.address, familyName(entry.family));
		} else {
			list.addSubnet(entry.address, entry.prefix, familyName(entry.family));
		}
	}
	return list;
}

const SHARED = blockListOf(SHARED_ADDRESS_RANGES);

/**
 * True when an address or range shares an address with one of the shared
 * ranges above, so `172.18.0.1`, `10.20.0.0/16` and `172.0.0.0/8`, which holds
 * Docker's bridges, all do. Two ranges share an address only when one holds
 * the other, so each side's first address is checked against the other side.
 * False for text that is not an address or a range.
 */
export function overlapsSharedRange(text: string): boolean {
	const entry = parseProxyEntry(text);
	if (entry === null) return false;
	const family = familyName(entry.family);
	if (SHARED.check(entry.address, family)) return true;
	if (entry.prefix === null) return false;
	const own = blockListOf([entry]);
	return SHARED_ADDRESS_RANGES.some(
		(range) =>
			range.family === entry.family && own.check(range.address, family),
	);
}
