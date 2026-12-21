// Shared by the browser tests that need no compose stack. Each test starts
// its own small servers on loopback, all on port 0.
//
//   pages     serves the test pages and the built script at /script.js
//   elsewhere serves one page on another origin, for links that leave the site
//   collector stands in for /api/event. It reads the body, works on it for a
//             delay, and counts the request only if the client is still
//             connected when the delay ends. A request the browser abandoned
//             when the page went away is read and then lost.
//             `abandoned` lists those. An OPTIONS request is counted at once.
//             It also answers GET /script.js with the built script, as the
//             metrics server does, for a site that proxies both (#86), and
//             lists those requests in `scripts`. A GET of /api/event is the
//             tracker's `ids()` (#54). It is answered at once with `idsAnswer`
//             (`{ ids: null }` until a test sets it), as the metrics server
//             answers it, and listed in `idsAsked`, never in `received`.
//
// The script is read from packages/web/dist, which `pnpm test:e2e` builds
// first. The event schema is read from packages/core/dist for the same reason.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const scriptPath = new URL("../packages/web/dist/script.js", import.meta.url);

function listen(server) {
	return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

function close(server) {
	server.closeAllConnections?.();
	return new Promise((resolve) => server.close(resolve));
}

export function shell(body, head = "") {
	return `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head><body>${body}</body></html>`;
}

/**
 * @param {{ delayMs?: number, routes?: Record<string, string | (() => string)> }} options
 * `routes` maps a path to the HTML of a page on the `pages` server.
 */
export async function startServers(options = {}) {
	const delayMs = options.delayMs ?? 2000;
	const script = readFileSync(scriptPath, "utf8");
	const received = [];
	const timers = new Set();

	const abandoned = [];
	const scripts = [];
	const reports = [];
	const idsAsked = [];
	const state = { idsAnswer: { ids: null } };
	// The headers a proxy in front may add or pass on (#86). Recorded so a
	// test can say what reached the metrics server.
	const forwarded = (req) => ({
		forwardedFor: req.headers["x-forwarded-for"] ?? null,
		forwardedHost: req.headers["x-forwarded-host"] ?? null,
		userAgent: req.headers["user-agent"] ?? null,
		gpc: req.headers["sec-gpc"] ?? null,
	});
	const collector = createServer((req, res) => {
		if (
			req.method === "GET" &&
			new URL(req.url, "http://x").pathname === "/script.js"
		) {
			scripts.push({ path: req.url, ...forwarded(req) });
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
			res.end(script);
			return;
		}
		if (
			req.method === "GET" &&
			new URL(req.url, "http://x").pathname === "/api/event"
		) {
			idsAsked.push({
				path: req.url,
				origin: req.headers.origin ?? null,
				fetchSite: req.headers["sec-fetch-site"] ?? null,
				cookie: req.headers.cookie ?? "",
				...forwarded(req),
			});
			res.writeHead(200, {
				"content-type": "application/json",
				"cache-control": "no-store",
				vary: "Origin",
				// The pages' origin, as the server names a site's own host.
				...(req.headers.origin === undefined
					? {}
					: { "access-control-allow-origin": req.headers.origin }),
			});
			res.end(JSON.stringify(state.idsAnswer));
			return;
		}
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			if (req.method === "POST" && req.url === "/v1/page-requests") {
				// Leave the connection open. The page must finish while the
				// report still waits for an answer (#251).
				reports.push({
					at: Date.now(),
					body: JSON.parse(body.toString()),
					response: res,
				});
				return;
			}
			const record = {
				at: Date.now(),
				method: req.method,
				path: req.url,
				contentType: req.headers["content-type"] ?? "",
				cookie: req.headers.cookie ?? "",
				bytes: body.length,
				text: body.toString("utf8"),
				...forwarded(req),
			};
			if (req.method === "OPTIONS") {
				received.push(record);
				res.writeHead(204).end();
				return;
			}
			const timer = setTimeout(() => {
				timers.delete(timer);
				if (res.destroyed || req.socket.destroyed) {
					abandoned.push(record);
					return;
				}
				received.push(record);
				res.writeHead(202).end();
			}, delayMs);
			timers.add(timer);
		});
	});
	await listen(collector);

	const elsewhere = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(shell("<p id='elsewhere'>Another site</p>"));
	});
	await listen(elsewhere);

	const routes = { ...(options.routes ?? {}) };
	const pages = createServer((req, res) => {
		const path = new URL(req.url, "http://x").pathname;
		if (path === "/script.js") {
			res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
			res.end(script);
			return;
		}
		const page = routes[path];
		if (page === undefined) {
			// Any other path is a plain page, so a client-side route can be reloaded.
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(shell(`<p id="plain">${path.replace(/[^\w/-]/g, "")}</p>`));
			return;
		}
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(typeof page === "function" ? page() : page);
	});
	await listen(pages);

	const origin = (server) => `http://127.0.0.1:${server.address().port}`;
	const servers = {
		pages: origin(pages),
		elsewhere: origin(elsewhere),
		collector: origin(collector),
		endpoint: `${origin(collector)}/api/event`,
		/** A script tag for the test pages. `extra` is more attributes. */
		tag(extra = "") {
			return `<script src="${origin(pages)}/script.js" data-site="mm_e2e_site" data-endpoint="${origin(collector)}/api/event" ${extra}></script>`;
		},
		route(path, html) {
			routes[path] = html;
		},
		/** Every request the collector has seen. */
		received,
		reports,
		abandoned,
		/** Every GET /script.js the collector answered. */
		scripts,
		/** Every GET /api/event, the tracker's `ids()` (#54). */
		idsAsked,
		/** What the next GET /api/event answers. */
		setIds(answer) {
			state.idsAnswer = answer;
		},
		/** The bodies of the POSTs, parsed. */
		events: () =>
			received
				.filter((r) => r.method === "POST")
				.map((r) => JSON.parse(r.text)),
		clear: () => {
			for (const { response } of reports.splice(0)) response.destroy();
			received.length = 0;
			abandoned.length = 0;
			scripts.length = 0;
			idsAsked.length = 0;
			state.idsAnswer = { ids: null };
		},
		/** Waits until `count` events match, and returns them. Polls the collector. */
		async waitFor(match, count = 1, timeoutMs = 15_000) {
			const end = Date.now() + timeoutMs;
			for (;;) {
				const found = servers.events().filter(match);
				if (found.length >= count) return found;
				if (Date.now() > end) {
					throw new Error(
						`waited ${timeoutMs} ms for ${count} matching events, saw ${servers.events().length}: ${JSON.stringify(servers.events().map((e) => [e.type, e.name, e.url]))}`,
					);
				}
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		},
		async close() {
			for (const timer of timers) clearTimeout(timer);
			await Promise.all([close(pages), close(elsewhere), close(collector)]);
		},
	};
	return servers;
}
