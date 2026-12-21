import { describe, expect, it } from "vitest";
import { referrerHref } from "./referrer-link";

describe("referrerHref", () => {
	it("builds https and the host and nothing else, for a plain host", () => {
		expect(referrerHref("news.example")).toBe("https://news.example");
		expect(referrerHref("www.google.com")).toBe("https://www.google.com");
		expect(referrerHref("a-b.c-d.example.co.uk")).toBe(
			"https://a-b.c-d.example.co.uk",
		);
		expect(referrerHref("t.co")).toBe("https://t.co");
		expect(referrerHref("lnkd.in")).toBe("https://lnkd.in");
		// A name in the form the browser sends for an international name.
		expect(referrerHref("xn--bcher-kva.example")).toBe(
			"https://xn--bcher-kva.example",
		);
		expect(referrerHref(`${"a".repeat(63)}.example`)).toBe(
			`https://${"a".repeat(63)}.example`,
		);
	});

	it("gives no link for anything with a scheme", () => {
		for (const value of [
			"javascript:alert(1)",
			"JavaScript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:msgbox(1)",
			"https://news.example",
			"http://news.example",
			"//news.example",
			"mailto:a@news.example",
			"blob:https://news.example/x",
			"javascript:alert(document.cookie).example",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});

	it("gives no link for a host that carries more than a host", () => {
		for (const value of [
			"news.example/path",
			"news.example?x=1",
			"news.example#frag",
			"news.example:8080",
			"user@news.example",
			"user:pass@news.example",
			"news.example\\evil.example",
			"news.example%2Fevil",
			"news.example;x",
			"news.example,evil.example",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});

	it("gives no link for spaces, control characters or hidden characters", () => {
		for (const value of [
			" news.example",
			"news.example ",
			"news .example",
			"news.example\n",
			"news\t.example",
			"news.example\u0000",
			"news\u200b.example",
			"news.example\u2060",
			"news.exam\u202eple",
			"news.example\ufeff",
			"news\u00a0.example",
		]) {
			expect(referrerHref(value), JSON.stringify(value)).toBeNull();
		}
	});

	it("gives no link for an international name written in unicode, upper case or a trailing dot", () => {
		for (const value of [
			"b\u00fccher.example",
			"\u043f\u0440\u0438\u043c\u0435\u0440.example",
			"\u4f8b\u3048.jp",
			"News.Example",
			"NEWS.EXAMPLE",
			"news.example.",
			".news.example",
			"news..example",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});

	it("gives no link for a name that is not a public host", () => {
		for (const value of [
			"",
			"localhost",
			"intranet",
			"127.0.0.1",
			"10.0.0.1",
			"1.2.3.4",
			"[::1]",
			"::1",
			"0x7f.1",
			"2130706433",
			"a.1",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});

	it("gives no link for a label or a name that is too long, or a label that starts or ends with a dash", () => {
		expect(referrerHref(`${"a".repeat(64)}.example`)).toBeNull();
		expect(referrerHref(`${"a.".repeat(127)}com`)).toBeNull();
		expect(referrerHref("-news.example")).toBeNull();
		expect(referrerHref("news-.example")).toBeNull();
		expect(referrerHref("news.-example")).toBeNull();
		expect(referrerHref("news.example-")).toBeNull();
	});

	it("gives no link when the last label could be read as a number by a browser", () => {
		for (const value of [
			"127.0.0x1",
			"10.0.0x1",
			"192.168.0x101",
			"169.254.169.0xfe",
			"1.2.3.0x",
			"0x.0x",
			"a.0x10",
			"example.0x",
			"example.1e3",
			"example.com1",
			"example.c0m",
			"example.09",
			"example.0b1",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});

	it("makes a link that a URL parser reads back as exactly the host", () => {
		for (const value of [
			"news.example",
			"www.google.com",
			"a-b.c-d.example.co.uk",
			"t.co",
			"xn--bcher-kva.example",
			"example.xn--p1ai",
			"sub.example.xn--vermgensberatung-pwb",
			`${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
		]) {
			const href = referrerHref(value);
			expect(href, value).not.toBeNull();
			const url = new URL(href as string);
			expect(url.hostname, value).toBe(value);
			expect(url.href, value).toBe(`https://${value}/`);
			expect(
				url.username + url.password + url.port + url.search + url.hash,
			).toBe("");
		}
	});

	it("gives no link for the hostile strings of the demo data", () => {
		for (const value of [
			"<script>alert(1)</script>.example",
			"javascript:alert(document.cookie).example",
			"=1+1.example",
			"+1+1.example",
			"-1+1.example",
			"@sum(1+1).example",
			"invoice\u202egpj.exe.example",
			"sign\u200bup\u2060now.example",
			"bad\ufffdbyte.example",
		]) {
			expect(referrerHref(value), value).toBeNull();
		}
	});
});
