// One simulated owner, one temporary loopback page. All Google and
// callback protocol events happen in memory. Never accepts credentials.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { ConnectionError, laboratory } from "./flow.mjs";

const css = readFileSync(new URL("./demo.css", import.meta.url), "utf8");
const escapeText = (value) =>
	String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
const button = (name, label, secondary = false) =>
	`<button ${name === "cancel" ? "formnovalidate" : ""} name="action" value="${name}" class="${secondary ? "secondary" : ""}">${label}</button>`;
const cancel = button("cancel", "Cancel", true);
const random = () => randomBytes(32).toString("base64url");
const coverage = (value) =>
	value === "url_prefix"
		? "Only this protocol, host and path prefix."
		: "This domain and all its children across protocols.";

export async function demonstration(lab = laboratory()) {
	const { first: app, google, bridge } = lab;
	const { owner } = app;
	let browser,
		csrf,
		stage = "start",
		authorization,
		selection,
		proposal,
		notice = "";
	function advance(body) {
		const action = body.get("action");
		notice = "";
		if (action === "cancel") {
			app.cancel(owner);
			stage = "start";
			return;
		}
		if (stage === "start" && action === "begin") {
			authorization = app.start(owner, browser);
			stage = "consent";
		} else if (stage === "consent" && ["allow", "deny"].includes(action)) {
			const response =
				action === "allow"
					? google.approve(authorization)
					: { error: "access_denied", state: authorization.state };
			bridge.callback(browser, response);
			selection = app.choose(owner);
			stage = "choose";
		} else if (stage === "choose" && action === "review") {
			const item = selection.choices.find(
				(row) => row.property === body.get("property"),
			);
			const schedule = body.get("schedule");
			if (!item || !["manual", "daily"].includes(schedule)) throw Error();
			proposal = { ...item, schedule, ticket: selection.ticket };
			stage = "review";
		} else if (stage === "review" && action === "confirm") {
			app.confirm(owner, proposal);
			notice = "Connected. No import yet.";
			stage = "start";
		} else if (stage === "start" && action === "disconnect") {
			app.disconnect(owner);
			notice =
				"Disconnected locally. Stored results remain. Google access is separate.";
		} else if (stage === "start" && action === "sync") {
			google.processing = true;
			app.sync(owner);
			stage = "import";
		} else if (stage === "import" && action === "progress") {
			google.processing = false;
			const progress = app.progress(owner);
			notice = `${progress.completed} of 7 Pacific days reported through ${progress.through}.`;
			stage = "start";
		} else throw Error();
	}
	function screen() {
		const status = app.status();
		switch (stage) {
			case "consent":
				return `<h1>Review Google access</h1>
 <p>Read-only access can cover more properties than the one you choose. This exercise uses a simulated account and never contacts Google.</p>
 <p>The callback service would handle credentials. Search results stay on your installation.</p>
 <footer>${button("allow", "Allow read-only access")}${button("deny", "Deny", true)}</footer>`;
			case "choose":
				return `<h1>Choose a property</h1>
 <p>Review coverage for studio.test. Only matching properties with readable access appear here.</p>
 <fieldset><legend>Search Console property</legend>
 ${selection.choices.map(({ property, coverage: kind }) => `<label><input required type="radio" name="property" value="${escapeText(property)}"><span><strong>${escapeText(property)}</strong><small>${coverage(kind)}</small></span></label>`).join("")}</fieldset>
 <fieldset><legend>Import schedule</legend><div class="row"><label><input required type="radio" name="schedule" value="manual">Manual</label><label><input required type="radio" name="schedule" value="daily">Daily</label></div></fieldset>
 <footer>${button("review", "Review coverage")}${cancel}</footer>`;
			case "review":
				return `<h1>Confirm coverage</h1><strong>${escapeText(proposal.property)}</strong>
 <p>${coverage(proposal.coverage)} Approved host · studio.test</p>
 <p>Import schedule · ${escapeText(proposal.schedule)}. Confirming replaces any current link. Start the first import separately.</p>
 <footer>${button("confirm", "Confirm property")}${cancel}</footer>`;
			case "import":
				return `<h1>Import in progress</h1><p>Google can still be processing recent dates. Check again for completed Pacific days.</p><progress aria-label="Waiting for completed dates"></progress><footer>${button("progress", "Check progress")}</footer>`;
			default:
				return `<h1>Search Console</h1>
 <p>Connect one property for studio.test. Native reports work independently.</p>
 ${status.property ? `<strong>${escapeText(status.property)}</strong><p>Schedule · ${escapeText(status.schedule)}</p><p>Disconnect before changing properties.</p>` : ""}
 <footer>${status.property ? button("sync", "Start import") + button("begin", "Reconnect", true) + button("disconnect", "Disconnect locally", true) : button("begin", "Connect with Google")}</footer>
 <details><summary>Self-hosted setup</summary><p>The independent path uses a dedicated service account and a Restricted grant. If a new account returns “email not found”, verify its address and wait before trying again.</p></details>`;
		}
	}
	const server = createServer(async (req, res) => {
		res.setHeader("cache-control", "no-store");
		res.setHeader("referrer-policy", "same-origin");
		res.setHeader(
			"content-security-policy",
			"default-src 'none'; form-action 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
		);
		const reject = () => res.writeHead(403).end();
		if (req.headers.host !== new URL(url).host || req.url !== "/")
			return reject();
		if (!browser && req.method === "GET") {
			browser = random();
			res.setHeader(
				"set-cookie",
				`lab=${browser}; HttpOnly; SameSite=Strict; Path=/`,
			);
		} else if (
			!browser ||
			!req.headers.cookie?.split("; ").includes(`lab=${browser}`)
		)
			return reject();
		if (req.method === "POST") {
			if (
				req.headers.origin !== url ||
				req.headers["content-type"] !== "application/x-www-form-urlencoded"
			)
				return reject();
			let text = "";
			try {
				for await (const chunk of req) {
					text += chunk;
					if (text.length > 2048) return reject();
				}
			} catch {
				return reject();
			}
			const body = new URLSearchParams(text);
			if (!csrf || body.get("csrf") !== csrf) return reject();
			csrf = null;
			try {
				advance(body);
			} catch (error) {
				stage = "start";
				notice =
					body.get("action") === "deny"
						? "Permission cancelled. Existing connections are unchanged."
						: error instanceof ConnectionError
							? error.message
							: "Access unavailable. Check the property and start again.";
			}
			return res.writeHead(303, { location: "/" }).end();
		}
		if (req.method !== "GET") return reject();
		csrf = random();
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Search Console exercise</title><style>${css}</style>
 <main><header><strong>Studio &nbsp; / &nbsp; Search</strong><span>Offline simulation</span></header>
 <form method="post"><input type="hidden" name="csrf" value="${csrf}">${notice ? `<p role="status">${escapeText(notice)}</p>` : ""}${screen()}</form>
 <p class="note">Local exercise only. All people, properties and results are synthetic.</p></main></html>`);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${server.address().port}`;
	return { url, close: () => new Promise((resolve) => server.close(resolve)) };
}
if (import.meta.main) console.log((await demonstration()).url);
