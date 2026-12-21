// The proof that the guard works, with no stack. A page asks for a public
// looking address. The route answers before anything leaves the machine, so
// the test makes no real request. The first test looks at the guard itself.
// The second shows that a flow which asks fails, through the same fixture
// every flow uses, by expecting the failure with test.fail().
import { createServer } from "node:http";
import { expect, test } from "./fixtures.mjs";
import { createGuard, isLocal } from "./guard.mjs";

const OUTSIDE = "https://analytics-leak.example.com/pixel.png";

async function pageServer() {
	let reached = 0;
	const server = createServer((_req, res) => {
		reached += 1;
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<!doctype html><img id="i" src="${OUTSIDE}">`);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}/`,
		reached: () => reached,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

test("an address is local only when it is loopback or has no network", () => {
	for (const ok of [
		"http://127.0.0.1:3210/",
		"http://localhost:1/x",
		"http://[::1]:80/",
		"data:text/plain,hi",
		"blob:http://127.0.0.1:1/abc",
		"about:blank",
	]) {
		expect(isLocal(ok), ok).toBe(true);
	}
	for (const bad of [
		"https://example.com/",
		"http://127.0.0.1.example.com/",
		"http://localhost.example.com/",
		"http://127.0.0.1@example.com/",
		"http://0.0.0.0/",
		"ftp://127.0.0.1/",
		"not an address",
	]) {
		expect(isLocal(bad), bad).toBe(false);
	}
});

test("the guard refuses a request to a public looking host and records it", async ({
	browser,
}) => {
	const server = await pageServer();
	// A guard of its own, so this test's fixture guard stays clean.
	const own = createGuard();
	const context = await browser.newContext();
	await own.attach(context);
	const page = await context.newPage();
	const failed = page.waitForEvent("requestfailed");
	await page.goto(server.url);
	expect((await failed).url()).toBe(OUTSIDE);
	expect(own.take()).toEqual([OUTSIDE]);
	expect(server.reached()).toBe(1);
	await context.close();
	await server.close();
});

test("a flow that asks for a public looking host fails", async ({ page }) => {
	test.fail();
	const server = await pageServer();
	try {
		await page.goto(server.url, { waitUntil: "networkidle" });
	} finally {
		await server.close();
	}
});
