import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { fileURLToPath } from "node:url";
import { finished, freePort, next, waitForApp } from "./next.mjs";

const read = (path) =>
	readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// Observe the Next app's outgoing requests before the real collector can
// discard a forbidden page. Keep only the route and whether credentials
// escaped. Forward the synthetic request to the same disposable stack.
async function observe(collector) {
	const calls = [];
	const server = createServer((req, res) => {
		if (!["/api/event", "/v1/page-requests"].includes(req.url)) {
			res.writeHead(404).end();
			return;
		}
		const { host: _, ...headers } = req.headers;
		calls.push({
			path: req.url,
			leak: Boolean(
				headers.cookie ||
					headers.referer ||
					(req.url === "/api/event" && headers.authorization),
			),
		});
		const upstream = request(
			collector + req.url,
			{ method: req.method, headers },
			(result) => {
				res.writeHead(result.statusCode, result.headers);
				result.pipe(res);
			},
		);
		upstream.on("error", () => res.writeHead(502).end());
		req.pipe(upstream);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		calls,
		origin: `http://127.0.0.1:${server.address().port}`,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

export async function startRecipe(recipe, collector, site) {
	if (recipe === "next") {
		const folder = fileURLToPath(
			new URL("../packages/web/recipe/", import.meta.url),
		);
		await finished(next(folder, ["build"], {}));
		const port = await freePort();
		const origin = `http://localhost:${port}`;
		const observer = await observe(collector);
		const app = next(folder, ["start", "-H", "127.0.0.1", "-p", String(port)], {
			MM_EXAMPLE_METRICS_URL: observer.origin,
			MM_EXAMPLE_SITE: site.site,
			MM_EXAMPLE_INGEST_KEY: site.ingest,
			MM_EXAMPLE_ORIGIN: origin,
		});
		const close = async () => {
			app.child.kill("SIGTERM");
			await observer.close();
		};
		try {
			await waitForApp(`http://127.0.0.1:${port}`, app, "/start");
			return { origin, calls: observer.calls, close };
		} catch (error) {
			await close();
			throw error;
		}
	}
	const dir = `examples/recipes/${recipe}/`;
	const html = read(`${dir}index.html`)
		.replaceAll("{{site}}", site.site)
		.replaceAll("{{collector}}", collector);
	const app = createServer((req, res) => {
		if (
			req.url === "/app.js" ||
			req.url === "/browser.js" ||
			(recipe === "spa" && req.url === "/consent.js")
		) {
			res.setHeader("content-type", "text/javascript");
			res.end(
				read(
					req.url === "/browser.js"
						? "packages/web/dist/browser.js"
						: req.url === "/consent.js"
							? "examples/recipes/spa/consent.js"
							: `${dir}app.js`,
				),
			);
			return;
		}
		if (req.url === "/favicon.ico") {
			res.writeHead(204);
			res.end();
			return;
		}
		res.setHeader("content-type", "text/html");
		res.setHeader(
			"content-security-policy",
			read(`${dir}csp.txt`).trim().replaceAll("{{collector}}", collector),
		);
		res.setHeader("referrer-policy", "no-referrer");
		res.end(html);
	});
	await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
	return {
		origin: `http://localhost:${app.address().port}`,
		close: () => new Promise((resolve) => app.close(resolve)),
	};
}
