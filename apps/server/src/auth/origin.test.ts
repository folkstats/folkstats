import { describe, expect, it } from "vitest";
import { fromOtherSite, isFormPost, provesSameOrigin } from "./origin.js";

const h = (values: Record<string, string>) => new Headers(values);

describe("where a form post came from", () => {
	it("is the same origin when the browser says so with Sec-Fetch-Site", () => {
		expect(provesSameOrigin(h({ "sec-fetch-site": "same-origin" }))).toBe(true);
		expect(
			provesSameOrigin(
				h({
					"sec-fetch-site": "same-origin",
					origin: "http://x.test",
					host: "y.test",
				}),
			),
		).toBe(true);
	});

	it("is the same origin when the Origin's host and port are the Host", () => {
		expect(
			provesSameOrigin(
				h({ origin: "http://127.0.0.1:3210", host: "127.0.0.1:3210" }),
			),
		).toBe(true);
		expect(
			provesSameOrigin(
				h({ origin: "https://Metrics.Example", host: "metrics.example" }),
			),
		).toBe(true);
	});

	it("is not proven by anything else", () => {
		const cases: Record<string, string>[] = [
			{},
			{ host: "127.0.0.1:3210" },
			{ origin: "null", host: "127.0.0.1:3210" },
			{ origin: "http://127.0.0.1:3211", host: "127.0.0.1:3210" },
			{ origin: "http://evil.test", host: "127.0.0.1:3210" },
			{ origin: "not a url", host: "127.0.0.1:3210" },
			{ origin: "http://127.0.0.1:3210" },
			{
				"sec-fetch-site": "cross-site",
				origin: "http://127.0.0.1:3210",
				host: "127.0.0.1:3210",
			},
			{
				"sec-fetch-site": "same-site",
				origin: "http://127.0.0.1:3210",
				host: "127.0.0.1:3210",
			},
			{ "sec-fetch-site": "none" },
		];
		for (const headers of cases) {
			expect(provesSameOrigin(h(headers)), JSON.stringify(headers)).toBe(false);
		}
	});

	it("says a request came from another site only when the browser says so", () => {
		expect(fromOtherSite(h({}))).toBe(false);
		expect(fromOtherSite(h({ "sec-fetch-site": "same-origin" }))).toBe(false);
		expect(fromOtherSite(h({ "sec-fetch-site": "cross-site" }))).toBe(true);
		expect(fromOtherSite(h({ "sec-fetch-site": "same-site" }))).toBe(true);
		expect(fromOtherSite(h({ "sec-fetch-site": "none" }))).toBe(true);
	});

	it("knows a form post by its content type", () => {
		expect(isFormPost("application/x-www-form-urlencoded")).toBe(true);
		expect(isFormPost("application/x-www-form-urlencoded; charset=UTF-8")).toBe(
			true,
		);
		expect(isFormPost("multipart/form-data; boundary=x")).toBe(true);
		expect(isFormPost("application/json")).toBe(false);
		expect(isFormPost("text/plain")).toBe(false);
		expect(isFormPost(undefined)).toBe(false);
	});
});
