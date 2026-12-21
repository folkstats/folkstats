import { randomBytes } from "node:crypto";
import {
	type DropReason,
	MAX_EVENT_NAME_LENGTH,
	MAX_PAYLOAD_BYTES,
	MAX_PROPERTIES,
	MAX_PROPERTY_KEY_LENGTH,
	MAX_PROPERTY_VALUE_LENGTH,
	MAX_REFERRER_LENGTH,
	MAX_URL_LENGTH,
} from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import { createExcludedCounter } from "./address.js";
import { type AppOptions, createApp } from "./app.js";
import { createEventBuffer } from "./event-buffer.js";
import type { BrowserIdentify, Identifier } from "./identify.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	fakeSiteStore,
	fakeStore,
	get,
	type RawResponse,
	serveApp,
	TEST_SCRIPT,
	testOptions,
} from "./test-helpers.js";
import { createVisitorResolver } from "./visitors.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

const marker = () => `mk${randomBytes(8).toString("hex")}`;

const NEW_SITE = {
	timeZone: "UTC",
	baseCurrency: "USD",
	settings: {} as Record<string, never>,
};

async function boot(store = fakeStore(), extra: Partial<AppOptions> = {}) {
	const { logger, lines } = captureLogger();
	const sites = fakeSiteStore("extended");
	const a = await sites.create({
		...NEW_SITE,
		settings: {
			excluded_paths: ["/admin/*", "/thanks"],
			allowed_params: ["plan"],
		},
		slug: "a",
		name: "A",
		hostnames: ["a.test", "www.a.test"],
	});
	const b = await sites.create({
		...NEW_SITE,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const archived = await sites.create({
		...NEW_SITE,
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(archived.id, { archived: true });
	const excluded = createExcludedCounter(logger);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			logger,
			excluded,
			...extra,
		}),
	);
	const served = await serveApp(app, logger);
	cleanups.push(served.close);
	return { port: served.port, store, lines, sites, a, b, archived, excluded };
}

function post(
	port: number,
	body: string | Buffer,
	headers: Record<string, string> = { "content-type": "text/plain" },
	path = "/api/event",
) {
	return get(port, path, {
		method: "POST",
		headers: {
			"user-agent": BROWSER_USER_AGENT,
			...headers,
			"content-length": String(Buffer.byteLength(body)),
		},
		body: body as string,
	});
}

const pageview = (site: Site | string, over: Record<string, unknown> = {}) => ({
	site: typeof site === "string" ? site : site.siteKey,
	type: "pageview",
	url: "https://a.test/pricing",
	...over,
});
const custom = (site: Site | string, over: Record<string, unknown> = {}) => ({
	site: typeof site === "string" ? site : site.siteKey,
	type: "event",
	name: "signup",
	...over,
});

function expectEmpty202(res: RawResponse) {
	expect(res.status).toBe(202);
	expect(res.body.length).toBe(0);
}

const corsHeaders = (res: RawResponse) =>
	Object.keys(res.headers).filter((h) => h.startsWith("access-control-"));

const at = (n: number) => "x".repeat(n);
const props = (n: number) =>
	Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));

describe("POST /api/event bodies", () => {
	it("answers 202 with no body for every body, and stores exactly what is listed", async () => {
		const { port, store, a } = await boot();
		const unknownKey = `mm_${"0".repeat(32)}`;
		type Stored = { type: string; name: string | null } | null;
		const cases: [string, unknown, Record<string, string>, Stored][] = [
			["a page view", pageview(a), {}, { type: "pageview", name: null }],
			[
				"a page view as JSON",
				pageview(a),
				{ "content-type": "application/json" },
				{ type: "pageview", name: null },
			],
			[
				"a page view with a name, which is ignored",
				pageview(a, { name: "ignored" }),
				{},
				{ type: "pageview", name: null },
			],
			[
				"a page view with a referrer and properties",
				pageview(a, { referrer: "https://r.test/", properties: { p: 1 } }),
				{},
				{ type: "pageview", name: null },
			],
			["a custom event", custom(a), {}, { type: "event", name: "signup" }],
			[
				"a custom event with properties",
				custom(a, { properties: { plan: "pro", n: 2.5, ok: true } }),
				{},
				{ type: "event", name: "signup" },
			],
			[
				"a custom event with no url",
				custom(a, { url: undefined }),
				{},
				{ type: "event", name: "signup" },
			],
			[
				"unknown keys",
				pageview(a, {
					id: 5,
					extra: { deep: [1] },
					user: "x",
					usageWriteId: "12345678-1234-4012-8234-123456789012",
					latestOnly: true,
					replacesRequest: true,
				}),
				{},
				{ type: "pageview", name: null },
			],
			["an empty body", "", {}, null],
			["not JSON", "{nope", {}, null],
			["an array", [pageview(a)], {}, null],
			["null", null, {}, null],
			["a string", "pageview", {}, null],
			["no site key", { type: "pageview", url: "https://a.test/" }, {}, null],
			["a site key that is a number", pageview("1"), {}, null],
			["an unknown site key", pageview(unknownKey), {}, null],
			["an unknown type", pageview(a, { type: "click" }), {}, null],
			["a type of another case", pageview(a, { type: "PageView" }), {}, null],
			["a page view with no url", pageview(a, { url: undefined }), {}, null],
			[
				"a url that is not http",
				pageview(a, { url: "javascript:1" }),
				{},
				null,
			],
			["a custom event with no name", custom(a, { name: undefined }), {}, null],
			[
				"a name over the cap",
				custom(a, { name: at(MAX_EVENT_NAME_LENGTH + 1) }),
				{},
				null,
			],
			[
				"a url over the cap",
				pageview(a, { url: `https://a.test/${at(MAX_URL_LENGTH)}` }),
				{},
				null,
			],
			[
				"a referrer over the cap",
				pageview(a, { referrer: `https://r.test/${at(MAX_REFERRER_LENGTH)}` }),
				{},
				null,
			],
			[
				"too many properties",
				custom(a, { properties: props(MAX_PROPERTIES + 1) }),
				{},
				null,
			],
			[
				"a property key over the cap",
				custom(a, { properties: { [at(MAX_PROPERTY_KEY_LENGTH + 1)]: 1 } }),
				{},
				null,
			],
			[
				"a property value over the cap",
				custom(a, { properties: { k: at(MAX_PROPERTY_VALUE_LENGTH + 1) } }),
				{},
				null,
			],
			[
				"a property that is an object",
				custom(a, { properties: { k: { a: 1 } } }),
				{},
				null,
			],
			[
				"a property that is an array",
				custom(a, { properties: { k: [1] } }),
				{},
				null,
			],
			[
				"a property that is null",
				custom(a, { properties: { k: null } }),
				{},
				null,
			],
			[
				"a number that is not finite",
				'{"site":"S","type":"event","name":"n","properties":{"k":1e999}}'.replace(
					"S",
					a.siteKey,
				),
				{},
				null,
			],
			["properties that are a list", custom(a, { properties: [1] }), {}, null],
			[
				"a payload over the cap",
				pageview(a, { pad: at(MAX_PAYLOAD_BYTES) }),
				{},
				null,
			],
			[
				"another content type",
				pageview(a),
				{ "content-type": "application/x-www-form-urlencoded" },
				null,
			],
			["no content type", pageview(a), { "content-type": "" }, null],
			[
				"bytes that are not text",
				Buffer.from([0xff, 0xfe, 0x00, 0x7b]),
				{},
				null,
			],
		];
		const stored: Stored[] = [];
		for (const [label, body, headers, expected] of cases) {
			const before = store.events.length;
			const text =
				typeof body === "string" || Buffer.isBuffer(body)
					? body
					: JSON.stringify(body);
			const res = await post(port, text, {
				"content-type": "text/plain",
				...headers,
			});
			expect(res.status, label).toBe(202);
			expect(res.body.length, label).toBe(0);
			const added = store.events.slice(before);
			expect(added.length, label).toBe(expected === null ? 0 : 1);
			if (expected !== null) {
				const event = added[0];
				expect(event?.siteId, label).toBe(a.id);
				expect({ type: event?.type, name: event?.name }, label).toEqual(
					expected,
				);
				// Nothing but the stored fields.
				expect(Object.keys(event ?? {}).sort(), label).toEqual([
					"hasClickId",
					"hostname",
					"name",
					"params",
					"path",
					"properties",
					"receivedAt",
					"scoring",
					"session",
					"sessionId",
					"siteId",
					"type",
					"visitorId",
				]);
				// The visitor and the session are there. The address and the agent are not.
				expect(event?.visitorId, label).toHaveLength(16);
				expect(event?.session?.id, label).toBe(event?.sessionId);
				expect(JSON.stringify(event), label).not.toContain("127.0.0.1");
			}
			stored.push(expected);
		}
		expect(stored.filter((s) => s !== null)).toHaveLength(8);
	});

	it("stores a body of exactly the payload cap and drops one a byte over", async () => {
		const { port, store, a } = await boot();
		const base = JSON.stringify(pageview(a, { pad: "" }));
		const fill = (n: number) =>
			base.replace('"pad":""', `"pad":"${at(n - base.length)}"`);
		const atCap = fill(8192);
		expect(Buffer.byteLength(atCap)).toBe(8192);
		expectEmpty202(await post(port, atCap));
		expect(store.events).toHaveLength(1);
		expectEmpty202(await post(port, fill(8193)));
		expect(store.events).toHaveLength(1);
	});

	it("accepts each value at its cap", async () => {
		const { port, store, a } = await boot();
		const body = custom(a, {
			name: at(MAX_EVENT_NAME_LENGTH),
			properties: {
				...props(MAX_PROPERTIES - 2),
				[at(MAX_PROPERTY_KEY_LENGTH)]: at(MAX_PROPERTY_VALUE_LENGTH),
				last: true,
			},
		});
		expectEmpty202(await post(port, JSON.stringify(body)));
		expect(store.events).toHaveLength(1);
		expect(store.events[0]?.name).toBe(at(MAX_EVENT_NAME_LENGTH));
	});

	it("sets the time itself and ignores one in the body", async () => {
		const { port, store, a } = await boot();
		const before = Date.now();
		for (const time of [
			"2001-01-01T00:00:00Z",
			"2999-01-01T00:00:00Z",
			5,
			4e12,
		]) {
			await post(
				port,
				JSON.stringify(
					pageview(a, { time, timestamp: time, receivedAt: time, ts: time }),
				),
			);
		}
		expect(store.events).toHaveLength(4);
		for (const event of store.events) {
			const t = event.receivedAt.getTime();
			expect(t).toBeGreaterThanOrEqual(before);
			expect(t).toBeLessThanOrEqual(Date.now());
		}
	});

	it("stores nothing for the old skeleton body", async () => {
		const { port, store } = await boot();
		expectEmpty202(await post(port, '{"type":"pageview"}'));
		expect(store.events).toEqual([]);
	});

	it("keeps sites apart, also when events for both arrive at once", async () => {
		const { port, store, a, b } = await boot();
		const sends: Promise<RawResponse>[] = [];
		for (let i = 0; i < 20; i++) {
			sends.push(post(port, JSON.stringify(pageview(a))));
			sends.push(post(port, JSON.stringify(custom(b, { name: `n${i}` }))));
		}
		for (const res of await Promise.all(sends)) expectEmpty202(res);
		expect(store.events).toHaveLength(40);
		const forA = store.events.filter((e) => e.siteId === a.id);
		const forB = store.events.filter((e) => e.siteId === b.id);
		expect(forA).toHaveLength(20);
		expect(forB).toHaveLength(20);
		expect(forA.every((e) => e.type === "pageview" && e.name === null)).toBe(
			true,
		);
		expect(forB.every((e) => e.type === "event" && e.name !== null)).toBe(true);
	});

	it("accepts nothing for an archived site, and again after it is restored", async () => {
		const { port, store, sites, archived } = await boot();
		expectEmpty202(await post(port, JSON.stringify(pageview(archived))));
		expect(store.events).toEqual([]);
		await sites.update(archived.id, { archived: false });
		expectEmpty202(
			await post(
				port,
				JSON.stringify(pageview(archived, { url: "https://old.test/" })),
			),
		);
		expect(store.events).toHaveLength(1);
	});

	it("stores the host and the path, the allowed parameters and a click id flag, and no other part of the address", async () => {
		const { port, store, a } = await boot();
		const m = marker();
		expectEmpty202(
			await post(
				port,
				JSON.stringify(
					pageview(a, {
						url: `https://User:Pw${m}@A.test:8443/pricing;sid=${m}?utm_source=News&token=${m}&gclid=${m}&plan=pro#${m}`,
						referrer: `https://r.test/from?q=${m}#${m}`,
					}),
				),
			),
		);
		expect(store.events).toHaveLength(1);
		expect(store.events[0]).toMatchObject({
			hostname: "a.test",
			path: "/pricing",
			params: { utm_source: "News", plan: "pro" },
			hasClickId: true,
		});
		expect(JSON.stringify(store.events)).not.toContain(m);
	});

	it("keeps only the referrer's host, on the session, and no referrer on the event", async () => {
		const { port, store, a } = await boot();
		expectEmpty202(
			await post(
				port,
				JSON.stringify(
					pageview(a, { referrer: "https://r.test/secret-path?q=secret" }),
				),
			),
		);
		expect(JSON.stringify(store.events)).not.toContain("secret");
		expect(store.events[0]).not.toHaveProperty("referrer");
		expect(store.events[0]?.session?.source).toMatchObject({
			channel: "referral",
			source: "r.test",
			referrerHost: "r.test",
		});
	});

	it("keeps a site's extra parameter for that site only", async () => {
		const { port, store, a, b } = await boot();
		const query = "/p?plan=pro&utm_campaign=x";
		await post(
			port,
			JSON.stringify(pageview(a, { url: `https://a.test${query}` })),
		);
		await post(
			port,
			JSON.stringify(pageview(b, { url: `https://b.test${query}` })),
		);
		expect(store.events.map((e) => [e.siteId, e.params])).toEqual([
			[a.id, { plan: "pro", utm_campaign: "x" }],
			[b.id, { utm_campaign: "x" }],
		]);
	});

	it("takes the click id flag from the body, and never a value", async () => {
		const { port, store, a } = await boot();
		await post(port, JSON.stringify(pageview(a, { click_id: true })));
		await post(port, JSON.stringify(pageview(a, { click_id: false })));
		await post(port, JSON.stringify(pageview(a, { click_id: "TOKEN" })));
		expect(store.events.map((e) => e.hasClickId)).toEqual([true, false]);
	});

	it("stores no address for a custom event that has none", async () => {
		const { port, store, a } = await boot();
		await post(port, JSON.stringify(custom(a)));
		expect(store.events[0]).toMatchObject({
			hostname: null,
			path: null,
			params: {},
			hasClickId: false,
		});
	});

	it("drops an event on an excluded path, counts it, and still answers 202", async () => {
		const { port, store, a, b, excluded, lines } = await boot();
		const paths = [
			"/admin",
			"/admin/users?x=1",
			"/%61dmin/users",
			"/thanks/",
			"/x/../thanks",
			"/admin;sid=1/y",
		];
		for (const path of paths) {
			expectEmpty202(
				await post(
					port,
					JSON.stringify(pageview(a, { url: `https://a.test${path}` })),
				),
			);
		}
		expectEmpty202(
			await post(
				port,
				JSON.stringify(custom(a, { url: "https://a.test/admin/x" })),
			),
		);
		expect(store.events).toEqual([]);
		expect(excluded.count()).toBe(paths.length + 1);
		// Another site's settings are its own.
		await post(
			port,
			JSON.stringify(pageview(b, { url: "https://b.test/admin" })),
		);
		expect(store.events.map((e) => e.siteId)).toEqual([b.id]);
		expect(excluded.count()).toBe(paths.length + 1);
		// A path that is not excluded is stored.
		await post(
			port,
			JSON.stringify(pageview(a, { url: "https://a.test/administrator" })),
		);
		expect(store.events).toHaveLength(2);
		// A line says how many, with no path in it.
		const logged = lines
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.event === "event_excluded");
		expect(logged.length).toBeGreaterThan(0);
		expect(lines.join("\n")).not.toContain("admin");
		expect(lines.join("\n")).not.toContain("thanks");
	});

	it("counts nothing for an event that is dropped for another reason", async () => {
		const { port, a, archived, excluded } = await boot();
		const url = "https://a.test/admin";
		await post(port, JSON.stringify(pageview(`mm_${"0".repeat(32)}`, { url })));
		await post(port, JSON.stringify(pageview(archived, { url })));
		await post(port, "{nope");
		expect(excluded.count()).toBe(0);
		await post(port, JSON.stringify(pageview(a, { url })));
		expect(excluded.count()).toBe(1);
	});

	it("answers 202 when the body is cut short or the content length lies", async () => {
		const { port, store, a } = await boot();
		const res = await get(port, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": BROWSER_USER_AGENT,
			},
			body: JSON.stringify(pageview(a)),
		});
		expectEmpty202(res);
		expect(store.events).toHaveLength(1);
	});

	it("answers 202 before the write, and a failed write is logged by the buffer with class and code only", async () => {
		class DriverError extends Error {
			code = "57P01";
		}
		const m = marker();
		const store = fakeStore({
			failWith: new DriverError(`connection ${m} lost`),
		});
		const { logger, lines } = captureLogger();
		const buffer = createEventBuffer({ store, logger, drainDeadlineMs: 20 });
		const sites = fakeSiteStore("extended");
		const a = await sites.create({
			...NEW_SITE,
			slug: "a",
			name: "A",
			hostnames: ["a.test"],
		});
		const served = await serveApp(
			createApp(
				testOptions({
					dashboardOrigin: "http://127.0.0.1:9",
					store,
					sink: buffer,
					sites,
					logger,
				}),
			),
			logger,
		);
		cleanups.push(served.close);
		const res = await post(served.port, JSON.stringify(custom(a, { name: m })));
		expectEmpty202(res);
		// The answer came first. Nothing was written and nothing failed yet.
		expect(buffer.counters()).toMatchObject({ buffered: 1, failedFlushes: 0 });
		await buffer.flush();
		expect(buffer.counters()).toMatchObject({ buffered: 1, failedFlushes: 1 });
		const all = lines.join("\n");
		expect(all).not.toContain(m);
		const entries = lines.map((line) => JSON.parse(line));
		const failed = entries.find(
			(entry) => entry.event === "event_buffer_flush_failed",
		);
		expect(failed.error_class).toBe("DriverError");
		expect(failed.error_code).toBe("57P01");
		expect(failed.level).toBe("error");
		expect(Object.keys(failed).sort()).toEqual([
			"count",
			"error_class",
			"error_code",
			"event",
			"level",
			"time",
		]);
		const request = entries.find((entry) => entry.event === "request");
		expect(request.status).toBe(202);
		expect(request.route).toBe("/api/event");
		await buffer.drain().catch(() => {});
	});

	it("passes the validated properties to the sink and nothing else of the request", async () => {
		const { port, store, a } = await boot();
		const props = { plan: "pro", seats: 3, trial: false, 'q"uote': "a\\b $1" };
		expectEmpty202(
			await post(port, JSON.stringify(custom(a, { properties: props }))),
		);
		expect(store.events[0]?.properties).toEqual(props);
		expectEmpty202(await post(port, JSON.stringify(pageview(a))));
		expect(store.events[1]?.properties).toEqual({});
	});

	it("counts a failed site lookup once for the install and recovers on the next request (#206)", async () => {
		const m = marker();
		const notes: [string | null, DropReason][] = [];
		const { port, lines, sites, a, store } = await boot(undefined, {
			drops: { note: (id, reason) => notes.push([id, reason]) },
		});
		class DriverError extends Error {
			code = "57P01";
		}
		const lookup = sites.findBySiteKey.bind(sites);
		sites.findBySiteKey = async () => {
			sites.findBySiteKey = lookup;
			throw new DriverError(m);
		};
		expectEmpty202(await post(port, JSON.stringify(pageview(a))));
		expect(notes).toEqual([[null, "site_lookup_failed"]]);
		expect(store.events).toHaveLength(0);
		expect(lines.join("\n")).not.toContain(m);
		const failed = lines
			.map((line) => JSON.parse(line))
			.filter((entry) => entry.level === "error");
		expect(failed).toEqual([
			expect.objectContaining({
				event: "site_lookup_failed",
				error_class: "DriverError",
				error_code: "57P01",
			}),
		]);
		expectEmpty202(await post(port, JSON.stringify(pageview(a))));
		expect(store.events).toHaveLength(1);
		expect(notes).toHaveLength(1);
	});
});

describe("a known and an unknown site key", () => {
	it("cannot be told apart by status, headers or body", async () => {
		const { port, a } = await boot();
		const known = pageview(a);
		const unknown = pageview(`mm_${"f".repeat(32)}`);
		const variants: Record<string, string>[] = [
			{ "content-type": "text/plain" },
			{ "content-type": "application/json", origin: "http://a.test" },
			{ "content-type": "text/plain", origin: "http://elsewhere.test" },
		];
		for (const headers of variants) {
			const one = await post(port, JSON.stringify(known), headers);
			const two = await post(port, JSON.stringify(unknown), headers);
			const strip = (res: RawResponse) => {
				const { "x-request-id": _id, date: _date, ...rest } = res.headers;
				return { status: res.status, headers: rest, body: res.body.toString() };
			};
			expect(strip(one)).toEqual(strip(two));
			expect(one.status).toBe(202);
			expect(one.body.length).toBe(0);
		}
	});
});

describe("hostile strings", () => {
	it("never come back in an answer or reach a log line", async () => {
		const { port, lines, a } = await boot();
		const m = marker();
		const hostile = `<script>${m}</script>'"; drop table x; --`;
		const bodies = [
			custom(a, { name: hostile }),
			pageview(a, { url: `https://a.test/${m}?q=${m}#${m}` }),
			pageview(a, { referrer: `https://r.test/${m}?q=${m}#${m}` }),
			custom(a, { properties: { [hostile]: "v" } }),
			custom(a, { properties: { k: hostile } }),
			custom(a, { name: hostile, properties: { [m]: m } }),
			// Refused ones too.
			custom(a, { name: at(MAX_EVENT_NAME_LENGTH) + hostile }),
			pageview(a, { url: `javascript:${m}` }),
			{ site: m, type: m, name: m, url: m },
		];
		for (const body of bodies) {
			const res = await post(
				port,
				JSON.stringify(body),
				{
					"content-type": "text/plain",
					origin: `http://${m}.example.test`,
					referer: `http://${m}.example.test/`,
					"user-agent": m,
				},
				`/api/event?q=${m}`,
			);
			expectEmpty202(res);
			expect(res.rawHeaders.join("\n")).not.toContain(m);
		}
		expect(lines.join("\n")).not.toContain(m);
	});

	it("never come back from a preflight either", async () => {
		const { port, lines } = await boot();
		const m = marker();
		const res = await get(port, `/api/event?q=${m}`, {
			method: "OPTIONS",
			headers: {
				origin: `http://${m}.example.test`,
				"access-control-request-method": "POST",
				"access-control-request-headers": m,
			},
		});
		expect(res.rawHeaders.join("\n")).not.toContain(m);
		expect(lines.join("\n")).not.toContain(m);
	});
});

describe("CORS on POST /api/event", () => {
	const send = async (
		origin: string | undefined,
		over: { archived?: boolean; site?: "a" | "archived" } = {},
	) => {
		const ctx = await boot();
		const body = JSON.stringify(
			pageview(over.site === "archived" ? ctx.archived : ctx.a),
		);
		const res = await post(ctx.port, body, {
			"content-type": "text/plain",
			...(origin === undefined ? {} : { origin }),
		});
		return { ...ctx, res };
	};

	it("answers an origin on a site's list with the stored host name, and Vary", async () => {
		const { res } = await send("http://a.test");
		expectEmpty202(res);
		expect(res.headers["access-control-allow-origin"]).toBe("http://a.test");
		expect(res.headers.vary).toBe("Origin");
		expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
	});

	it("answers for a second host name of the site", async () => {
		const { res } = await send("https://www.a.test");
		expect(res.headers["access-control-allow-origin"]).toBe(
			"https://www.a.test",
		);
	});

	it("builds the answer from the stored host name and the parsed port and scheme", async () => {
		expect(
			(await send("https://a.test:8443")).res.headers[
				"access-control-allow-origin"
			],
		).toBe("https://a.test:8443");
		expect(
			(await send("http://A.TEST")).res.headers["access-control-allow-origin"],
		).toBe("http://a.test");
		expect(
			(await send("http://a.test.")).res.headers["access-control-allow-origin"],
		).toBe("http://a.test");
		expect(
			(await send("HTTPS://A.Test.:444")).res.headers[
				"access-control-allow-origin"
			],
		).toBe("https://a.test:444");
	});

	it("sends no CORS header for another origin, for no origin and for a bad one", async () => {
		const origins: (string | undefined)[] = [
			undefined,
			"http://evil.test",
			"http://a.test.evil.test",
			"http://evil.test/a.test",
			"http://old.test",
			"null",
			"not a url",
			"http://",
			"ftp://a.test",
			"file://a.test",
			"http://a.test/path",
			"http://user@a.test",
			"http://a.test:99999",
			"http://[::1]",
			"http://127.0.0.1",
			"http://a.test, http://b.test",
			"*",
			"",
		];
		for (const origin of origins) {
			const { res } = await send(origin);
			expectEmpty202(res);
			expect(corsHeaders(res), String(origin)).toEqual([]);
			expect(res.headers.vary, String(origin)).toBeUndefined();
		}
	});

	it("never repeats a hostile origin in any header", async () => {
		const m = marker();
		for (const origin of [
			`http://a.test<script>${m}</script>`,
			`http://a.test%0d%0aX-Injected: ${m}`,
			`http://${m}.test"><img src=x onerror=${m}>`,
			`javascript:${m}`,
		]) {
			const { res } = await send(origin);
			expectEmpty202(res);
			expect(res.rawHeaders.join("\n"), origin).not.toContain(m);
			expect(res.headers["x-injected"]).toBeUndefined();
			expect(corsHeaders(res), origin).toEqual([]);
		}
	});

	it("sends no CORS header for the host of an archived site, and stores nothing for it", async () => {
		const { res, store } = await send("http://old.test", { site: "archived" });
		expectEmpty202(res);
		expect(corsHeaders(res)).toEqual([]);
		expect(store.events).toEqual([]);
	});

	it("still stores a beacon from an origin that gets no CORS answer", async () => {
		const { res, store } = await send("http://evil.test");
		expectEmpty202(res);
		expect(corsHeaders(res)).toEqual([]);
		expect(store.events).toHaveLength(1);
	});

	it("does not let the answer depend on the site key in the body", async () => {
		const { port } = await boot();
		const res = await post(port, "garbage", {
			"content-type": "text/plain",
			origin: "http://b.test",
		});
		expect(res.headers["access-control-allow-origin"]).toBe("http://b.test");
	});
});

describe("OPTIONS /api/event", () => {
	const preflight = async (origin: string | undefined) => {
		const { port, store } = await boot();
		const res = await get(port, "/api/event", {
			method: "OPTIONS",
			headers: {
				...(origin === undefined ? {} : { origin }),
				"access-control-request-method": "POST",
				"access-control-request-headers": "content-type",
			},
		});
		return { res, store };
	};

	it("answers an origin on a site's list, and allows POST and content-type", async () => {
		const { res, store } = await preflight("http://a.test");
		expect(res.status).toBe(204);
		expect(res.body.length).toBe(0);
		expect(res.headers["access-control-allow-origin"]).toBe("http://a.test");
		expect(res.headers["access-control-allow-methods"]).toBe("POST");
		expect(res.headers["access-control-allow-headers"]).toBe("content-type");
		expect(res.headers["access-control-max-age"]).toBe("600");
		expect(res.headers.vary).toBe("Origin");
		expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
		expect(store.events).toEqual([]);
	});

	it("answers an origin that differs by case, a trailing dot or a port", async () => {
		expect(
			(await preflight("http://A.test.")).res.headers[
				"access-control-allow-origin"
			],
		).toBe("http://a.test");
		expect(
			(await preflight("https://www.a.test:8443")).res.headers[
				"access-control-allow-origin"
			],
		).toBe("https://www.a.test:8443");
	});

	it("answers 204 with no CORS header for any other origin", async () => {
		for (const origin of [
			undefined,
			"http://evil.test",
			"http://old.test",
			"null",
			"http://a.test/x",
			"http://a.test<b>",
		]) {
			const { res } = await preflight(origin);
			expect(res.status, String(origin)).toBe(204);
			expect(res.body.length).toBe(0);
			expect(corsHeaders(res), String(origin)).toEqual([]);
		}
	});
});

describe("GET /script.js", () => {
	it("serves the script as JavaScript with nosniff", async () => {
		const { port } = await boot();
		const res = await get(port, "/script.js");
		expect(res.status).toBe(200);
		expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.body.toString()).toBe(TEST_SCRIPT);
		expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("does not answer a query string with anything but the script", async () => {
		const { port } = await boot();
		const m = marker();
		const res = await get(port, `/script.js?v=${m}`);
		expect(res.body.toString()).toBe(TEST_SCRIPT);
		expect(res.rawHeaders.join("\n")).not.toContain(m);
	});
});

describe("a test event (#38)", () => {
	function marksOf() {
		const added: { siteId: string; at: Date }[] = [];
		return {
			added,
			add: (siteId: string, at: Date) => added.push({ siteId, at }),
		};
	}

	it("is answered 202 like any event, and is kept out of the store, the sessions and the salts", async () => {
		const marks = marksOf();
		const store = fakeStore();
		const { port, a } = await boot(store, { testMarks: marks });
		for (const body of [
			pageview(a, { test: true }),
			custom(a, { test: true }),
		]) {
			expectEmpty202(await post(port, JSON.stringify(body)));
		}
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(store.events).toHaveLength(0);
		expect(store.sessions.size).toBe(0);
		expect(store.salts.size).toBe(0);
		expect(store.reads).toEqual({
			findOpenSession: 0,
			findSalt: 0,
			getOrCreateSalt: 0,
			deleteSaltsBefore: 0,
		});
		expect(marks.added).toHaveLength(2);
		expect(marks.added[0]?.siteId).toBe(a.id);
	});

	it("passes every check a real event passes, and leaves no mark when one fails", async () => {
		const marks = marksOf();
		const store = fakeStore();
		const { port, a, archived } = await boot(store, { testMarks: marks });
		const unknownKey = `mm_${"0".repeat(32)}`;
		for (const [label, body] of [
			["an unknown site key", pageview(unknownKey, { test: true })],
			["an archived site", pageview(archived, { test: true })],
			[
				"a url that is not http",
				pageview(a, { test: true, url: "ftp://a.test/" }),
			],
			["a name over the cap", custom(a, { test: true, name: at(121) })],
			[
				"too many properties",
				pageview(a, { test: true, properties: props(31) }),
			],
			[
				"a path the site excludes",
				pageview(a, { test: true, url: "https://a.test/admin/x" }),
			],
			["a test that is not a boolean", pageview(a, { test: "yes" })],
		] as [string, unknown][]) {
			expectEmpty202(await post(port, JSON.stringify(body)));
			expect(marks.added, label).toHaveLength(0);
		}
		expectEmpty202(await post(port, "x".repeat(MAX_PAYLOAD_BYTES + 1)));
		expect(marks.added).toHaveLength(0);
		expect(store.events).toHaveLength(0);
	});

	it("treats test false as a real event", async () => {
		const marks = marksOf();
		const store = fakeStore();
		const { port, a } = await boot(store, { testMarks: marks });
		expectEmpty202(
			await post(port, JSON.stringify(pageview(a, { test: false }))),
		);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(store.events).toHaveLength(1);
		expect(marks.added).toHaveLength(0);
	});

	it("still answers 202 when the mark cannot be noted", async () => {
		const { port, a } = await boot(fakeStore(), {
			testMarks: {
				add() {
					throw new Error("broken");
				},
			},
		});
		expectEmpty202(
			await post(port, JSON.stringify(pageview(a, { test: true }))),
		);
	});
});

describe("the reset mark (#79)", () => {
	it("ends the visitor's open session, and the marked event starts a new one", async () => {
		const { port, store, a } = await boot();
		await post(port, JSON.stringify(pageview(a)));
		await post(port, JSON.stringify(pageview(a)));
		await post(port, JSON.stringify(custom(a, { reset: true })));
		await post(port, JSON.stringify(pageview(a)));
		expect(store.events).toHaveLength(4);
		const ids = store.events.map((event) => event.sessionId);
		expect(ids[0]).toBe(ids[1]);
		expect(ids[2]).not.toBe(ids[1]);
		expect(ids[3]).toBe(ids[2]);
		// One visitor all along. The mark splits the session and nothing else.
		const visitors = new Set(
			store.events.map((event) => event.visitorId?.toString("hex")),
		);
		expect(visitors.size).toBe(1);
	});

	it("is read and dropped, and never reaches the store", async () => {
		const { port, store, a } = await boot();
		await post(port, JSON.stringify(pageview(a, { reset: true })));
		await post(port, JSON.stringify(pageview(a, { reset: false })));
		expect(store.events).toHaveLength(2);
		expect(store.events[0]?.sessionId).toBe(store.events[1]?.sessionId);
		for (const event of store.events) {
			expect(JSON.stringify(event)).not.toContain("reset");
		}
	});
});

/** A proof by its shape, made at run time. Whether it checks is the identifier's to say. */
const SHAPED_PROOF = `v1.1765270000.${"A".repeat(43)}`;

describe("an identify from the browser (#83)", () => {
	function recorder() {
		const calls: BrowserIdentify[] = [];
		const identifier: Identifier = {
			fromBrowser: async (input) => {
				calls.push(input);
				return "linked";
			},
			fromPayment: async () => "linked" as const,
			fromBackend: async () => "linked",
			counters: () => {
				throw new Error("not used");
			},
		};
		return { calls, identifier };
	}
	const identify = (
		site: Site | string,
		over: Record<string, unknown> = {},
	) => ({
		site: typeof site === "string" ? site : site.siteKey,
		type: "identify",
		user_id: "acct_1",
		proof: SHAPED_PROOF,
		...over,
	});

	it("is handed over with its site, user id, proof and the request, answered 202 with an empty body, and never stored as an event", async () => {
		const { calls, identifier } = recorder();
		const visitors = createVisitorResolver({ store: fakeStore() });
		const { port, store, a } = await boot(undefined, { identifier, visitors });
		const res = await post(port, JSON.stringify(identify(a)), {
			"content-type": "text/plain",
			"user-agent": "Browser/1",
		});
		expectEmpty202(res);
		expect(calls).toHaveLength(1);
		const call = calls[0] as BrowserIdentify;
		expect(call.site.id).toBe(a.id);
		expect(call.userId).toBe("acct_1");
		expect(call.proof).toBe(SHAPED_PROOF);
		expect(call.client.headers.get("user-agent")).toBe("Browser/1");
		expect(call.client.socketAddress).toBeTypeOf("string");
		expect(store.events).toEqual([]);
		// No visitor and no session was made for it.
		expect(visitors.openSessions()).toBe(0);
	});

	it("is counted without a proof, or with text that is not one by its shape, and never handed over (the review of #66)", async () => {
		const { calls, identifier } = recorder();
		const notes: [string | null, string][] = [];
		const { port, a } = await boot(undefined, {
			identifier,
			drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
		});
		const { proof: _proof, ...unsigned } = identify(a);
		expectEmpty202(await post(port, JSON.stringify(unsigned)));
		expectEmpty202(
			await post(port, JSON.stringify(identify(a, { proof: "v1.1.abc" }))),
		);
		expect(calls).toEqual([]);
		expect(notes).toEqual([
			[a.id, "identify_unsigned"],
			[a.id, "identify_bad_proof"],
		]);
	});

	it("goes nowhere for an unknown site key, an archived site, a test mark or a user id that cannot be stored", async () => {
		const { calls, identifier } = recorder();
		const { port, store, a, archived } = await boot(undefined, { identifier });
		for (const body of [
			identify("mm_unknown"),
			identify(archived),
			identify(a, { user_id: "" }),
			identify(a, { user_id: "a\u0000" }),
			identify(a, { proof: "p".repeat(129) }),
		]) {
			expectEmpty202(await post(port, JSON.stringify(body)));
		}
		expect(calls).toEqual([]);
		expect(store.events).toEqual([]);
	});

	it("answers 202 with an empty body when the identify fails inside", async () => {
		const { lines, port, a } = await boot(undefined, {
			identifier: {
				fromBrowser: async () => {
					throw new Error(`boom ${"secret-ish"}`);
				},
				fromPayment: async () => "linked" as const,
				fromBackend: async () => "linked",
				counters: () => {
					throw new Error("not used");
				},
			},
		});
		expectEmpty202(await post(port, JSON.stringify(identify(a))));
		expect(lines.join("\n")).not.toContain("secret-ish");
		expect(lines.join("\n")).not.toContain("acct_1");
	});
});

describe("the traits of a browser identify (#178)", () => {
	const withOutcome = (
		outcome: Awaited<ReturnType<Identifier["fromBrowser"]>>,
	): Identifier => ({
		fromBrowser: async () => outcome,
		fromPayment: async () => "linked" as const,
		fromBackend: async () => "linked",
		counters: () => {
			throw new Error("not used");
		},
	});
	const identify = (site: Site, traits: Record<string, unknown>) => ({
		site: site.siteKey,
		type: "identify",
		user_id: "acct_1",
		proof: SHAPED_PROOF,
		traits,
	});

	async function setup(
		outcome: Awaited<ReturnType<Identifier["fromBrowser"]>>,
	) {
		const notes: [string | null, string][] = [];
		const t = await boot(undefined, {
			identifier: withOutcome(outcome),
			drops: { note: (siteId, reason) => notes.push([siteId, reason]) },
		});
		await t.sites.update(t.a.id, {
			settings: { trait_keys: ["plan", "contact"] },
		});
		return { ...t, notes };
	}

	it("count the reserved trait while keeping allowed traits on a linked browser identify (#242)", async () => {
		const t = await setup("linked");
		expectEmpty202(
			await post(
				t.port,
				JSON.stringify(identify(t.a, { plan: "pro", ["__proto__"]: false })),
			),
		);
		expect(t.notes).toEqual([[t.a.id, "trait_not_allowed"]]);
		expect(t.store.traitWrites[0]?.traits).toEqual([
			{ key: "plan", value: "pro" },
		]);
	});

	it("are stored as written by the browser when the identify links the session, and the dropped ones are counted", async () => {
		for (const outcome of ["linked", "already_linked"] as const) {
			const t = await setup(outcome);
			expectEmpty202(
				await post(
					t.port,
					JSON.stringify(
						identify(t.a, {
							plan: "pro",
							contact: "ada@example.com",
							stray: true,
						}),
					),
				),
			);
			expect(t.store.traitWrites, outcome).toHaveLength(1);
			expect(t.store.traitWrites[0], outcome).toMatchObject({
				siteId: t.a.id,
				userId: "acct_1",
				traits: [{ key: "plan", value: "pro" }],
				source: "browser",
			});
			expect(t.notes, outcome).toEqual([
				[t.a.id, "trait_not_allowed"],
				[t.a.id, "trait_email"],
			]);
		}
	});

	it("are neither stored nor judged when the identify links nothing", async () => {
		for (const outcome of [
			"shared",
			"no_session",
			"session_ended",
			"session_not_stored",
			"shared_visitor",
			"invalid_user_id",
			"bad_proof",
			"expired",
			"ahead",
			"no_secret",
		] as const) {
			const t = await setup(outcome);
			expectEmpty202(
				await post(
					t.port,
					JSON.stringify(identify(t.a, { plan: "pro", stray: true })),
				),
			);
			expect(t.store.traitWrites, outcome).toEqual([]);
			expect(
				t.notes.filter(([, reason]) => reason.startsWith("trait_")),
				outcome,
			).toEqual([]);
		}
	});

	it("are not looked at for an identify without a proof", async () => {
		const t = await setup("linked");
		const { proof: _proof, ...unsigned } = identify(t.a, { plan: "pro" });
		expectEmpty202(await post(t.port, JSON.stringify(unsigned)));
		expect(t.store.traitWrites).toEqual([]);
		expect(t.notes).toEqual([[t.a.id, "identify_unsigned"]]);
	});

	it("of the wrong shape drop the whole identify as an invalid event", async () => {
		const t = await setup("linked");
		expectEmpty202(
			await post(
				t.port,
				JSON.stringify(identify(t.a, { plan: { nested: "pro" } })),
			),
		);
		expect(t.store.traitWrites).toEqual([]);
		expect(t.notes).toEqual([[t.a.id, "invalid_event"]]);
	});
});
