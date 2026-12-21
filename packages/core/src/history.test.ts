import { expect, it } from "vitest";
import { type HistoryLabel, isHistoryLabel } from "./history.js";

it("allows only simple public aggregate labels", () => {
	for (const [kind, label] of [
		["page", "/"],
		["page", "/news/2024-12-01"],
		["page", "/news/march-1/"],
		["destination", "shop.example/item"],
		["country", "SE"],
		["country", "(none)"],
		["source", "Direct / None"],
		["device", "Desktop"],
		["campaign", "plan_2025"],
		["goal", "Sign up"],
	] as const)
		expect(isHistoryLabel(kind, label), kind).toBe(true);
});

const bad: [HistoryLabel, string][] = [
	["page", "/offer?code=b"],
	["page", "/offer#secret"],
	["page", "/acct%40mail.test"],
	["page", "//host"],
	["page", "/../file"],
	["page", "/12345678"],
	["page", "/203.0.113.12"],
	["page", "/abcde0123456789f"],
	["page", "/00000000-0000-4000-8000-000000000001"],
	["destination", "example.test"],
	["destination", "https://example.test/shop"],
	["destination", "me@example.test/shop"],
	["destination", "example.test/path?email=a"],
	["destination", "host:3210/"],
	["destination", "localhost/"],
	["campaign", "AAA\n"],
	["source", "me@example.test"],
	["goal", "a".repeat(24)],
	["device", ""],
	["page", "/555-123-4567"],
	["goal", "(555) 123 4567"],
	["source", "555.123.4567"],
	["country", "SWEDEN"],
	["source", `${"a ".repeat(65)}a`],
	["page", "/a".repeat(129)],
];
it.each(bad.map(([kind, value], index) => ({ kind, value, index })))(
	"rejects private or malformed $kind label $index",
	({ kind, value }) => {
		expect(isHistoryLabel(kind, value)).toBe(false);
	},
);
