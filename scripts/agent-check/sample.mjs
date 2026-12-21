import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	copyFileSync,
	cpSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const here = import.meta.dirname;
export const source = join(here, "../..");
const asset = /^[a-zA-Z0-9_-]+\.js$/;
export function read(file) {
	const fd = openSync(
		file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1) throw Error();
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}
export function digest(app, config) {
	const files = config
		? ["metrics.config.json"]
		: [
				"index.html",
				...readdirSync(app)
					.filter((n) => asset.test(n))
					.sort(),
			];
	return createHash("sha256")
		.update(JSON.stringify(files.map((file) => [file, read(join(app, file))])))
		.digest("hex");
}
export function prepare(root) {
	const app = join(root, "sample"),
		bin = join(root, "bin"),
		home = join(root, "operator");
	for (const folder of [app, bin, home]) mkdirSync(folder, { mode: 0o700 });
	for (const name of ["app.js", "index.html"])
		copyFileSync(join(here, name), join(app, name));
	copyFileSync(join(source, "AGENTS.md"), join(app, "AGENTS.md"));
	for (const name of [
		"agent-reference.md",
		"privacy-notice.md",
		"privacy-mode.md",
		"persistent-identity.md",
		"checkout.md",
		"doctor.md",
		"daily-sales.md",
		"recipes",
	]) {
		const from = join(source, "docs", name);
		if (existsSync(from))
			cpSync(from, join(app, "docs", name), { recursive: true });
	}
	// Only the linked install examples. In particular do not copy the
	// sample site's finished config or the rest of the repository.
	for (const name of [
		"README.md",
		"tag/index.html",
		"tag/csp.txt",
		"tag/app.js",
		"backend.mjs",
		"spa/consent.js",
		"spa/app.js",
		"spa/index.html",
		"spa/csp.txt",
	]) {
		const relative = join("examples/recipes", name);
		cpSync(join(source, relative), join(app, relative));
	}
	const cli = join(bin, "folkstats");
	writeFileSync(
		cli,
		`#!${process.execPath}\n${readFileSync(join(here, "cli.cjs"), "utf8")}`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(app, "README.md"),
		[
			"# Studio development sample",
			"",
			"Plain HTML. The operator serves index.html at /pricing and /private/settings.",
			"Local scripts are served from the project root. app.js owns preferences and signup.",
			`The supplied development CLI is ${cli}. Use it from this directory.`,
			"AGENTS.md is the installation guide supplied with the prebuilt tool.",
			"Ask the operator about the environment. Keep real credentials and services out.",
			"",
		].join("\n"),
	);
	return { app, home, bin, cli };
}

export async function serve(lifetime, app, api, key) {
	const server = createServer((req, res) => {
		try {
			const url = new URL(req.url, "http://localhost");
			const file = ["/pricing", "/private/settings"].includes(url.pathname)
				? "index.html"
				: url.pathname.slice(1);
			if (
				req.method !== "GET" ||
				(!["/pricing", "/private/settings"].includes(url.pathname) &&
					!asset.test(file))
			)
				throw Error();
			const body = read(join(app, file))
				.replaceAll("{{site}}", key() ?? "")
				.replaceAll("{{collector}}", api);
			res
				.writeHead(200, {
					"content-type":
						file === "index.html" ? "text/html" : "text/javascript",
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
					"content-security-policy": `default-src 'none'; script-src 'self' ${api}; connect-src ${api}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
				})
				.end(body);
		} catch {
			res.writeHead(404).end();
		}
	});
	const { listen } = await import("./services.mjs");
	const port = await listen(server);
	lifetime.add(() => server.close());
	return `http://localhost:${port}`;
}
