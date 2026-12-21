import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createReports, profiles } from "./report.mjs";
import { render } from "./view.mjs";

const css = readFileSync(new URL("./report.css", import.meta.url));
const statuses = {
	ok: 200,
	missing: 404,
	invalid: 400,
	partial: 502,
	unavailable: 502,
	busy: 503,
	timeout: 504,
};
const headers = {
	"cache-control": "private, no-store",
	"content-security-policy":
		"default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
};

function authenticate(passwords, authorization = "") {
	if (!authorization.startsWith("Basic ")) return null;
	const supplied = Buffer.from(authorization.slice(6), "base64");
	for (const [owner, password] of passwords) {
		const expected = Buffer.from(`${owner}:${password}`);
		if (
			supplied.length === expected.length &&
			timingSafeEqual(supplied, expected)
		)
			return owner;
	}
	return null;
}

// A local example only. Real applications use their existing session and
// current resource table. The Folkstats credential is never a login here.
export async function startApp({
	pages = profiles(),
	passwords,
	port = 0,
	...options
}) {
	if (
		!passwords?.size ||
		new Set(passwords.values()).size !== passwords.size ||
		[...passwords].some(
			([name, password]) =>
				!name ||
				typeof password !== "string" ||
				password.length < 12 ||
				password === options.key,
		)
	)
		throw new Error("Provide separate example logins.");
	const read = createReports({ ...options, pages });
	const server = createServer(async (req, res) => {
		function send(status, text, type = "text/plain", extra = {}) {
			res.writeHead(status, {
				...headers,
				"content-type": `${type}; charset=utf-8`,
				...extra,
			});
			res.end(text);
		}
		try {
			if (req.method !== "GET") return send(405, "GET only.");
			const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
			if (pathname === "/report.css") return send(200, css, "text/css");
			const owner = authenticate(passwords, req.headers.authorization);
			if (!owner)
				return send(401, "Sign in to the example.", "text/plain", {
					"www-authenticate": 'Basic realm="Page reports"',
				});
			const id = /^\/reports\/([A-Za-z0-9_-]{1,64})$/.exec(pathname)?.[1];
			if (!id) return send(404, "Report not found.");
			const report = await read(owner, id, searchParams);
			const status = statuses[report.status] ?? 502;
			if (req.headers.accept === "application/json")
				return send(status, JSON.stringify(report), "application/json");
			if (status === 404) return send(404, "Report not found.");
			if (status === 400)
				return send(400, "Check the date range and source page.");
			if (!["ok", "partial"].includes(report.status))
				return send(status, "Report unavailable. Try again later.");
			return send(
				status,
				render(pages.get(id), report, searchParams),
				"text/html",
			);
		} catch {
			return send(500, "Report unavailable.");
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	return {
		origin: `http://127.0.0.1:${server.address().port}`,
		close: () =>
			new Promise((resolve) => {
				server.close(resolve);
				server.closeAllConnections();
			}),
	};
}
