import { request } from "node:http";
import { expect, it } from "vitest";
import { demonstration } from "./demo.mjs";

it("accepts only the first local browser, its exact origin and one use of each form", async () => {
	const demo = await demonstration();
	try {
		const initial = await fetch(demo.url);
		const cookie = initial.headers.get("set-cookie").split(";")[0];
		const csrf = (await initial.text()).match(/name="csrf" value="([^"]+)"/)[1];
		const post = async (headers = {}, token = csrf, action = "begin") =>
			(
				await fetch(demo.url, {
					method: "POST",
					redirect: "manual",
					headers: {
						cookie,
						origin: demo.url,
						"content-type": "application/x-www-form-urlencoded",
						...headers,
					},
					body: new URLSearchParams({ action, csrf: token }),
				})
			).status;
		expect((await fetch(demo.url)).status).toBe(403);
		expect(
			(await fetch(`${demo.url}/?next=ignored`, { headers: { cookie } }))
				.status,
		).toBe(403);
		expect(
			await new Promise((resolve, reject) => {
				request(
					demo.url,
					{ headers: { cookie, host: "other.invalid" } },
					(res) => {
						res.resume();
						resolve(res.statusCode);
					},
				)
					.on("error", reject)
					.end();
			}),
		).toBe(403);
		expect(await post({ cookie: "" })).toBe(403);
		expect(await post({ origin: "https://other.invalid" })).toBe(403);
		expect(await post({ "content-type": "text/plain" })).toBe(403);
		expect(await post({}, "wrong")).toBe(403);
		expect(await post({}, csrf, "x".repeat(2049))).toBe(403);
		expect(await post()).toBe(303);
		expect(await post()).toBe(403);
	} finally {
		await demo.close();
	}
});
