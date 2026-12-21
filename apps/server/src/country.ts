import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { basename } from "node:path";
import { EnvError, normalizeAddress } from "@folkstats/core";

// ISO 3166-1 alpha-2, plus DB-IP's XK. ZZ is the provider's unknown.
const codes = new Set(
	"AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW ZZ".split(
		" ",
	),
);
const UNKNOWN = "unknown";
/** Only supported country codes can identify a country in a report. */
export const KNOWN_COUNTRY_CODES = [...codes].filter((code) => code !== "ZZ");
const MAX_BYTES = 96 * 1024 * 1024;
const MAX_ROWS = 1_500_000;
const PAGE = 16384;
const ERROR =
	"METRICS_COUNTRY_FILE must name a readable, valid DB-IP Country Lite CSV.";

export function countryStatus(month: string | undefined, now: Date) {
	const previous = new Date(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1),
	)
		.toISOString()
		.slice(0, 7);
	return {
		month: month ?? null,
		status: !month ? "unconfigured" : month < previous ? "stale" : "current",
		attribution_url: "https://db-ip.com",
	} as const;
}

// Exclude local, shared, documentation and reserved ranges even if the
// operator's file assigns them a country. See the IANA registries in the docs.
const reserved = new BlockList();
for (const [ip, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	reserved.addSubnet(ip, prefix, ip.includes(":") ? "ipv6" : "ipv4");

// Big endian bytes compare in address order. Do not normalize CSV endpoints
// as visitor addresses: IPv4-mapped space in the v6 file stays a v6 range.
function bytes(ip: string): Buffer {
	if (ip.includes("%")) throw new Error();
	const family = isIP(ip);
	if (family === 4) return Buffer.from(ip.split(".").map(Number));
	if (family !== 6) throw new Error();
	if (ip.includes(".")) {
		const split = ip.lastIndexOf(":") + 1;
		const tail = bytes(ip.slice(split));
		ip =
			ip.slice(0, split) +
			tail.readUInt16BE(0).toString(16) +
			":" +
			tail.readUInt16BE(2).toString(16);
	}
	const [left = "", right = ""] = ip.split("::");
	const result = Buffer.alloc(16);
	if (left) {
		for (const [i, part] of left.split(":").entries())
			result.writeUInt16BE(Number.parseInt(part, 16), 2 * i);
	}
	if (right) {
		for (const [i, part] of right.split(":").reverse().entries())
			result.writeUInt16BE(Number.parseInt(part, 16), 14 - 2 * i);
	}
	return result;
}

/** Fixed-width pages, 10 bytes per IPv4 range or 34 per IPv6 range.
 * The two endpoints are inclusive, and gaps must stay unknown. */
class Ranges {
	private pages: Buffer[] = [];
	size = 0;
	private width: number;
	constructor(private length: number) {
		this.width = 2 * length + 2;
	}
	private row(index: number) {
		const offset = (index % PAGE) * this.width;
		const page = this.pages[Math.floor(index / PAGE)];
		if (!page) throw new Error();
		return page.subarray(offset, offset + this.width);
	}
	add(start: Buffer, end: Buffer, code: string) {
		if (
			start.length !== end.length ||
			start.compare(end) > 0 ||
			!codes.has(code)
		)
			throw new Error();
		if (
			this.size &&
			this.row(this.size - 1).compare(
				start,
				0,
				this.length,
				this.length,
				this.length * 2,
			) >= 0
		)
			throw new Error();
		if (this.size % PAGE === 0)
			this.pages.push(Buffer.alloc(this.width * PAGE));
		const row = this.row(this.size++);
		start.copy(row);
		end.copy(row, this.length);
		row.write(code, this.length * 2, "ascii");
	}
	find(key: Buffer) {
		let low = 0,
			high = this.size;
		while (low < high) {
			const mid = (low + high) >>> 1;
			const row = this.row(mid);
			if (key.compare(row, 0, this.length) < 0) high = mid;
			else if (key.compare(row, this.length, this.length * 2) > 0)
				low = mid + 1;
			else {
				const code = row.toString("ascii", 2 * this.length);
				return code === "ZZ" ? UNKNOWN : code;
			}
		}
		return UNKNOWN;
	}
}

function readRanges(fd: number) {
	const stat = fstatSync(fd);
	if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error();
	const v4 = new Ranges(4);
	const v6 = new Ranges(16);
	function add(line: string) {
		if (line.length > 112 || v4.size + v6.size >= MAX_ROWS) throw new Error();
		const fields = line.split(",");
		const [from, to, code] = fields;
		if (fields.length !== 3 || !from || !to || !code) throw new Error();
		const start = bytes(from);
		if (start.length === 4 && v6.size) throw new Error();
		(start.length === 4 ? v4 : v6).add(start, bytes(to), code);
	}
	const chunk = Buffer.alloc(64 * 1024);
	let remaining = stat.size;
	let tail = "";
	while (remaining > 0) {
		const n = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
		if (!n) throw new Error();
		remaining -= n;
		const lines = (tail + chunk.toString("latin1", 0, n)).split(/\r?\n/);
		tail = lines.pop() ?? "";
		if (tail.length > 112) throw new Error();
		for (const line of lines) add(line);
	}
	if (tail) add(tail);
	if (!v4.size || !v6.size || readSync(fd, chunk, 0, 1, null) !== 0)
		throw new Error();
	return (address: string) => {
		const ip = normalizeAddress(address);
		if (!ip) return UNKNOWN;
		const ipv6 = ip.includes(":");
		if (ipv6 && !/^[23][a-f0-9]{3}:/.test(ip)) return UNKNOWN;
		if (reserved.check(ip, ipv6 ? "ipv6" : "ipv4")) return UNKNOWN;
		return (ipv6 ? v6 : v4).find(bytes(ip));
	};
}

/** Boot only. No path, offending row or OS error reaches a log. */
export function loadCountries(file: string | undefined, now: Date) {
	if (!file) return undefined;
	try {
		const month = /^dbip-country-lite-(20\d\d-(?:0[1-9]|1[0-2]))\.csv$/.exec(
			basename(file),
		)?.[1];
		if (!month || month > now.toISOString().slice(0, 7)) throw new Error();
		const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
		try {
			return { month, lookup: readRanges(fd) };
		} finally {
			closeSync(fd);
		}
	} catch {
		throw new EnvError(ERROR);
	}
}
