import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type Api, load, type Options, PAGE } from "../test/fake-page.js";

/**
 * The npm module (#86). One implementation, two ways to load it: the served
 * script and the module both call the core in `tracker.ts`. The first block
 * runs one set of page flows through both and asks for the same requests.
 * The rest is what only the module has: `init`, the calls made before it,
 * `beforeSend`, server-side rendering and the React component.
 */

type Page = ReturnType<typeof load>;

/** A built file, by a computed name, so the type check needs no build. */
const built = (name: string) =>
	new URL(`../dist/${name}`, import.meta.url).href;

/** The script tag is on the page's own origin, as the proxy recipe serves it. */
const FIRST_PARTY = `${PAGE}/script.js`;

const push = (t: Page, to: string) =>
	(t.history.pushState as (...a: unknown[]) => unknown)({ s: 1 }, "", to);
const replace = (t: Page, to: string) =>
	(t.history.replaceState as (...a: unknown[]) => unknown)({ s: 1 }, "", to);

interface Flow {
	name: string;
	options?: Options;
	/** Calls made before the tracker started: the snippet's queue, or before init. */
	queued?: unknown[][];
	steps?: (t: Page) => void;
}

/** Traits with one of each kind the tracker keeps or leaves out (#178). */
const TRAITS = {
	plan: "pro",
	seats: 3,
	paid: true,
	nested: { a: 1 },
	nan: Number.NaN,
	long: "x".repeat(201),
	[`k${"y".repeat(64)}`]: "key too long",
	nul: "a\u0000b",
	lone: "\ud800",
};

const SECRET = ["s", "e", "c", "r", "e", "t"].join("");

const flows: Flow[] = [
	{ name: "a plain load" },
	{
		name: "a load with a referrer, campaign values and a click id",
		options: {
			referrer: `https://search.example.test/r;p=1?q=${SECRET}&utm_source=g#x`,
			search: `?utm_source=News&gclid=${SECRET}&token=${SECRET}`,
		},
	},
	{
		name: "route changes, a query-only change and the back button",
		steps: (t) => {
			push(t, "/docs");
			push(t, "/docs?tab=2");
			replace(t, "/docs#faq");
			push(t, "/docs/intro");
			t.moveTo("/docs");
			t.fire("popstate");
		},
	},
	{
		name: "track with kept and dropped properties, and bad names",
		steps: (t) => {
			t.api?.track?.("signup", {
				plan: "pro",
				seats: 3,
				yearly: true,
				nested: { a: 1 },
				nan: Number.NaN,
			});
			t.api?.track?.("");
			t.api?.track?.(42);
			t.api?.track?.("array", [1, 2]);
		},
	},
	{
		name: "manual mode",
		options: { attrs: { "data-site": "mm_k", "data-manual": "" } },
		steps: (t) => {
			push(t, "/docs");
			t.api?.page?.();
			t.api?.track?.("clicked");
		},
	},
	{
		name: "excluded paths, into and out of them",
		options: {
			path: "/admin/users",
			referrer: `${PAGE}/thanks`,
			attrs: { "data-site": "mm_k", "data-exclude": "/admin/*, /thanks" },
		},
		steps: (t) => {
			t.api?.track?.("hidden");
			push(t, "/pricing");
			push(t, "/thanks");
			t.api?.track?.("hidden_too");
			push(t, "/docs");
		},
	},
	{
		name: "extra query parameters",
		options: {
			search: "?plan=pro&promo=x&other=y",
			attrs: { "data-site": "mm_k", "data-params": "plan, PROMO" },
		},
	},
	{
		name: "a relative endpoint",
		options: { attrs: { "data-site": "mm_k", "data-endpoint": "/collect" } },
	},
	{
		name: "an endpoint that is not http",
		options: {
			attrs: { "data-site": "mm_k", "data-endpoint": "javascript:alert(1)" },
		},
	},
	{
		name: "reset and identify",
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1");
			t.api?.reset?.();
			t.api?.track?.("after_reset");
			t.api?.identify?.("");
			t.api?.identify?.(7);
		},
	},
	{
		name: "identify with traits",
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1", TRAITS);
			t.api?.identify?.("user-2", "proof-2", { only: "bad", x: [] });
			t.api?.identify?.("user-3", undefined, "not traits");
		},
	},
	{
		name: "identify with more than 20 traits",
		steps: (t) => {
			const many: Record<string, number> = {};
			for (let i = 0; i < 25; i++) many[`t${i}`] = i;
			t.api?.identify?.("user-1", "proof-1", many);
		},
	},
	{
		name: "identify with traits queued before the tracker started",
		queued: [
			["identify", "user-1", "proof-1", TRAITS],
			["track", "early"],
		],
	},
	{
		name: "identify with traits in manual mode",
		options: { attrs: { "data-site": "mm_k", "data-manual": "" } },
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1", TRAITS);
			t.api?.page?.();
		},
	},
	{
		name: "identify with traits and consent required",
		options: { attrs: { "data-site": "mm_k", "data-require-consent": "" } },
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1", TRAITS);
			t.api?.consent?.(true);
			t.api?.identify?.("user-2", "proof-2", { plan: "team" });
		},
	},
	{
		name: "identify with traits around a reset",
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1", TRAITS);
			t.api?.reset?.();
			t.api?.identify?.("user-2", "proof-2", { plan: "team" });
			t.api?.track?.("after");
		},
	},
	{
		name: "identify with traits and consent required, queued",
		options: { attrs: { "data-site": "mm_k", "data-require-consent": "" } },
		queued: [
			["identify", "user-1", "proof-1", TRAITS],
			["consent", true],
		],
	},
	{
		name: "identify in manual mode waits for the page view",
		options: { attrs: { "data-site": "mm_k", "data-manual": "" } },
		steps: (t) => {
			t.api?.identify?.("user-1", "proof-1");
			t.api?.identify?.("user-2", "proof-2");
			t.api?.page?.();
		},
	},
	{
		name: "consent required, refused, given and taken back",
		options: { attrs: { "data-site": "mm_k", "data-require-consent": "" } },
		steps: (t) => {
			t.api?.track?.("before");
			t.api?.identify?.("user-1", "p");
			t.api?.consent?.("yes");
			t.api?.consent?.(true);
			t.api?.track?.("after");
			t.api?.consent?.(false);
			t.api?.track?.("withdrawn");
			push(t, "/docs");
		},
	},
	{
		name: "Global Privacy Control",
		options: { gpc: true },
		steps: (t) => {
			t.api?.consent?.(true);
			t.api?.track?.("x");
		},
	},
	{
		name: "Global Privacy Control turned off on the tag",
		options: {
			gpc: true,
			attrs: { "data-site": "mm_k", "data-respect-gpc": "false" },
		},
		steps: (t) => t.api?.track?.("x"),
	},
	{
		name: "a marker on the tag (#114)",
		options: { attrs: { "data-site": "mm_k", "data-marker": "e2e-run" } },
		steps: (t) => {
			t.api?.track?.("signup", { plan: "pro" });
			push(t, "/docs");
		},
	},
	{
		name: "prerendering, then shown",
		options: { prerendering: true },
		steps: (t) => {
			t.api?.track?.("while_hidden");
			t.show();
		},
	},
	{
		name: "a restore from the back-forward cache with consent required",
		options: { attrs: { "data-site": "mm_k", "data-require-consent": "" } },
		steps: (t) => {
			t.api?.consent?.(true);
			t.fire("pageshow", { persisted: true });
			t.api?.consent?.(true);
		},
	},
	{ name: "a beacon that refuses", options: { beacon: "refuses" } },
	{
		name: "a beacon that throws and a fetch that rejects",
		options: { beacon: "throws", fetchMode: "rejects" },
	},
	{
		name: "no beacon and no fetch",
		options: { beacon: "missing", fetchMode: "missing" },
		steps: (t) => t.api?.track?.("x"),
	},
	{
		name: "a history that cannot be replaced",
		options: { freezeHistory: true },
		steps: (t) => {
			push(t, "/docs");
			t.fire("popstate");
		},
	},
	{
		name: "a history that throws",
		options: { historyThrows: true },
		steps: (t) => {
			expect(() => push(t, "/docs")).toThrow("SecurityError");
		},
	},
	// The script cannot install its global on a frozen window, so only the
	// page view is compared. The module needs no global, see below.
	{ name: "a frozen window", options: { freezeWindow: true } },
	{
		name: "window listeners that throw",
		options: { noWindowListeners: true },
		steps: (t) => t.api?.track?.("x"),
	},
	{
		name: "an event over the payload cap",
		steps: (t) => t.api?.track?.("big", { a: "x".repeat(9000) }),
	},
];

/** What left the page: where it went, how, and what it said. */
function requests(t: Page) {
	return t.sent.map((s) => ({
		via: s.via,
		url: s.url,
		body: JSON.parse(s.body),
	}));
}

function run(via: "script" | "module", flow: Flow) {
	const queued = flow.queued;
	const early = queued && Object.assign(() => {}, { q: queued.slice() });
	const t = load({
		src: FIRST_PARTY,
		...flow.options,
		via,
		...(queued && via === "script" ? { existing: early } : {}),
		...(queued && via === "module"
			? {
					before: (m: Api) => {
						for (const [name, ...args] of queued) m[name as string]?.(...args);
					},
				}
			: {}),
	});
	flow.steps?.(t);
	return t;
}

describe("the module and the script, one flow each", () => {
	for (const flow of flows) {
		it(`send the same requests: ${flow.name}`, () => {
			const script = run("script", flow);
			const module = run("module", flow);
			expect(script.errors).toEqual([]);
			expect(module.errors).toEqual([]);
			expect(requests(module)).toEqual(requests(script));
		});
	}

	it("the flows send something, so equal is not two empty lists", () => {
		const sent = flows.filter((flow) => run("module", flow).sent.length > 0);
		expect(sent.length).toBeGreaterThan(flows.length - 3);
	});
});

describe("the module, init", () => {
	it("sends nothing before init, and the page view on init", () => {
		const t = load({ via: "module", init: null });
		expect(t.sent).toEqual([]);
		t.module?.init?.({ site: "mm_k" });
		expect(t.bodies()).toEqual([
			{ site: "mm_k", type: "pageview", url: `${PAGE}/pricing` },
		]);
	});

	it("sends to /api/event on the page's own origin by default", () => {
		const t = load({ via: "module", init: { site: "mm_k" } });
		expect(t.sent[0]?.url).toBe(`${PAGE}/api/event`);
	});

	it("takes an absolute endpoint", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", endpoint: "https://stats.example.test/api/event" },
		});
		expect(t.sent[0]?.url).toBe("https://stats.example.test/api/event");
	});

	it("starts once, and a second init changes nothing", () => {
		const t = load({ via: "module", init: { site: "mm_k" } });
		t.module?.init?.({ site: "mm_other", manual: true });
		t.module?.track?.("x");
		expect(t.bodies().map((b) => [b.site, b.type])).toEqual([
			["mm_k", "pageview"],
			["mm_k", "event"],
		]);
	});

	it("does nothing with options it cannot use, and throws nothing", () => {
		for (const init of [
			undefined,
			null,
			"mm_k",
			{},
			{ site: "" },
			{ site: 42 },
			{
				get site() {
					throw new Error("getter");
				},
			},
		]) {
			const t = load({ via: "module", init: null });
			expect(() => t.module?.init?.(init)).not.toThrow();
			t.module?.track?.("x");
			expect(t.sent, String(init)).toEqual([]);
		}
	});

	it("ignores settings of the wrong type and keeps the rest", () => {
		const t = load({
			via: "module",
			init: {
				site: "mm_k",
				manual: "yes",
				exclude: "/pricing",
				params: [7, "plan"],
				requireConsent: 1,
				endpoint: 5,
			},
			search: "?plan=pro",
		});
		// Not manual, the path is not excluded, consent is not required.
		expect(t.bodies()).toEqual([
			{ site: "mm_k", type: "pageview", url: `${PAGE}/pricing?plan=pro` },
		]);
		expect(t.sent[0]?.url).toBe(`${PAGE}/api/event`);
	});

	it("works on a frozen window, where the script has no global", () => {
		const t = load({ via: "module", freezeWindow: true });
		t.module?.track?.("x");
		expect(t.errors).toEqual([]);
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview", "event"]);
	});

	it("installs no global", () => {
		const t = load({ via: "module" });
		expect(Object.hasOwn(t.window, "folkstats")).toBe(false);
		expect(Object.hasOwn(t.window, "moltedMetrics")).toBe(false);
	});

	it("has the same names as the script, ids included, and none throws", () => {
		const t = load({ via: "module" });
		for (const name of [
			"init",
			"track",
			"page",
			"identify",
			"reset",
			"consent",
			"ids",
		]) {
			expect(typeof t.module?.[name], name).toBe("function");
		}
		const given = t.module?.ids?.() as { then?: unknown } | undefined;
		expect(typeof given?.then).toBe("function");
	});
});

describe("the module, calls before init", () => {
	it("replays them after the first page view, in order", () => {
		const t = load({
			via: "module",
			before: (m) => {
				m.track?.("early_one", { n: 1 });
				m.page?.();
				m.track?.("early_two");
			},
		});
		expect(t.bodies().map((b) => [b.type, b.name])).toEqual([
			["pageview", undefined],
			["event", "early_one"],
			["pageview", undefined],
			["event", "early_two"],
		]);
	});

	it("applies a reset made before init to the first page view", () => {
		const t = load({ via: "module", before: (m) => m.reset?.() });
		expect(t.bodies()[0]?.reset).toBe(true);
		expect(t.bodies()).toHaveLength(1);
	});

	it("applies the last consent made before init to the first page view, and drops an event tracked before it", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", requireConsent: true },
			before: (m) => {
				m.track?.("before_consent");
				m.consent?.(true);
				m.track?.("after_consent");
			},
		});
		expect(t.bodies().map((b) => [b.type, b.name, b.consent])).toEqual([
			["pageview", undefined, true],
			["event", "after_consent", true],
		]);
	});

	it("keeps at most 100 of them", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", manual: true },
			before: (m) => {
				for (let i = 0; i < 150; i++) m.track?.(`e${i}`);
			},
		});
		const names = t.bodies().map((b) => b.name);
		expect(names).toHaveLength(100);
		expect(names[0]).toBe("e0");
		expect(names[99]).toBe("e99");
	});

	// The cap drops only track and page. A consent, a reset and an identify
	// made before init are kept past it, as the script's queue keeps them
	// (review of #86).
	const filler = (m: Api, count: number) => {
		for (let i = 0; i < count; i++) m.track?.(`e${i}`);
	};

	it("keeps a withdrawal of consent made after the cap is full", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", requireConsent: true },
			before: (m) => {
				m.consent?.(true);
				filler(m, 99);
				m.consent?.(false);
			},
		});
		t.module?.track?.("after_init");
		const bodies = t.bodies();
		expect(bodies.map((b) => b.name)).not.toContain("after_init");
		expect(bodies.filter((b) => b.type === "pageview")).toEqual([]);
		expect(bodies).toHaveLength(99);
	});

	it("keeps consent given after the cap is full, after a refusal", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", requireConsent: true },
			before: (m) => {
				m.consent?.(false);
				filler(m, 99);
				m.consent?.(true);
			},
		});
		t.module?.track?.("after_init");
		expect(t.bodies().map((b) => [b.type, b.name, b.consent])).toEqual([
			["pageview", undefined, true],
			["event", "after_init", true],
		]);
	});

	it("keeps a reset made after the cap is full, for the first page view", () => {
		const t = load({
			via: "module",
			before: (m) => {
				filler(m, 100);
				m.reset?.();
			},
		});
		expect(t.bodies()[0]).toMatchObject({ type: "pageview", reset: true });
	});

	it("keeps an identify made after the cap is full, and sends it after the first page view", () => {
		const t = load({
			via: "module",
			before: (m) => {
				filler(m, 100);
				m.identify?.("user-1", "proof-1");
			},
		});
		const kinds = t.bodies().map((b) => b.type);
		expect(kinds[0]).toBe("pageview");
		expect(kinds.filter((k) => k === "identify")).toHaveLength(1);
		expect(t.bodies().find((b) => b.type === "identify")?.user_id).toBe(
			"user-1",
		);
	});

	it("drops a page call made after the cap is full", () => {
		const t = load({
			via: "module",
			init: { site: "mm_k", manual: true },
			before: (m) => {
				filler(m, 100);
				m.page?.();
			},
		});
		expect(t.bodies().filter((b) => b.type === "pageview")).toEqual([]);
	});
});

describe("the module, beforeSend", () => {
	const hooked = (
		beforeSend: unknown,
		options: Options & { extra?: object } = {},
	) => {
		const { extra, ...rest } = options;
		return load({
			via: "module",
			init: { site: "mm_k", beforeSend, ...extra },
			referrer: "https://search.example.test/r",
			...rest,
		});
	};

	it("gets the event as the module would send it, after cleaning", () => {
		const seen: unknown[] = [];
		const t = hooked(
			(event: unknown) => {
				seen.push(structuredClone(event));
				return event;
			},
			{ search: `?utm_source=g&gclid=${SECRET}` },
		);
		t.module?.track?.("signup", { plan: "pro", bad: {} });
		expect(seen).toEqual([
			{
				site: "mm_k",
				type: "pageview",
				url: `${PAGE}/pricing?utm_source=g`,
				referrer: "https://search.example.test/r",
				click_id: true,
			},
			{
				site: "mm_k",
				type: "event",
				name: "signup",
				properties: { plan: "pro" },
				url: `${PAGE}/pricing?utm_source=g`,
				referrer: "https://search.example.test/r",
				click_id: true,
			},
		]);
		expect(t.bodies()).toHaveLength(2);
	});

	it("can rewrite an event", () => {
		const t = hooked((event: Record<string, unknown>) => {
			const { referrer: _referrer, ...rest } = event;
			return {
				...rest,
				url: `${PAGE}/users/:id`,
				name: event.name === "signup" ? "sign_up" : event.name,
			};
		});
		t.module?.track?.("signup", { plan: "pro" });
		expect(t.bodies()).toEqual([
			{ site: "mm_k", type: "pageview", url: `${PAGE}/users/:id` },
			{
				site: "mm_k",
				type: "event",
				name: "sign_up",
				url: `${PAGE}/users/:id`,
				properties: { plan: "pro" },
			},
		]);
	});

	it("can drop an event with null or undefined", () => {
		const t = hooked((event: Record<string, unknown>) => {
			if (event.name === "drop_null") return null;
			if (event.name === "drop_undefined") return undefined;
			return event;
		});
		t.module?.track?.("drop_null");
		t.module?.track?.("drop_undefined");
		t.module?.track?.("kept");
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"kept",
		]);
	});

	it("drops the event on a throw, a promise or something that is not an event, and carries on", () => {
		let calls = 0;
		const t = hooked((event: Record<string, unknown>) => {
			calls++;
			if (event.name === "throws") throw new Error("hook");
			if (event.name === "promise") return Promise.resolve(event);
			if (event.name === "text") return "event";
			if (event.name === "array") return [event];
			return event;
		});
		for (const name of ["throws", "promise", "text", "array", "kept"]) {
			t.module?.track?.(name);
		}
		expect(t.errors).toEqual([]);
		expect(calls).toBe(6);
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"kept",
		]);
	});

	it("cleans again what it returns", () => {
		const t = hooked((event: Record<string, unknown>) => ({
			...event,
			url: `${String(event.url)}?token=${SECRET}&utm_source=x#frag`,
			referrer: `https://u:p@search.example.test/r?q=${SECRET}`,
			properties: { kept: "yes", nested: { a: 1 } },
		}));
		expect(t.bodies()).toEqual([
			{
				site: "mm_k",
				type: "pageview",
				url: `${PAGE}/pricing?utm_source=x`,
				referrer: "https://search.example.test/r",
			},
		]);
		expect(t.sent[0]?.body).not.toContain(SECRET);
		t.module?.track?.("e", { a: 1 });
		expect(t.bodies()[1]?.properties).toEqual({ kept: "yes" });
	});

	// It may rewrite and drop, and never add a field the event did not have
	// (review of #86).
	it("cannot add a referrer to an event that had none", () => {
		const t = load({
			via: "module",
			init: {
				site: "mm_k",
				beforeSend: (event: Record<string, unknown>) => ({
					...event,
					referrer: "https://invented.example.test/p",
				}),
			},
		});
		t.module?.track?.("e");
		for (const body of t.bodies()) expect(body).not.toHaveProperty("referrer");
		expect(t.bodies()).toHaveLength(2);
	});

	it("cannot add properties to a page view, or to an event that had none", () => {
		const t = hooked((event: Record<string, unknown>) => ({
			...event,
			properties: { added: "yes" },
		}));
		t.module?.track?.("bare");
		t.module?.track?.("with", { a: 1 });
		expect(t.bodies().map((b) => [b.type, b.properties])).toEqual([
			["pageview", undefined],
			["event", undefined],
			["event", { added: "yes" }],
		]);
	});

	it("cannot add a click id", () => {
		const t = hooked((event: Record<string, unknown>) => ({
			...event,
			click_id: true,
		}));
		expect(t.bodies()[0]).not.toHaveProperty("click_id");
	});

	it("can rewrite the address to another host, which is cleaned", () => {
		const t = hooked((event: Record<string, unknown>) => ({
			...event,
			url: `https://other.example.test/x?utm_source=a&gclid=${SECRET}#f`,
		}));
		expect(t.bodies()[0]?.url).toBe(
			"https://other.example.test/x?utm_source=a",
		);
		expect(t.bodies()[0]).not.toHaveProperty("click_id");
	});

	it("drops an event whose address it made unusable or excluded", () => {
		const t = hooked(
			(event: Record<string, unknown>) => {
				if (event.name === "bad_url") return { ...event, url: "javascript:x" };
				if (event.name === "no_url") return { ...event, url: undefined };
				if (event.name === "excluded") {
					return { ...event, url: `${PAGE}/admin/x` };
				}
				return event;
			},
			{ extra: { exclude: ["/admin/*"] } },
		);
		for (const name of ["bad_url", "no_url", "excluded", "kept"]) {
			t.module?.track?.(name);
		}
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"kept",
		]);
	});

	it("keeps the site and the type the module set", () => {
		const t = hooked((event: Record<string, unknown>) => ({
			...event,
			site: "mm_someone_else",
			type: "identify",
			user_id: "u",
		}));
		expect(t.bodies()).toEqual([
			{
				site: "mm_k",
				type: "pageview",
				url: `${PAGE}/pricing`,
				referrer: "https://search.example.test/r",
			},
		]);
	});

	it("does not use up the reset mark or let a held identify out when it drops a page view", () => {
		let drop = true;
		const t = load({
			via: "module",
			init: {
				site: "mm_k",
				manual: true,
				beforeSend: (event: unknown) => (drop ? null : event),
			},
		});
		t.module?.identify?.("user-1", "p");
		t.module?.reset?.();
		t.module?.identify?.("user-2", "p");
		t.module?.page?.();
		expect(t.sent).toEqual([]);
		drop = false;
		t.module?.page?.();
		expect(t.bodies().map((b) => [b.type, b.reset, b.user_id])).toEqual([
			["pageview", true, undefined],
			["identify", undefined, "user-2"],
		]);
	});

	it("is not given an identify, and the consent mark is added after it", () => {
		const types: unknown[] = [];
		const t = load({
			via: "module",
			init: {
				site: "mm_k",
				requireConsent: true,
				beforeSend: (event: Record<string, unknown>) => {
					types.push(event.type);
					return { ...event, consent: false };
				},
			},
		});
		t.module?.identify?.("user-1", "p");
		t.module?.consent?.(true);
		expect(types).toEqual(["pageview"]);
		expect(t.bodies().map((b) => [b.type, b.consent])).toEqual([
			["pageview", true],
			["identify", true],
		]);
	});

	it("is ignored when it is not a function", () => {
		const t = hooked("not a function");
		expect(t.bodies()).toHaveLength(1);
	});
});

describe("the module on a server", () => {
	it("does nothing, keeps nothing and throws nothing with no window", () => {
		const t = load({ via: "module", server: true, init: { site: "mm_k" } });
		expect(t.errors).toEqual([]);
		for (const name of [
			"track",
			"page",
			"identify",
			"reset",
			"consent",
			"ids",
		]) {
			expect(() => t.module?.[name]?.("x"), name).not.toThrow();
		}
		expect(t.sent).toEqual([]);
		// A call made on the server is not kept for a page that comes later.
		t.context.window = t.context;
		t.context.document = { referrer: "", addEventListener: () => {} };
		t.module?.init?.({ site: "mm_k", manual: true });
		expect(t.sent).toEqual([]);
	});

	it("imports in Node without touching window", async () => {
		const module = (await import(built("browser.js"))) as Api;
		expect(typeof module.init).toBe("function");
		expect(() => module.init?.({ site: "mm_k" })).not.toThrow();
		expect(() => module.track?.("x")).not.toThrow();
		expect("window" in globalThis).toBe(false);
	});
});

describe("the React component", () => {
	const text = () =>
		readFileSync(new URL("../dist/react.js", import.meta.url), "utf8");

	it("is a client component", () => {
		expect(text().startsWith('"use client";')).toBe(true);
	});

	it("imports the module and not a copy of it, so track reaches the started tracker", () => {
		expect(text()).toMatch(/from "\.\/browser\.js"/);
		expect(text()).not.toContain("sendBeacon");
	});

	it("renders nothing on the server and throws nothing", async () => {
		const { MoltedMetrics } = (await import(built("react.js"))) as {
			MoltedMetrics: (props: Record<string, unknown>) => null;
		};
		expect(renderToString(createElement(MoltedMetrics, { site: "mm_k" }))).toBe(
			"",
		);
		expect(renderToString(createElement(MoltedMetrics, { site: 42 }))).toBe("");
	});
});

describe("the served script", () => {
	it("carries none of the module's beforeSend code", () => {
		const raw = readFileSync(
			new URL("../dist/raw/script.js", import.meta.url),
			"utf8",
		);
		const served = readFileSync(
			new URL("../dist/script.js", import.meta.url),
			"utf8",
		);
		const browser = readFileSync(
			new URL("../dist/browser.js", import.meta.url),
			"utf8",
		);
		// The module reads its hook from the settings as `hook`, a property
		// name the minifier keeps, and the script was built without it.
		expect(browser).toMatch(/\.hook\b/);
		for (const text of [raw, served]) {
			expect(text).not.toMatch(/\bhook\b/);
			expect(text).not.toContain("beforeSend");
			expect(text).not.toMatch(/\bMM_MODULE\b/);
		}
	});
});

describe("page properties (#389)", () => {
	const manual = { site: "mm_k", manual: true };
	it("cleans queued and manual views without leaking properties to another call", () => {
		const t = load({
			via: "module",
			init: manual,
			before: (m) =>
				m.page?.({
					page_id: "p_01",
					active: true,
					rank: 2,
					nested: { a: 1 },
					nan: Number.NaN,
				}),
		});
		t.module?.page?.();
		t.module?.page?.({ page_id: "p_02" });
		t.module?.track?.("outbound_click");
		expect(t.bodies().map((b) => b.properties)).toEqual([
			{ page_id: "p_01", active: true, rank: 2 },
			undefined,
			{ page_id: "p_02" },
			undefined,
		]);
	});
	it("drops a queued ID if history moves before another view is offered", () => {
		const t = load({ via: "module", init: null });
		t.module?.page?.({ page_id: "p_01" });
		push(t, "/second");
		t.module?.init?.(manual);
		expect(t.sent).toEqual([]);
	});
	it("leaves the script's no-argument page API unchanged", () => {
		const t = load({
			via: "script",
			attrs: { "data-site": "mm_k", "data-manual": "" },
		});
		t.api?.page?.({ page_id: "ignored" });
		expect(t.bodies()).toEqual([
			{ site: "mm_k", type: "pageview", url: `${PAGE}/pricing` },
		]);
	});
	it("drops a view queued before init when the path has changed", () => {
		const t = load({ via: "module", init: null });
		t.module?.page?.({ page_id: "p_01" });
		push(t, "/second");
		t.module?.page?.({ page_id: "p_02" });
		t.module?.init?.(manual);
		expect(t.bodies().map((b) => b.properties)).toEqual([{ page_id: "p_02" }]);
	});
	it("snapshots caller properties before init", () => {
		const t = load({ via: "module", init: null });
		const props = { page_id: "p_01" };
		t.module?.page?.(props);
		props.page_id = "changed";
		t.module?.init?.(manual);
		expect(t.bodies().map((b) => b.properties)).toEqual([{ page_id: "p_01" }]);
	});
	it("does not replay superseded views when returning to the same route before init", () => {
		const t = load({ via: "module", init: null });
		t.module?.page?.({ page_id: "old" });
		push(t, "/second");
		t.module?.page?.({ page_id: "p_02" });
		push(t, "/pricing");
		t.module?.page?.({ page_id: "p_01" });
		t.module?.init?.(manual);
		expect(t.bodies().map((b) => b.properties)).toEqual([{ page_id: "p_01" }]);
	});
	it("limits hooks to the page keys offered while allowing custom event rewrites", () => {
		const t = load({
			via: "module",
			init: {
				...manual,
				beforeSend: (event: Record<string, unknown>) => ({
					...event,
					properties: { page_id: "p_01", plan: "pro" },
				}),
			},
		});
		t.module?.page?.({ plan: "free", page_id: null });
		t.module?.page?.({ other: true });
		t.module?.track?.("signup", { other: true });
		expect(t.bodies().map((b) => b.properties)).toEqual([
			{ plan: "pro" },
			undefined,
			{ page_id: "p_01", plan: "pro" },
		]);
	});
	it("remembers a snapshot of just the current view across consent and prerender", () => {
		const t = load({
			via: "module",
			init: { ...manual, requireConsent: true },
			prerendering: true,
		});
		t.module?.page?.({ page_id: "p_01" });
		push(t, "/second");
		const props = { page_id: "p_02" };
		t.module?.page?.(props);
		props.page_id = "changed";
		t.module?.consent?.(true);
		expect(t.sent).toEqual([]);
		t.show();
		t.module?.consent?.(false);
		push(t, "/first");
		t.module?.page?.({ page_id: "p_01" });
		push(t, "/second");
		t.module?.page?.({ page_id: "p_02" });
		expect(t.sent).toHaveLength(1);
		t.module?.consent?.(true);
		t.module?.consent?.(true);
		expect(t.bodies().map((b) => [b.url, b.properties])).toEqual(
			Array(2).fill([`${PAGE}/second`, { page_id: "p_02" }]),
		);
	});
	it("drops stale pending data before a new route commits and clears excluded properties", () => {
		const t = load({
			via: "module",
			init: { ...manual, requireConsent: true, exclude: ["/hidden"] },
		});
		t.module?.page?.({ page_id: "p_01" });
		push(t, "/second");
		t.module?.consent?.(true);
		expect(t.sent).toEqual([]);
		t.module?.page?.({ page_id: "p_02" });
		t.module?.consent?.(false);
		push(t, "/hidden");
		t.module?.page?.({ page_id: "private" });
		t.module?.consent?.(true);
		expect(t.bodies().map((b) => b.properties)).toEqual([{ page_id: "p_02" }]);
	});
	it("does not offer absent properties to a hook, cleans its return and enforces the byte cap", () => {
		const seen: unknown[] = [];
		const t = load({
			via: "module",
			init: {
				...manual,
				beforeSend: (event: Record<string, unknown>) => {
					seen.push(event.properties);
					return { ...event, properties: { page_id: "rewritten", nested: {} } };
				},
			},
		});
		t.module?.page?.({});
		t.module?.page?.({ nested: {} });
		t.module?.page?.({ page_id: "p_01", nested: {} });
		expect(seen).toEqual([undefined, undefined, { page_id: "p_01" }]);
		expect(t.bodies().map((b) => b.properties)).toEqual([
			undefined,
			undefined,
			{ page_id: "rewritten" },
		]);
		const plain = load({ via: "module", init: manual });
		plain.module?.page?.({ page_id: "é".repeat(4096) });
		expect(plain.sent).toEqual([]);
	});
	it("does not offer a GPC or excluded page to beforeSend", () => {
		for (const gpc of [false, true]) {
			const seen: unknown[] = [];
			const t = load({
				via: "module",
				gpc,
				init: {
					...manual,
					exclude: gpc ? [] : ["/pricing"],
					beforeSend: (e: unknown) => {
						seen.push(e);
						return e;
					},
				},
			});
			t.module?.consent?.(true);
			t.module?.page?.({ page_id: "hidden" });
			expect(seen).toEqual([]);
			expect(t.sent).toEqual([]);
		}
	});
});
