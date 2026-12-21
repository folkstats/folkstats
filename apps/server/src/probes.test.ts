import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createProbes } from "./probes.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

describe("the dashboard probe", () => {
	// The dashboard answers a page by asking this server's API for the list of
	// sites and their summary, which are heavy reads (#157). The probe asks for
	// a file the dashboard serves with no code and no data.
	it("asks the dashboard for its static health file with HEAD, and follows no redirect", async () => {
		const seen: { method?: string; url?: string }[] = [];
		const server = createServer((req, res) => {
			seen.push({ method: req.method, url: req.url });
			res.statusCode = req.url === "/up.txt" ? 200 : 302;
			if (res.statusCode === 302) res.setHeader("location", "/elsewhere");
			res.end();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", () => resolve()),
		);
		closers.push(() => new Promise((resolve) => server.close(() => resolve())));
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const probes = createProbes({} as never, origin);
		expect(await probes.dashboard()).toBe(true);
		expect(seen).toEqual([{ method: "HEAD", url: "/up.txt" }]);
	});

	it("counts a 404 as up and a 500 as down", async () => {
		for (const [status, up] of [
			[404, true],
			[500, false],
		] as const) {
			const server = createServer((_req, res) => {
				res.statusCode = status;
				res.end();
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", () => resolve()),
			);
			closers.push(
				() => new Promise((resolve) => server.close(() => resolve())),
			);
			const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
			expect(await createProbes({} as never, origin).dashboard()).toBe(up);
		}
	});
});
