import {
	mkdtempSync,
	rmSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvError } from "@folkstats/core";
import { afterEach, expect, it } from "vitest";
import { countryStatus, loadCountries } from "./country.js";

const now = new Date("2026-12-01T00:00:00Z");
const valid = [
	"1.0.0.0,1.0.0.255,AU",
	"8.8.8.8,8.8.8.8,US",
	"8.8.8.9,8.8.8.10,XK",
	"8.8.8.11,8.8.8.11,ZZ",
	"::,::ffff:ffff:ffff,ZZ",
	"2001:4860::1,2001:4860::ffff,FR",
	"2606:4700::,2606:4700::3,DE",
].join("\r\n");
let dir: string | undefined;
function file(rows = valid, name = "dbip-country-lite-2026-12.csv") {
	dir ??= mkdtempSync(join(tmpdir(), "country-"));
	const path = join(dir, name);
	writeFileSync(path, rows);
	return path;
}
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true });
	dir = undefined;
});
it("looks up inclusive bounds and gaps without reading the file again", () => {
	const path = file();
	const db = loadCountries(path, now);
	unlinkSync(path);
	for (const [address, expected] of Object.entries({
		"1.0.0.0": "AU",
		"1.0.0.255": "AU",
		"1.0.1.0": "unknown",
		"::ffff:8.8.8.8": "US",
		"::ffff:808:808": "US",
		"8.8.8.10": "XK",
		"8.8.8.11": "unknown",
		"2001:4860::1": "FR",
		"2001:4860::ffff": "FR",
		"2001:4860::": "unknown",
		"2001:4860::1:0": "unknown",
		"2606:4700::3": "DE",
		"2606:4700::4": "unknown",
	}))
		expect(db?.lookup(address), address).toBe(expected);
	expect(countryStatus(db?.month, now)).toMatchObject({
		status: "current",
		month: "2026-12",
		attribution_url: "https://db-ip.com",
	});
	expect(countryStatus(db?.month, new Date("2027-01-31"))).toMatchObject({
		status: "current",
	});
	expect(countryStatus(db?.month, new Date("2027-02-01"))).toMatchObject({
		status: "stale",
	});
	expect(loadCountries(undefined, now)).toBeUndefined();
	expect(countryStatus(undefined, now)).toMatchObject({
		status: "unconfigured",
		month: null,
	});
});
it("returns unknown for nonpublic addresses even when covered by a country", () => {
	const db = loadCountries(
		file(
			"0.0.0.0,255.255.255.255,US\n::,ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,GB\n",
		),
		now,
	);
	for (const ip of [
		"",
		"bad",
		"0.0.0.0",
		"10.0.0.1",
		"100.64.0.1",
		"172.31.0.1",
		"192.168.1.2",
		"::ffff:127.0.0.1",
		"169.254.1.2",
		"192.0.2.1",
		"198.18.1.1",
		"203.0.113.1",
		"224.2.3.4",
		"::",
		"::1",
		"fc00::1",
		"fe80::a",
		"ff02::1",
		"2001:db8::1",
		"3fff::1",
	])
		expect(db?.lookup(ip), ip).toBe("unknown");
});
it("rejects malformed, oversized or unavailable files without echoing paths or data", () => {
	const failure =
		"METRICS_COUNTRY_FILE must name a readable, valid DB-IP Country Lite CSV.";
	for (const rows of [
		"",
		"1.2.3.4,1.2.3.5,US",
		"1.0.0.0,1.0.0.1,US\n" + valid,
		"9.0.0.0,9.0.0.0,NO\n" + valid,
		"1.0.0.1,1.0.0.0,US\n" + valid,
		"1.0.0.0,::1,US\n" + valid,
		"0.0.0.0,0.0.0.1,XY\n" + valid,
		"secret".repeat(60) + "\n" + valid,
		valid + "\n\n",
		valid + ",surprise",
		valid + "\n2.2.2.2,2.2.2.2,UK",
	])
		expect(() => loadCountries(file(rows), now)).toThrowError(
			new EnvError(failure),
		);
	for (const name of [
		"bad.csv",
		"dbip-country-lite-2027-01.csv",
		"dbip-country-lite-2026-13.csv",
	])
		expect(() => loadCountries(file(valid, name), now)).toThrowError(
			new EnvError(failure),
		);
	const path = file();
	truncateSync(path, 96 * 1024 * 1024 + 1);
	expect(() => loadCountries(path, now)).toThrowError(new EnvError(failure));
	unlinkSync(path);
	expect(() => loadCountries(path, now)).toThrowError(new EnvError(failure));
});

it("crosses page and input chunk boundaries without losing an endpoint", () => {
	const rows = Array.from({ length: 17000 }, (_, i) => {
		const a = `8.8.${i >>> 8}.${i % 256}`;
		return [a, a, i % 2 ? "NL" : "CA"].join(",");
	});
	const db = loadCountries(
		file(rows.join("\n") + "\n2001:4860::1,2001:4860::2,NO\n"),
		now,
	);
	expect(db?.lookup("8.8.63.255")).toBe("NL");
	expect(db?.lookup("8.8.64.0")).toBe("CA");
	expect(db?.lookup("8.8.67.0")).toBe("unknown");
});
