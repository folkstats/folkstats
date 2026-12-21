// Laboratory only. No sockets, environment variables, real accounts or
// provider SDKs. Explicit enrollment models a private authenticated channel.
// It does not implement deployment, domain verification or key distribution.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createSecretBox } from "../../apps/server/src/auth/secret-box.ts";
import {
	searchConsoleSchema,
	searchPropertyHost,
} from "../../packages/core/src/search-console.ts";

const callback = "https://callback.invalid/complete";
const scope = "https://www.googleapis.com/auth/webmasters.readonly";
const opaque = () => randomBytes(32).toString("base64url");
const challenge = (value) =>
	createHash("sha256").update(value).digest("base64url");
export class ConnectionError extends Error {}
const check = (
	condition,
	message = "Restart the connection from the original owner session.",
) => {
	if (!condition) throw new ConnectionError(message);
};

// The simulated resource server checks the verifier before issuing a
// credential. Property metadata and reports never pass through the callback.
function fakeGoogle() {
	const codes = new Map(),
		access = new Set(),
		refresh = new Set();
	const api = {
		missingRefresh: false,
		extraScope: false,
		revoked: false,
		processing: false,
		imports: [],
		properties: [
			["https://studio.test/docs/", "siteRestrictedUser"],
			["sc-domain:studio.test", "siteOwner"],
			["https://other.test/", "siteFullUser"],
			["https://studio.test/private/", "siteUnverifiedUser"],
			["https://studio.test/docs/../else/", "siteOwner"],
		],
		approve(request) {
			check(
				request.scope === scope &&
					request.redirect_uri === callback &&
					request.code_challenge_method === "S256",
			);
			const code = opaque();
			codes.set(code, request.code_challenge);
			return { code, state: request.state };
		},
		exchange(code, verifier) {
			const expected = codes.get(code);
			codes.delete(code);
			check(expected === challenge(verifier));
			const token = opaque();
			refresh.add(token);
			return {
				scope: api.extraScope ? "unexpected" : scope,
				refresh: api.missingRefresh ? null : token,
			};
		},
		refresh(token) {
			check(
				!api.revoked && refresh.has(token),
				"Access expired. Reconnect with the owner.",
			);
			const bearer = opaque();
			access.add(bearer);
			return bearer;
		},
		list(bearer) {
			check(access.delete(bearer) && !api.revoked);
			return api.properties;
		},
		import(property) {
			api.imports.push(property);
		},
		progress() {
			return api.processing
				? { completed: 0, through: null }
				: { completed: 7, through: "2026-12-03" };
		},
	};
	return api;
}

function callbackService(google, enrolled, now, online) {
	const box = createSecretBox(randomBytes(32).toString("hex"));
	const attempts = new Map(),
		grants = new Map();
	function trusted(key) {
		check(enrolled.has(key));
		check(online(), "Callback unavailable. Try again later.");
	}
	function expire() {
		for (const [state, pending] of attempts)
			if (pending.until <= now()) attempts.delete(state);
		for (const [id, grant] of grants)
			if (grant.until <= now()) grants.delete(id);
	}
	const message = (key, ref) => JSON.stringify([enrolled.get(key), ref]);
	return Object.freeze({
		start(key, ref, browser) {
			trusted(key);
			expire();
			const state = opaque(),
				verifier = opaque();
			attempts.set(state, {
				key,
				ref,
				browser: challenge(browser),
				verifier,
				until: now() + 300,
			});
			return {
				state,
				scope,
				redirect_uri: callback,
				response_type: "code",
				access_type: "offline",
				include_granted_scopes: false,
				code_challenge_method: "S256",
				code_challenge: challenge(verifier),
			};
		},
		callback(browser, response) {
			expire();
			check(
				["code,state", "error,state"].includes(
					Object.keys(response).sort().join(","),
				),
			);
			const pending = attempts.get(response.state);
			check(pending && pending.browser === challenge(browser));
			attempts.delete(response.state);
			const { key, ref, verifier, until } = pending;
			trusted(key);
			check(response.code, "Permission cancelled. Start again when ready.");
			const answer = google.exchange(response.code, verifier);
			check(
				answer.scope === scope && answer.refresh,
				"Offline read access unavailable. Review Google permissions.",
			);
			grants.set(ref, {
				key,
				until,
				sealed: box.seal(answer.refresh, message(key, ref)),
				paired: false,
			});
		},
		pair(key, ref) {
			trusted(key);
			expire();
			const grant = grants.get(ref);
			check(grant && grant.key === key && !grant.paired);
			grant.paired = true;
		},
		access(key, ref) {
			trusted(key);
			expire();
			const grant = grants.get(ref);
			check(grant?.paired && grant.key === key);
			return google.refresh(box.open(grant.sealed, message(key, ref)));
		},
		retain(key, ref) {
			trusted(key);
			expire();
			const grant = grants.get(ref);
			check(grant?.paired && grant.key === key);
			grant.until = Infinity;
		},
		drop(key, ref) {
			for (const [state, pending] of attempts)
				if (pending.key === key && pending.ref === ref) attempts.delete(state);
			if (grants.get(ref)?.key === key) grants.delete(ref);
		},
	});
}

function install(key, host, bridge, google) {
	const session = () =>
		Object.freeze({ role: "owner", site: host, session: opaque() });
	const owner = session(),
		anotherSession = session();
	const authenticated = new Set([owner, anotherSession]);
	const otherHosts = new Set(),
		taken = new Set();
	let pending,
		active,
		through = null,
		state = "disconnected";
	const requireOwner = (actor) =>
		check(
			actor?.role === "owner" &&
				actor.site === host &&
				authenticated.has(actor),
		);
	function current(actor) {
		requireOwner(actor);
		check(pending && pending.session === actor.session);
		return pending;
	}
	function eligible(property) {
		const root = searchPropertyHost(property);
		return (
			root === host &&
			(!active || active.property === property) &&
			!taken.has(property) &&
			(!property.startsWith("sc-domain:") ||
				![...otherHosts].some((h) => h.endsWith(`.${root}`)))
		);
	}
	function properties(ref) {
		const sites = google.list(bridge.access(key, ref));
		return sites
			.filter(
				([p, role]) =>
					eligible(p) &&
					["siteOwner", "siteRestrictedUser", "siteFullUser"].includes(role),
			)
			.map(([property]) => ({
				property,
				coverage: property.startsWith("sc-domain:")
					? "domain_and_children"
					: "url_prefix",
			}));
	}
	function cancel() {
		if (pending) bridge.drop(key, pending.ref);
		pending = undefined;
	}
	function readProgress() {
		const progress = google.progress();
		active.running = !progress.through;
		if (progress.through) through = progress.through;
		return progress;
	}
	const status = () => ({
		method: active?.method ?? null,
		property: active?.property ?? null,
		schedule: active?.schedule ?? null,
		state,
		through,
	});
	return {
		owner,
		anotherSession,
		anotherSite: { ...owner, site: "outside.test" },
		key: { role: "key" },
		otherHosts,
		taken,
		status,
		start(actor, browser) {
			requireOwner(actor);
			check(
				active?.method !== "service_account",
				"Disconnect the service account before changing methods.",
			);
			cancel();
			const ref = opaque();
			const result = bridge.start(key, ref, browser);
			pending = { ref, session: actor.session };
			return result;
		},
		cancel(actor) {
			current(actor);
			cancel();
		},
		choose(actor) {
			const p = current(actor);
			bridge.pair(key, p.ref);
			p.choices = properties(p.ref);
			check(
				p.choices.length,
				"No matching property. Check the exact host and access, then reconnect.",
			);
			p.ticket = randomUUID();
			return { ticket: p.ticket, choices: structuredClone(p.choices) };
		},
		confirm(actor, { ticket, property, schedule }) {
			const p = current(actor);
			check(
				ticket && p.ticket === ticket && ["manual", "daily"].includes(schedule),
			);
			check(
				!active || active.property === property,
				"Disconnect before changing properties.",
			);
			const selected = p.choices.find((row) => row.property === property);
			check(
				selected && properties(p.ref).some((row) => row.property === property),
				"Property unavailable. Check access, then reconnect.",
			);
			const intent = searchConsoleSchema.parse({ ...selected, schedule });
			bridge.retain(key, p.ref);
			if (active?.ref) bridge.drop(key, active.ref);
			active = { ...intent, method: "guided", ref: p.ref };
			through = null;
			state = "connected";
			pending = undefined;
		},
		selfHosted(actor, property) {
			requireOwner(actor);
			check(!active && eligible(property));
			cancel();
			active = { property, method: "service_account", schedule: "manual" };
			through = null;
			state = "connected";
		},
		sync(actor) {
			requireOwner(actor);
			check(active && !active.running);
			if (active.method === "guided") {
				try {
					check(
						properties(active.ref).some(
							(row) => row.property === active.property,
						),
						"Property unavailable. Check access, then reconnect.",
					);
				} catch (error) {
					state = error.message.startsWith("Callback")
						? "unreachable"
						: "expired_or_revoked";
					throw error;
				}
			}
			google.import(active.property);
			state = "connected";
			return readProgress();
		},
		progress(actor) {
			requireOwner(actor);
			check(active?.running);
			return readProgress();
		},
		disconnect(actor) {
			requireOwner(actor);
			cancel();
			if (active?.ref) bridge.drop(key, active.ref);
			active = undefined;
			state = "disconnected";
		},
	};
}

export function laboratory() {
	let seconds = 0,
		outage = false;
	// Independent, provisioned, private installation keys. The front channel
	// cannot register a key, set a callback, see a grant or choose a destination.
	const a = opaque(),
		b = opaque();
	const google = fakeGoogle();
	const bridge = callbackService(
		google,
		new Map([
			[a, "one"],
			[b, "two"],
		]),
		() => Date.now() / 1000 + seconds,
		() => !outage,
	);
	return {
		bridge,
		google,
		first: install(a, "studio.test", bridge, google),
		second: install(b, "other.test", bridge, google),
		advance: (n) => {
			seconds += n;
		},
		offline: (value) => {
			outage = value;
		},
	};
}
