import { expect, it } from "vitest";
import { reduceAgent } from "./device.js";

const windows =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const android =
	"Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/23.0 Chrome/115.0.0.0 Mobile Safari/537.36";
it.each([
	[windows, "desktop", "Chrome", 131, "Windows", 10],
	[windows + " Edg/131.0.2903.51", "desktop", "Edge", 131, "Windows", 10],
	[windows + " OPR/116.0.0.0", "desktop", "Opera", 116, "Windows", 10],
	[android, "mobile", "Samsung Internet", 23, "Android", 13],
	[
		"Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
		"desktop",
		"Firefox",
		132,
		"Linux",
		null,
	],
	[
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
		"desktop",
		"Safari",
		17,
		"macOS",
		10,
	],
	[
		"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
		"mobile",
		"Safari",
		17,
		"iOS",
		17,
	],
	[
		"Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1",
		"tablet",
		"Safari",
		16,
		"iOS",
		16,
	],
	[
		"Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/101.0.4951.0 Safari/537.36",
		"desktop",
		"Chrome",
		101,
		"Chrome OS",
		null,
	],
])("reduces %s", (ua, device, browser, browserMajor, os, osMajor) => {
	expect(reduceAgent(String(ua))).toEqual({
		device,
		browser,
		browserMajor,
		os,
		osMajor,
	});
});
it.each([
	"",
	"UnknownToken/23.123",
	"PlantedAgent/42.5",
	windows + "\t",
	windows + "\u0085",
	windows + "a".repeat(3000),
	"(".repeat(2000),
])("does not copy unknown, hostile or oversized input %#", (ua) => {
	expect(reduceAgent(ua)).toEqual({
		device: "unknown",
		browser: "unknown",
		browserMajor: null,
		os: "unknown",
		osMajor: null,
	});
});
