import { connect } from "node:net";
import { type DropReason, normalizeTrackingPlan } from "@folkstats/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AppOptions, createApp } from "./app.js";
import type { DropSink } from "./drops.js";
import { createEventBuffer } from "./event-buffer.js";
import type { Identifier } from "./identify.js";
import { ingest, readCappedBody, type TrackingPlans } from "./ingest.js";
import { createIngestLimiter, INGEST_LIMITS } from "./ingest-limits.js";
import type { Site } from "./store/site-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	get,
	type RawResponse,
	requestFromPeer,
	serveApp,
	testOptions,
} from "./test-helpers.js";
import { createTrackingPlans } from "./tracking-plans.js";
import { createVisitorResolver } from "./visitors.js";

/**
 * Every drop of `POST /api/event` has a reason and is counted (#66), and the
 * answer is the same 202 with an empty body whatever the reason. Each limit
 * is driven past here, through the real app.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

function recorder(): DropSink & { notes: [string | null, DropReason][] } {
	const notes: [string | null, DropReason][] = [];
	return { notes, note: (siteId, reason) => notes.push([siteId, reason]) };
}

const NEW_SITE = {
	timeZone: "UTC",
	baseCurrency: "USD",
};

async function setup(extra: Partial<AppOptions> = {}) {
	const { logger, lines } = captureLogger();
	const sites = fakeSiteStore("extended");
	const a = await sites.create({
		...NEW_SITE,
		settings: { excluded_paths: ["/admin/*"] },
		slug: "a",
		name: "A",
		hostnames: ["a.test", "www.a.test"],
	});
	const b = await sites.create({
		...NEW_SITE,
		settings: {},
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const archived = await sites.create({
		...NEW_SITE,
		settings: {},
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(archived.id, { archived: true });
	const store = fakeStore();
	const drops = recorder();
	// Every lookup of a site key is counted, so a test can see what a flood costs.
	let lookups = 0;
	const counted: typeof sites = {
		...sites,
		findBySiteKey: (key) => {
			lookups++;
			return sites.findBySiteKey(key);
		},
	};
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites: counted,
			logger,
			drops,
			...extra,
		}),
	);
	return {
		app,
		store,
		sites,
		a,
		b,
		archived,
		drops,
		lines,
		lookups: () => lookups,
	};
}

async function boot(extra: Partial<AppOptions> = {}) {
	const made = await setup(extra);
	const served = await serveApp(made.app, captureLogger().logger);
	cleanups.push(served.close);
	return { ...made, port: served.port };
}

function post(
	port: number,
	body: string,
	headers: Record<string, string> = { "content-type": "text/plain" },
) {
	return get(port, "/api/event", {
		method: "POST",
		headers: {
			"user-agent": BROWSER_USER_AGENT,
			...headers,
			"content-length": String(Buffer.byteLength(body)),
		},
		body,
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

/** A response from the in-process app. */
async function expectEmpty202Response(res: Response) {
	expect(res.status).toBe(202);
	expect(await res.text()).toBe("");
}

describe("the drop reasons of a body (#66)", () => {
	it("counts each refused body by its reason, for the install, and answers 202 with an empty body", async () => {
		const { port, drops, store } = await boot();
		const cases: [string, string, Record<string, string>, DropReason][] = [
			[
				"over the cap",
				JSON.stringify({ x: "y".repeat(9000) }),
				{ "content-type": "text/plain" },
				"body_too_large",
			],
			[
				"a form",
				"a=b",
				{ "content-type": "application/x-www-form-urlencoded" },
				"bad_content_type",
			],
			["not JSON", "{nope", { "content-type": "text/plain" }, "not_json"],
			[
				"JSON that is not an event",
				JSON.stringify({ type: "pageview" }),
				{ "content-type": "text/plain" },
				"invalid_event",
			],
		];
		for (const [label, body, headers, reason] of cases) {
			drops.notes.length = 0;
			expectEmpty202(await post(port, body, headers));
			expect(drops.notes, label).toEqual([[null, reason]]);
		}
		expect(store.events).toEqual([]);
	});

	it("names the field that failed the schema, and counts it for the site the body names", async () => {
		const { port, drops, a } = await boot();
		const cases: [Record<string, unknown>, DropReason][] = [
			[custom(a, { automation: ["webdriver", "unapproved"] }), "invalid_event"],
			[custom(a, { automation: ["webdriver", "webdriver"] }), "invalid_event"],
			[custom(a, { automation: "headless" }), "invalid_event"],
			[custom(a, { name: "n".repeat(121) }), "name_too_long"],
			[custom(a, { name: "a\u0007b" }), "name_invalid"],
			[
				custom(a, {
					properties: Object.fromEntries(
						Array.from({ length: 31 }, (_, i) => [`k${i}`, i]),
					),
				}),
				"too_many_properties",
			],
			[
				custom(a, { properties: { ["k".repeat(65)]: 1 } }),
				"property_key_too_long",
			],
			[
				custom(a, { properties: { k: "v".repeat(501) } }),
				"property_value_too_long",
			],
		];
		for (const [body, reason] of cases) {
			drops.notes.length = 0;
			expectEmpty202(await post(port, JSON.stringify(body)));
			// Counted for the site the body names, so its owner sees what their
			// own tracker or backend sends wrong.
			expect(drops.notes, reason).toEqual([[a.id, reason]]);
		}
		// For the install when the key is unknown, or not even a key.
		drops.notes.length = 0;
		await post(port, JSON.stringify(custom("mm_unknown", { name: "" })));
		await post(port, JSON.stringify({ ...custom(a, { name: "" }), site: 7 }));
		expect(drops.notes).toEqual([
			[null, "name_invalid"],
			[null, "name_invalid"],
		]);
	});

	it("counts a body over the cap that declares no length, read in chunks, and closes the connection without waiting for the rest", async () => {
		const { port, drops, store } = await boot();
		const chunk = "x".repeat(2000);
		const text = await new Promise<string>((resolve, reject) => {
			const socket = connect(port, "127.0.0.1");
			let answer = "";
			socket.setEncoding("utf8");
			socket.on("data", (part: string) => {
				answer += part;
			});
			socket.on("error", reject);
			socket.on("close", () => resolve(answer));
			const head = [
				"POST /api/event HTTP/1.1",
				"Host: 127.0.0.1",
				"Content-Type: text/plain",
				"Transfer-Encoding: chunked",
				"",
				"",
			].join("\r\n");
			// Five chunks of 2000 bytes, 10,000 bytes in all, over the cap of
			// 8192, and then the body is left open.
			const chunks = Array.from(
				{ length: 5 },
				() => `${(2000).toString(16)}\r\n${chunk}\r\n`,
			).join("");
			socket.write(`${head}${chunks}`);
		});
		expect(text).toMatch(/^HTTP\/1\.1 202 /);
		expect(text).toMatch(/\r\nconnection: close\r\n/i);
		// The server closed it. The sender never ended the body.
		expect(drops.notes).toEqual([[null, "body_too_large"]]);
		expect(store.events).toEqual([]);
	});

	it("cancels the stalled reader at its configured limit", async () => {
		// The socket case below checks the drop and response. Check the
		// boundary here without counting request or teardown latency.
		const cancel = vi.fn();
		const request = new Request("http://127.0.0.1/api/event", {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: new ReadableStream<Uint8Array>({ cancel }),
			duplex: "half",
		} as RequestInit);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const result = readCappedBody(request, 8192, 300);
			await vi.advanceTimersByTimeAsync(299);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(cancel).toHaveBeenCalledOnce();
			await expect(result).resolves.toBe("body_too_slow");
		} finally {
			vi.useRealTimers();
		}
	});

	it("cuts off a body that stalls, counts it, and closes the connection", async () => {
		const { port, drops, store, a } = await boot({ bodyTimeLimitMs: 300 });
		const body = JSON.stringify(pageview(a));
		const text = await new Promise<string>((resolve, reject) => {
			const socket = connect(port, "127.0.0.1");
			let text = "";
			socket.setEncoding("utf8");
			socket.on("data", (part: string) => {
				text += part;
			});
			socket.on("error", reject);
			socket.on("close", () => resolve(text));
			// The headers and half of the body, and then nothing.
			socket.write(
				[
					"POST /api/event HTTP/1.1",
					"Host: 127.0.0.1",
					"Content-Type: text/plain",
					`Content-Length: ${body.length}`,
					"",
					body.slice(0, 10),
				].join("\r\n"),
			);
		});
		expect(text).toMatch(/^HTTP\/1\.1 202 /);
		expect(text).toMatch(/\r\nconnection: close\r\n/i);
		// An empty body, sent with a length of 0 or as one empty chunk.
		const sent = text.slice(text.indexOf("\r\n\r\n") + 4);
		expect(["", "0\r\n\r\n"]).toContain(sent);
		expect(drops.notes).toEqual([[null, "body_too_slow"]]);
		expect(store.events).toEqual([]);
	});
});

describe("the drop reasons of a site (#66)", () => {
	it("counts an unknown key for the install and an archived site for the site", async () => {
		const { port, drops, archived } = await boot();
		expectEmpty202(await post(port, JSON.stringify(pageview("mm_unknown"))));
		expectEmpty202(
			await post(
				port,
				JSON.stringify(pageview(archived, { url: "https://old.test/" })),
			),
		);
		expect(drops.notes).toEqual([
			[null, "unknown_site"],
			[archived.id, "archived_site"],
		]);
	});
});

describe("the host name check (#66)", () => {
	it("drops and counts an event whose page is on a host that is not on the site's list", async () => {
		const { port, drops, store, a, b } = await boot();
		for (const url of [
			"https://b.test/pricing",
			"https://evil.test/",
			"https://sub.a.test/",
			"http://localhost:3000/",
			"https://a.test.evil.test/",
		]) {
			drops.notes.length = 0;
			expectEmpty202(await post(port, JSON.stringify(pageview(a, { url }))));
			expect(drops.notes, url).toEqual([[a.id, "hostname_not_allowed"]]);
		}
		expect(store.events).toEqual([]);
		// The same host is fine for the site that lists it.
		expectEmpty202(
			await post(
				port,
				JSON.stringify(pageview(b, { url: "https://b.test/pricing" })),
			),
		);
		expect(store.events.map((event) => event.siteId)).toEqual([b.id]);
	});

	it("accepts every host name on the list, in any case, with a port or a trailing dot", async () => {
		const { port, drops, store, a } = await boot();
		for (const url of [
			"https://a.test/",
			"https://www.a.test/",
			"https://A.TEST/x",
			"https://a.test:8443/x",
			"http://a.test./x",
		]) {
			expectEmpty202(await post(port, JSON.stringify(pageview(a, { url }))));
		}
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(5);
	});

	it("lets a custom event with no page address through, as nothing is there to compare", async () => {
		const { port, drops, store, a } = await boot();
		expectEmpty202(await post(port, JSON.stringify(custom(a))));
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(1);
	});

	it("checks a test event too, which then leaves no mark", async () => {
		const marks: string[] = [];
		const { port, drops, a } = await boot({
			testMarks: { add: (siteId) => marks.push(siteId) },
		});
		await post(
			port,
			JSON.stringify(pageview(a, { url: "https://evil.test/", test: true })),
		);
		expect(drops.notes).toEqual([[a.id, "hostname_not_allowed"]]);
		expect(marks).toEqual([]);
	});

	it("comes before the excluded paths, and an excluded path is counted as one", async () => {
		const { port, drops, a } = await boot();
		await post(
			port,
			JSON.stringify(pageview(a, { url: "https://evil.test/admin/x" })),
		);
		await post(
			port,
			JSON.stringify(pageview(a, { url: "https://a.test/admin/x" })),
		);
		expect(drops.notes).toEqual([
			[a.id, "hostname_not_allowed"],
			[a.id, "excluded_path"],
		]);
	});
});

describe("the limits on rate (#66)", () => {
	const limits = {
		site_events_per_minute: 60,
		site_event_burst: 20,
		address_events_per_minute: 60,
		address_event_burst: 10,
	};

	it("drops the events of one address past its burst, counts each, and answers each with 202 and an empty body", async () => {
		const { app, drops, store, a, sites } = await setup();
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 15; i++) {
			await expectEmpty202Response(await send(app, "203.0.113.7", pageview(a)));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(store.events).toHaveLength(10);
		expect(drops.notes).toEqual(
			Array.from({ length: 5 }, () => [a.id, "address_rate"]),
		);
	});

	it("drops the events of a site past its burst, from any number of addresses", async () => {
		const { app, drops, store, a, sites } = await setup();
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 25; i++) {
			await expectEmpty202Response(
				await requestFromPeer(app, `198.51.100.${i}`, "/api/event", {
					method: "POST",
					headers: {
						"content-type": "text/plain",
						"user-agent": BROWSER_USER_AGENT,
					},
					body: JSON.stringify(pageview(a)),
				}),
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(store.events).toHaveLength(20);
		expect(drops.notes).toEqual(
			Array.from({ length: 5 }, () => [a.id, "site_rate"]),
		);
	});

	it("keeps sites apart: one site's flood leaves another site's events alone", async () => {
		const { port, drops, store, a, b, sites } = await boot();
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 30; i++) {
			await post(port, JSON.stringify(pageview(a)));
		}
		drops.notes.length = 0;
		await post(port, JSON.stringify(pageview(b, { url: "https://b.test/" })));
		expect(drops.notes).toEqual([]);
		expect(store.events.filter((e) => e.siteId === b.id)).toHaveLength(1);
	});

	it("passes the default limits with room for a page that sends many custom events at once", async () => {
		const { port, drops, store, a } = await boot();
		for (let i = 0; i < 100; i++) {
			await post(
				port,
				JSON.stringify(custom(a, { url: "https://a.test/app" })),
			);
		}
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(100);
	});

	it("counts the trusted proxy's client and not the proxy", async () => {
		const { createTrustedProxies } = await import("./client-address.js");
		const { app, drops, a, sites } = await setup({
			trustedProxies: createTrustedProxies(["10.0.0.1"]),
		});
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 30; i++) {
			await requestFromPeer(app, "10.0.0.1", "/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
					"x-forwarded-for": `203.0.113.${i % 3}`,
				},
				body: JSON.stringify(pageview(a)),
			});
		}
		// Three clients of 10 each fill the site's 20. Without the header read,
		// the one proxy address would be refused after 10.
		expect(drops.notes.filter(([, r]) => r === "address_rate")).toEqual([]);
		expect(drops.notes.filter(([, r]) => r === "site_rate")).toHaveLength(10);
	});
});

describe("the limits on the browser identify (#66)", () => {
	function identifier(): Identifier & { calls: number } {
		const made = {
			calls: 0,
			fromBrowser: async () => {
				made.calls++;
				return "linked" as const;
			},
			fromPayment: async () => "linked" as const,
			fromBackend: async () => "linked" as const,
			counters: () => {
				throw new Error("not used");
			},
		};
		return made;
	}
	const identify = (site: Site) => ({
		site: site.siteKey,
		type: "identify",
		user_id: "acct_1",
		proof: shapedProof(),
	});

	it("drops an identify past the address's limit before it reaches the identifier, and counts it", async () => {
		const id = identifier();
		const { app, drops, a } = await setup({ identifier: id });
		const burst = INGEST_LIMITS.identify.address.burst;
		for (let i = 0; i < burst + 3; i++) {
			await expectEmpty202Response(await send(app, "203.0.113.7", identify(a)));
		}
		expect(id.calls).toBe(burst);
		expect(drops.notes).toEqual(
			Array.from({ length: 3 }, () => [a.id, "identify_address_rate"]),
		);
	});

	it("drops an identify past the site's limit from many addresses", async () => {
		const id = identifier();
		const { app, drops, a } = await setup({
			identifier: id,
			ingestLimiter: createIngestLimiter({
				...INGEST_LIMITS,
				identify: {
					site: { perMinute: 60, burst: 5 },
					address: { perMinute: 60, burst: 5 },
				},
			}),
		});
		for (let i = 0; i < 8; i++) {
			await requestFromPeer(app, `198.51.100.${i}`, "/api/event", {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify(identify(a)),
			});
		}
		expect(id.calls).toBe(5);
		expect(drops.notes).toEqual(
			Array.from({ length: 3 }, () => [a.id, "identify_site_rate"]),
		);
	});

	it("counts each way a browser identify links nothing, by its reason", async () => {
		const outcomes = [
			"unsigned",
			"bad_proof",
			"expired",
			"ahead",
			"no_secret",
			"no_session",
			"session_ended",
			"session_not_stored",
			"shared_visitor",
			"invalid_user_id",
			"linked",
			"already_linked",
			"shared",
		] as const;
		let next = 0;
		const { app, drops, a } = await setup({
			identifier: {
				fromBrowser: async () => outcomes[next++] as (typeof outcomes)[number],
				fromPayment: async () => "linked" as const,
				fromBackend: async () => "linked",
				counters: () => {
					throw new Error("not used");
				},
			},
		});
		for (let i = 0; i < outcomes.length; i++) {
			await requestFromPeer(app, `198.51.100.${i}`, "/api/event", {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: JSON.stringify(identify(a)),
			});
		}
		expect(drops.notes).toEqual(
			outcomes.slice(0, 10).map((outcome) => [a.id, `identify_${outcome}`]),
		);
	});
});

describe("the strict-mode drop point (#66, with the tracking plan of #192)", () => {
	/** A stand-in for the tracking plan, which declares `signup` with `plan`. */
	const plans: TrackingPlans = {
		forSite: (siteId) =>
			siteId === "none"
				? null
				: {
						check: ({ type, name, properties }) => {
							if (type === "event" && name !== "signup") {
								return { drop: "undeclared_event" };
							}
							const remove = Object.keys(properties).filter(
								(key) => key !== "plan",
							);
							return {
								drop: null,
								remove,
								reasons: remove.length > 0 ? ["undeclared_property"] : [],
							};
						},
					},
	};

	it("drops an undeclared event, removes an undeclared property, and passes what is declared", async () => {
		const { port, drops, store, a } = await boot({ plans });
		await post(port, JSON.stringify(custom(a, { name: "other" })));
		await post(
			port,
			JSON.stringify(custom(a, { properties: { plan: "pro", extra: 1 } })),
		);
		await post(
			port,
			JSON.stringify(custom(a, { properties: { plan: "pro" } })),
		);
		await post(port, JSON.stringify(pageview(a)));
		expect(drops.notes).toEqual([
			[a.id, "undeclared_event"],
			[a.id, "undeclared_property"],
		]);
		expect(store.events.map((event) => [event.name, event.properties])).toEqual(
			[
				["signup", { plan: "pro" }],
				["signup", { plan: "pro" }],
				[null, {}],
			],
		);
	});

	it("lets everything through without a plan", async () => {
		const { port, drops, store, a } = await boot();
		await post(port, JSON.stringify(custom(a, { name: "other" })));
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(1);
	});
});

describe("strict mode with a real tracking plan (#192)", () => {
	const PLAN = {
		page_properties: {
			section: {
				type: "string" as const,
				description: "The part of the site.",
			},
		},
		events: {
			signup: {
				description: "A person finished signing up.",
				properties: {
					plan: { type: "string" as const, description: "The plan." },
					seats: { type: "number" as const, description: "The seats." },
				},
			},
		},
	};

	/** Boots with sites of its own, so the plan store and the app share them. */
	async function bootStrict(
		strict: boolean,
		extra: Partial<AppOptions> = {},
		settings: Partial<Site["settings"]> = {},
	) {
		const { logger } = captureLogger();
		const sites = fakeSiteStore("extended");
		const a = await sites.create({
			...NEW_SITE,
			settings: { strict, ...settings },
			slug: "a",
			name: "A",
			hostnames: ["a.test"],
		});
		const planStore = fakeTrackingPlanStore(sites);
		await planStore.replace(a.id, normalizeTrackingPlan(PLAN));
		const plans = createTrackingPlans({ store: planStore, logger });
		await plans.reload();
		const store = fakeStore();
		const drops = recorder();
		const app = createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				logger,
				drops,
				plans,
				...extra,
			}),
		);
		const served = await serveApp(app, captureLogger().logger);
		cleanups.push(served.close);
		return { port: served.port, a, sites, store, drops, plans, planStore };
	}

	const sendAll = async (port: number, a: Site) => {
		// An undeclared event, an undeclared property, a declared property of
		// another type, page properties declared and not, and what is declared.
		await post(port, JSON.stringify(custom(a, { name: "other" })));
		await post(
			port,
			JSON.stringify(custom(a, { properties: { plan: "pro", extra: 1 } })),
		);
		await post(
			port,
			JSON.stringify(custom(a, { properties: { plan: "pro", seats: "3" } })),
		);
		await post(
			port,
			JSON.stringify(
				pageview(a, { properties: { section: "docs", tab: "a" } }),
			),
		);
		await post(
			port,
			JSON.stringify(custom(a, { properties: { plan: "pro", seats: 3 } })),
		);
	};

	it("drops an undeclared event and removes an undeclared property or one of another type, each counted by reason", async () => {
		const { port, a, store, drops } = await bootStrict(true);
		await sendAll(port, a);
		expect(drops.notes).toEqual([
			[a.id, "undeclared_event"],
			[a.id, "undeclared_property"],
			[a.id, "property_type"],
			[a.id, "undeclared_property"],
		]);
		expect(
			store.events.map((event) => [event.type, event.name, event.properties]),
		).toEqual([
			["event", "signup", { plan: "pro" }],
			["event", "signup", { plan: "pro" }],
			["pageview", null, { section: "docs" }],
			["event", "signup", { plan: "pro", seats: 3 }],
		]);
	});

	it("stores everything on a site not in strict mode, whatever its plan says", async () => {
		const { port, a, store, drops } = await bootStrict(false);
		await sendAll(port, a);
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(5);
		expect(store.events[1]?.properties).toEqual({ plan: "pro", extra: 1 });
	});

	it("drops every custom event and keeps page views bare in strict mode with no plan", async () => {
		const { port, a, store, drops, planStore, plans } = await bootStrict(true);
		await planStore.replace(a.id, normalizeTrackingPlan({}));
		await plans.reload(a.id);
		await sendAll(port, a);
		expect(drops.notes.map(([, reason]) => reason)).toEqual([
			"undeclared_event",
			"undeclared_event",
			"undeclared_event",
			"undeclared_property",
			"undeclared_event",
		]);
		expect(store.events.map((event) => [event.type, event.properties])).toEqual(
			[["pageview", {}]],
		);
	});

	it("spends no token of the site on an event it drops whole", async () => {
		// The site's burst is 10 and the clock stands still, so nothing refills.
		const { port, a, store, drops } = await bootStrict(
			true,
			{ ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0) },
			{ site_event_burst: 10 },
		);
		for (let i = 0; i < 12; i++) {
			await post(port, JSON.stringify(custom(a, { name: `other${i}` })));
		}
		await post(port, JSON.stringify(custom(a)));
		expect(drops.notes.map(([, reason]) => reason)).toEqual(
			Array.from({ length: 12 }, () => "undeclared_event"),
		);
		expect(store.events).toHaveLength(1);
	});

	it("does not judge a test event, so doctor's round trip works in strict mode", async () => {
		const { port, a, store, drops } = await bootStrict(true);
		await post(
			port,
			JSON.stringify({
				site: a.siteKey,
				type: "event",
				name: "doctor",
				test: true,
			}),
		);
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(0);
	});
});

describe("the write buffer's drops (#66)", () => {
	it("counts an event dropped because the buffer was full, for its site", async () => {
		const drops = recorder();
		const store = fakeStore();
		const sink = createEventBuffer({
			store,
			logger: captureLogger().logger,
			capacity: 1,
			drops,
		});
		const { port, a } = await boot({ store, sink, drops });
		const first = await post(port, JSON.stringify(pageview(a)));
		const refused = await post(port, JSON.stringify(pageview(a)));
		expect(drops.notes).toEqual([[a.id, "buffer_full"]]);
		// The browser is told nothing either way (#320).
		for (const res of [first, refused]) {
			expect(res.status).toBe(202);
			expect(res.body.length).toBe(0);
		}
		await sink.drain();
	});

	it("says buffer_full for the event the full buffer refused, and counts it once (#320)", async () => {
		const drops = recorder();
		const store = fakeStore();
		const sites = fakeSiteStore("extended");
		const a = await sites.create({
			...NEW_SITE,
			settings: {},
			slug: "a",
			name: "A",
			hostnames: ["a.test"],
		});
		const sink = createEventBuffer({
			store,
			logger: captureLogger().logger,
			capacity: 1,
			drops,
		});
		const deps = {
			sink,
			sites,
			visitors: createVisitorResolver({ store }),
			drops,
		};
		const request = (path: string) =>
			new Request("http://127.0.0.1/api/event", {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent": BROWSER_USER_AGENT,
				},
				body: JSON.stringify(pageview(a, { url: `https://a.test${path}` })),
			});
		expect(await ingest(request("/first"), deps, "203.0.113.9")).toBeNull();
		expect(await ingest(request("/second"), deps, "203.0.113.9")).toBe(
			"buffer_full",
		);
		expect(drops.notes).toEqual([[a.id, "buffer_full"]]);
		await sink.drain();
		expect(store.events).toHaveLength(1);
	});
});

/** Posts one body from a peer, as a listener would see it. */
function send(
	app: ReturnType<typeof createApp>,
	peer: string,
	body: unknown,
	headers: Record<string, string> = {},
) {
	return requestFromPeer(app, peer, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			"user-agent": BROWSER_USER_AGENT,
			...headers,
		},
		body: JSON.stringify(body),
	});
}

/** A proof that is one by its shape. Whether it checks is the identifier's to say. */
const shapedProof = () =>
	`v1.${Math.floor(Date.now() / 1000)}.${"A".repeat(43)}`;

const count = (notes: [string | null, DropReason][]) => {
	const out: Record<string, number> = {};
	for (const [siteId, reason] of notes) {
		const key = `${siteId ?? "install"} ${reason}`;
		out[key] = (out[key] ?? 0) + 1;
	}
	return out;
};

describe("the review of #66: who shares an address", () => {
	const limits = {
		site_events_per_minute: 600,
		site_event_burst: 100,
		address_events_per_minute: 60,
		address_event_burst: 10,
	};

	it.each([
		["the Docker bridge gateway", "172.18.0.1"],
		["a private network", "10.1.2.3"],
		["a private network", "192.168.1.20"],
		["loopback", "127.0.0.1"],
		["link-local", "169.254.10.1"],
		["carrier NAT", "100.64.0.9"],
		["unspecified", "0.0.0.0"],
		["IPv6 unique-local", "fd12:3456::1"],
		["IPv6 link-local", "fe80::1"],
		["IPv6 loopback", "::1"],
		["IPv4-mapped private", "::ffff:172.18.0.1"],
	])(
		"gives %s (%s) no address limit, and the site's limit still applies",
		async (_name, peer) => {
			// The clock stands still, so the site's bucket cannot refill while the
			// 110 are sent, however slow the machine is (#194).
			const { app, drops, store, a, sites } = await setup({
				ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0),
			});
			await sites.update(a.id, { settings: limits });
			for (let i = 0; i < 110; i++) await send(app, peer, pageview(a));
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(store.events).toHaveLength(100);
			expect(count(drops.notes)).toEqual({ [`${a.id} site_rate`]: 10 });
		},
	);

	it("drops no page view of a default install behind its proxy in a spike of 1000 over 20 seconds", async () => {
		let now = Date.parse("2026-12-09T10:00:00Z");
		const { app, drops, store, a } = await setup({
			ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => now),
		});
		for (let i = 0; i < 1000; i++) {
			now += 20;
			await send(app, "172.18.0.1", pageview(a));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(1000);
	});

	it("keys an IPv6 address by its /64, and a mapped IPv4 address as IPv4", async () => {
		const { app, drops, a, sites } = await setup();
		await sites.update(a.id, { settings: limits });
		for (let i = 1; i <= 15; i++) {
			await send(app, `2001:db8:1:2::${i.toString(16)}`, pageview(a));
		}
		await send(app, "2001:db8:1:3::1", pageview(a));
		for (let i = 0; i < 6; i++) {
			await send(app, "198.51.100.7", pageview(a));
			await send(app, "::ffff:198.51.100.7", pageview(a));
		}
		expect(count(drops.notes)).toEqual({ [`${a.id} address_rate`]: 7 });
	});

	it("keeps one /64 from emptying the site's bucket for everyone else", async () => {
		// The clock stands still, so nothing refills while the flood is sent.
		const { app, drops, store, a } = await setup({
			ingestLimiter: createIngestLimiter(INGEST_LIMITS, () => 0),
		});
		for (let i = 0; i < 3000; i++) {
			await send(app, `2001:db8:1:2::${i.toString(16)}`, pageview(a));
		}
		drops.notes.length = 0;
		await send(app, "198.51.100.7", pageview(a));
		expect(drops.notes).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(store.events).toHaveLength(301);
	});

	it("keeps proofless identifies from one /64 from spending the site's identify bucket", async () => {
		const calls: string[] = [];
		const { app, drops, a } = await setup({
			identifier: {
				fromBrowser: async () => {
					calls.push("browser");
					return "linked";
				},
				fromPayment: async () => "linked" as const,
				fromBackend: async () => "linked",
				counters: () => {
					throw new Error("not used");
				},
			},
		});
		for (let i = 0; i < 200; i++) {
			await send(app, `2001:db8:1:2::${i.toString(16)}`, {
				site: a.siteKey,
				type: "identify",
				user_id: "acct_1",
			});
		}
		drops.notes.length = 0;
		await send(app, "198.51.100.7", {
			site: a.siteKey,
			type: "identify",
			user_id: "acct_1",
			proof: shapedProof(),
		});
		expect(drops.notes).toEqual([]);
		expect(calls).toEqual(["browser"]);
	});
});

describe("the review of #66: what a refused event spends", () => {
	const limits = {
		site_events_per_minute: 60,
		site_event_burst: 20,
		address_events_per_minute: 60,
		address_event_burst: 10,
	};

	it("spends no token of the site on an event the host name check or an excluded path refuses", async () => {
		const { app, drops, store, a, sites } = await setup();
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 30; i++) {
			await send(
				app,
				`198.51.100.${i}`,
				pageview(a, { url: "https://evil.test/" }),
			);
			await send(
				app,
				`203.0.113.${i}`,
				pageview(a, { url: "https://a.test/admin/x" }),
			);
		}
		for (let i = 0; i < 20; i++) {
			await send(app, `192.0.2.${i}`, pageview(a));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(count(drops.notes)).toEqual({
			[`${a.id} hostname_not_allowed`]: 30,
			[`${a.id} excluded_path`]: 30,
		});
		expect(store.events).toHaveLength(20);
	});

	it("spends no identify token of the site on an identify with no proof or a proof that is not one by its shape", async () => {
		const calls: string[] = [];
		const { app, drops, a } = await setup({
			identifier: {
				fromBrowser: async () => {
					calls.push("browser");
					return "linked";
				},
				fromPayment: async () => "linked" as const,
				fromBackend: async () => "linked",
				counters: () => {
					throw new Error("not used");
				},
			},
			ingestLimiter: createIngestLimiter({
				...INGEST_LIMITS,
				identify: {
					site: { perMinute: 60, burst: 5 },
					address: { perMinute: 60, burst: 5 },
				},
			}),
		});
		const identify = (proof?: string) => ({
			site: a.siteKey,
			type: "identify",
			user_id: "acct_1",
			...(proof === undefined ? {} : { proof }),
		});
		for (let i = 0; i < 10; i++) {
			await send(app, `198.51.100.${i}`, identify());
			await send(app, `203.0.113.${i}`, identify("v1.1.abc"));
		}
		for (let i = 0; i < 5; i++) {
			await send(app, `192.0.2.${i}`, identify(shapedProof()));
		}
		expect(count(drops.notes)).toEqual({
			[`${a.id} identify_unsigned`]: 10,
			[`${a.id} identify_bad_proof`]: 10,
		});
		expect(calls).toHaveLength(5);
	});
});

describe("the review of #66: a flood of refused bodies", () => {
	const limits = {
		site_events_per_minute: 600,
		site_event_burst: 100,
		address_events_per_minute: 10,
		address_event_burst: 10,
	};

	it("limits bodies the schema refuses by address before the site lookup, so a flood costs no query and chooses no reason", async () => {
		const { app, drops, a, sites, lookups } = await setup();
		await sites.update(a.id, { settings: limits });
		for (let i = 0; i < 50; i++) {
			await send(app, "203.0.113.9", custom(a, { name: "x".repeat(500) }));
		}
		expect(count(drops.notes)).toEqual({
			[`${a.id} name_too_long`]: 10,
			[`${a.id} address_rate`]: 40,
		});
		expect(lookups()).toBe(10);
	});

	it("limits events for an archived site the same way", async () => {
		const { app, drops, archived, sites, lookups } = await setup();
		await sites.update(archived.id, { settings: limits });
		for (let i = 0; i < 50; i++) {
			await send(
				app,
				"203.0.113.9",
				pageview(archived, { url: "https://old.test/" }),
			);
		}
		expect(count(drops.notes)).toEqual({
			[`${archived.id} archived_site`]: 10,
			[`${archived.id} address_rate`]: 40,
		});
		expect(lookups()).toBe(10);
	});
});

describe("consent and Global Privacy Control (#93)", () => {
	function identifier(): Identifier & { calls: number } {
		const made = {
			calls: 0,
			fromBrowser: async () => {
				made.calls++;
				return "linked" as const;
			},
			fromPayment: async () => "linked" as const,
			fromBackend: async () => "linked" as const,
			counters: () => {
				throw new Error("not used");
			},
		};
		return made;
	}
	const identify = (site: Site, over: Record<string, unknown> = {}) => ({
		site: site.siteKey,
		type: "identify",
		user_id: "acct_1",
		proof: shapedProof(),
		...over,
	});
	const GPC = { "sec-gpc": "1" };

	it("drops a page view, an event and an identify without consent true on a site that requires consent, and counts each as consent_missing", async () => {
		const id = identifier();
		const { app, drops, store, a, sites } = await setup({ identifier: id });
		await sites.update(a.id, { settings: { require_consent: true } });
		const refused = [
			pageview(a),
			custom(a),
			pageview(a, { consent: false }),
			identify(a),
			identify(a, { consent: false }),
		];
		for (const [i, body] of refused.entries()) {
			await expectEmpty202Response(await send(app, `198.51.100.${i}`, body));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(count(drops.notes)).toEqual({ [`${a.id} consent_missing`]: 5 });
		expect(store.events).toEqual([]);
		expect(id.calls).toBe(0);
	});

	it("takes them with consent true, and stores no trace of it", async () => {
		const id = identifier();
		const { app, drops, store, a, sites } = await setup({ identifier: id });
		await sites.update(a.id, { settings: { require_consent: true } });
		await send(app, "198.51.100.1", pageview(a, { consent: true }));
		await send(app, "198.51.100.1", custom(a, { consent: true }));
		await send(app, "198.51.100.1", identify(a, { consent: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drops.notes).toEqual([]);
		expect(store.events.map((e) => e.type)).toEqual(["pageview", "event"]);
		expect(JSON.stringify(store.events)).not.toContain("consent");
		expect(id.calls).toBe(1);
	});

	it("takes events without the mark on a site whose require_consent is false or not decided", async () => {
		const { app, drops, store, a, b, sites } = await setup();
		await sites.update(a.id, { settings: { require_consent: false } });
		expect(b.settings.require_consent).toBeNull();
		await send(app, "198.51.100.1", pageview(a));
		await send(app, "198.51.100.2", pageview(b, { url: "https://b.test/" }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(2);
	});

	it("drops a page view, an event and an identify that carry Sec-GPC 1 while respect_gpc is on, consent or not, and counts each as gpc", async () => {
		const id = identifier();
		const { app, drops, store, a, sites, lines } = await setup({
			identifier: id,
		});
		expect(a.settings.respect_gpc).toBe(true);
		const bodies = [
			pageview(a),
			custom(a, { consent: true }),
			identify(a),
			identify(a, { consent: true }),
		];
		for (const [i, body] of bodies.entries()) {
			await expectEmpty202Response(
				await send(app, `198.51.100.${i}`, body, GPC),
			);
		}
		// On a site that requires consent too, the refusal is counted as gpc.
		await sites.update(a.id, { settings: { require_consent: true } });
		await send(app, "198.51.100.9", pageview(a), GPC);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(count(drops.notes)).toEqual({ [`${a.id} gpc`]: 5 });
		expect(store.events).toEqual([]);
		expect(id.calls).toBe(0);
		// The header is read and never written down.
		expect(lines.join("\n")).not.toMatch(/gpc/i);
	});

	it("reads only the value 1 as the signal", async () => {
		const { app, drops, store, a } = await setup();
		for (const value of ["0", "", "true", "yes", "2"]) {
			await send(app, "198.51.100.1", pageview(a), { "sec-gpc": value });
		}
		await send(app, "198.51.100.1", pageview(a), { "sec-gpc": " 1 " });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(count(drops.notes)).toEqual({ [`${a.id} gpc`]: 1 });
		expect(store.events).toHaveLength(5);
	});

	it("takes them with Sec-GPC 1 when respect_gpc is off", async () => {
		const id = identifier();
		const { app, drops, store, a, sites } = await setup({ identifier: id });
		await sites.update(a.id, { settings: { respect_gpc: false } });
		await send(app, "198.51.100.1", pageview(a), GPC);
		await send(app, "198.51.100.1", identify(a), GPC);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drops.notes).toEqual([]);
		expect(store.events).toHaveLength(1);
		expect(id.calls).toBe(1);
	});

	it("spends no token of the site on what it drops, and lets the host name check and an excluded path decide first", async () => {
		const id = identifier();
		const { app, drops, store, a, sites } = await setup({
			identifier: id,
			ingestLimiter: createIngestLimiter({
				...INGEST_LIMITS,
				identify: {
					site: { perMinute: 60, burst: 5 },
					address: { perMinute: 60, burst: 5 },
				},
			}),
		});
		await sites.update(a.id, {
			settings: {
				require_consent: true,
				site_events_per_minute: 60,
				site_event_burst: 20,
				address_events_per_minute: 60,
				address_event_burst: 10,
			},
		});
		for (let i = 0; i < 30; i++) {
			await send(app, `198.51.100.${i}`, pageview(a));
			await send(app, `203.0.113.${i}`, pageview(a), GPC);
			await send(app, `198.18.0.${i}`, identify(a));
			await send(app, `198.18.1.${i}`, identify(a, { consent: true }), GPC);
		}
		await send(app, "192.0.2.200", pageview(a, { url: "https://evil.test/" }));
		await send(
			app,
			"192.0.2.201",
			pageview(a, { url: "https://a.test/admin/x" }),
			GPC,
		);
		for (let i = 0; i < 20; i++) {
			await send(app, `192.0.2.${i}`, pageview(a, { consent: true }));
		}
		for (let i = 0; i < 5; i++) {
			await send(app, `192.0.3.${i}`, identify(a, { consent: true }));
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(count(drops.notes)).toEqual({
			[`${a.id} consent_missing`]: 60,
			[`${a.id} gpc`]: 60,
			[`${a.id} hostname_not_allowed`]: 1,
			[`${a.id} excluded_path`]: 1,
		});
		expect(store.events).toHaveLength(20);
		expect(id.calls).toBe(5);
	});

	it("does not judge a test event, so doctor's round trip works on a site that requires consent", async () => {
		const marks: string[] = [];
		const { app, drops, a, sites } = await setup({
			testMarks: { add: (siteId) => marks.push(siteId) },
		});
		await sites.update(a.id, { settings: { require_consent: true } });
		const test = { site: a.siteKey, type: "event", name: "doctor", test: true };
		await send(app, "198.51.100.1", test);
		await send(app, "198.51.100.2", test, GPC);
		expect(drops.notes).toEqual([]);
		expect(marks).toEqual([a.id, a.id]);
	});
});
