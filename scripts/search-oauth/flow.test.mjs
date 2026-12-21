import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { laboratory } from "./flow.mjs";

const prefix = "https://studio.test/docs/";
const domain = "sc-domain:studio.test";
const request = (ticket, property = prefix) => ({
	ticket,
	property,
	schedule: "manual",
});
function pending(lab, app = lab.first) {
	const browser = randomUUID();
	const authorization = app.start(app.owner, browser);
	const response = lab.google.approve(authorization);
	return { browser, authorization, response };
}
function ready(lab, app = lab.first) {
	const { browser, response } = pending(lab, app);
	lab.bridge.callback(browser, response);
	return app.choose(app.owner);
}
function connect(lab) {
	const { first } = lab;
	const { ticket } = ready(lab);
	first.confirm(first.owner, request(ticket));
}
it("offers only readable properties for the initiating installation and requires explicit approval before imports", () => {
	const lab = laboratory(),
		{ first, second, google } = lab;
	const { ticket, choices } = ready(lab);
	expect(choices.map((c) => c.property)).toEqual([prefix, domain]);
	expect(google.imports).toHaveLength(0);
	expect(first.status().state).toBe("disconnected");
	first.confirm(first.owner, request(ticket));
	expect(first.status()).toMatchObject({
		state: "connected",
		property: prefix,
		schedule: "manual",
	});
	expect(google.imports).toHaveLength(0);
	expect(() => first.confirm(first.owner, request(ticket))).toThrow();
	expect(first.sync(first.owner)).toMatchObject({
		completed: 7,
		through: "2026-12-03",
	});
	expect(google.imports).toEqual([prefix]);
	expect(second.status().state).toBe("disconnected");
	expect(Object.keys(first.status()).sort()).toEqual([
		"method",
		"property",
		"schedule",
		"state",
		"through",
	]);
	expect(JSON.stringify(lab.bridge)).toBe("{}");
});
it("binds browser, installation, owner session, site, callback and verifier without a return URL", () => {
	const lab = laboratory(),
		{ first, second, bridge } = lab;
	expect(() => first.start(first.key, randomUUID())).toThrow();
	expect(() => bridge.start({}, randomUUID(), randomUUID())).toThrow();
	const { browser, response, authorization } = pending(lab);
	expect(authorization).toMatchObject({
		scope: "https://www.googleapis.com/auth/webmasters.readonly",
		code_challenge_method: "S256",
		access_type: "offline",
		include_granted_scopes: false,
		redirect_uri: "https://callback.invalid/complete",
	});
	expect(() =>
		bridge.callback(browser, {
			...response,
			returnTo: "https://outside.invalid/",
		}),
	).toThrow();
	expect(() => bridge.callback(randomUUID(), response)).toThrow();
	expect(() =>
		bridge.callback(browser, { ...response, state: randomUUID() }),
	).toThrow();
	bridge.callback(browser, response);
	expect(() => bridge.callback(browser, response)).toThrow();
	expect(() =>
		bridge.callback(browser, lab.google.approve(authorization)),
	).toThrow();
	for (const actor of [
		first.key,
		second.owner,
		first.anotherSession,
		first.anotherSite,
	])
		expect(() => first.choose(actor)).toThrow();
	const { ticket } = first.choose(first.owner);
	expect(() => first.choose(first.owner)).toThrow();
	expect(() => first.confirm(first.anotherSession, request(ticket))).toThrow();
	expect(() => second.confirm(second.owner, request(ticket))).toThrow();
	expect(() =>
		first.confirm(first.owner, request(ticket, "https://outside.invalid/")),
	).toThrow();
	expect(() =>
		first.confirm(first.owner, { ticket, property: prefix }),
	).toThrow();
	const fresh = pending(lab);
	const swapped = lab.google.approve({
		...fresh.authorization,
		code_challenge: "wrong",
	});
	expect(() => bridge.callback(fresh.browser, swapped)).toThrow();
	expect(() => first.choose(first.owner)).toThrow();
});
it("protects the old connection on denial, stale requests, missing offline access and intermediary outage", () => {
	const lab = laboratory(),
		{ first, bridge, google } = lab;
	connect(lab);
	const saved = first.status();
	const a = pending(lab);
	first.cancel(first.owner);
	expect(() => bridge.callback(a.browser, a.response)).toThrow();
	const b = pending(lab);
	lab.advance(301);
	expect(() => bridge.callback(b.browser, b.response)).toThrow();
	const c = pending(lab);
	expect(() =>
		bridge.callback(c.browser, {
			state: c.response.state,
			error: "access_denied",
		}),
	).toThrow();
	expect(() => first.choose(first.owner)).toThrow();
	expect(() => bridge.callback(c.browser, c.response)).toThrow();
	google.missingRefresh = true;
	expect(() => ready(lab)).toThrow("Offline read access unavailable");
	google.missingRefresh = false;
	google.extraScope = true;
	expect(() => ready(lab)).toThrow("Offline read access unavailable");
	google.extraScope = false;
	const { ticket } = ready(lab);
	lab.advance(301);
	expect(() => first.confirm(first.owner, request(ticket))).toThrow();
	lab.offline(true);
	expect(() => first.start(first.owner, randomUUID())).toThrow();
	expect(() => first.sync(first.owner)).toThrow();
	expect(first.status()).toMatchObject({
		state: "unreachable",
		property: prefix,
	});
	lab.offline(false);
	first.sync(first.owner);
	expect(first.status().property).toBe(saved.property);
	google.revoked = true;
	expect(() => first.sync(first.owner)).toThrow();
	expect(first.status().state).toBe("expired_or_revoked");
	first.disconnect(first.owner);
	expect(first.status().state).toBe("disconnected");
	expect(first.status().through).toBe("2026-12-03");
});
it("rechecks overlapping host and property grants before switching and leaves the independent path usable", () => {
	const lab = laboratory(),
		{ first, google } = lab;
	const { ticket } = ready(lab);
	first.otherHosts.add("shop.studio.test");
	expect(() => first.confirm(first.owner, request(ticket, domain))).toThrow();
	first.taken.add(prefix);
	expect(() => ready(lab)).toThrow();
	first.taken.clear();
	const next = ready(lab);
	google.properties = [];
	expect(() => first.confirm(first.owner, request(next.ticket))).toThrow();
	first.selfHosted(first.owner, prefix);
	expect(() => first.confirm(first.owner, request(next.ticket))).toThrow();
	expect(() => first.start(first.owner, randomUUID())).toThrow();
	lab.offline(true);
	expect(first.sync(first.owner).completed).toBe(7);
	expect(first.status().method).toBe("service_account");
});

it("keeps simultaneous installations and browser approvals apart", () => {
	const lab = laboratory(),
		{ first, second, bridge } = lab;
	const a = pending(lab),
		b = pending(lab, second);
	expect(() => bridge.callback(a.browser, b.response)).toThrow();
	expect(() =>
		bridge.callback(a.browser, { ...a.response, code: b.response.code }),
	).toThrow();
	expect(() => first.choose(first.owner)).toThrow();
	const secondChoice = ready(lab, second);
	expect(secondChoice.choices.map((c) => c.property)).toEqual([
		"https://other.test/",
	]);
	second.confirm(second.owner, {
		ticket: secondChoice.ticket,
		property: "https://other.test/",
		schedule: "daily",
	});
	expect(second.status().schedule).toBe("daily");
	connect(lab);
	first.disconnect(first.owner);
	expect(second.sync(second.owner).completed).toBe(7);
	expect(lab.google.imports).toEqual(["https://other.test/"]);
	expect(lab.google.revoked).toBe(false);
});

it("reports progress for one import and isolates freshness when properties change", () => {
	const lab = laboratory(),
		{ first, google } = lab;
	connect(lab);
	google.processing = true;
	expect(first.sync(first.owner)).toEqual({ completed: 0, through: null });
	expect(() => first.progress(first.key)).toThrow();
	expect(() => first.sync(first.owner)).toThrow();
	google.processing = false;
	expect(first.progress(first.owner).completed).toBe(7);
	expect(google.imports).toEqual([prefix]);
	expect(() => first.progress(first.owner)).toThrow();
	const attempt = ready(lab);
	expect(attempt.choices.map((row) => row.property)).toEqual([prefix]);
	expect(() =>
		first.confirm(first.owner, request(attempt.ticket, domain)),
	).toThrow(/Disconnect/);
	expect(first.status().through).toBe("2026-12-03");
	first.disconnect(first.owner);
	const { ticket } = ready(lab);
	first.confirm(first.owner, request(ticket, domain));
	expect(first.status().through).toBeNull();
});

it("rejects a stale ticket, a property added after pairing and a forged session", () => {
	const lab = laboratory(),
		{ first, google } = lab;
	expect(() => first.start({ ...first.owner }, randomUUID())).toThrow();
	const previous = ready(lab);
	const current = ready(lab);
	expect(() => first.confirm(first.owner, request(previous.ticket))).toThrow();
	const later = "https://studio.test/new/";
	google.properties.push([later, "siteOwner"]);
	expect(() =>
		first.confirm(first.owner, request(current.ticket, later)),
	).toThrow();
	first.confirm(first.owner, request(current.ticket));
	expect(() => first.disconnect(first.key)).toThrow();
	expect(() => first.selfHosted(first.owner, prefix)).toThrow();
	google.properties = [];
	expect(() => first.sync(first.owner)).toThrow();
	expect(google.imports).toHaveLength(0);
});

it("lets only an owner abandon a pending grant and rejects a replacement callback after disconnect", () => {
	const lab = laboratory(),
		{ first, bridge } = lab;
	const { browser, response } = pending(lab);
	expect(() => first.cancel(first.anotherSession)).toThrow();
	first.disconnect(first.owner);
	expect(() => bridge.callback(browser, response)).toThrow();
	expect(() => first.sync(first.owner)).toThrow();
	const approved = ready(lab);
	first.cancel(first.owner);
	expect(() => first.confirm(first.owner, request(approved.ticket))).toThrow();
	expect(() => first.selfHosted(first.key, prefix)).toThrow();
	expect(() =>
		first.selfHosted(first.owner, "https://outside.invalid/"),
	).toThrow();
});
