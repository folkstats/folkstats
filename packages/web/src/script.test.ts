import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { load, type Options, PAGE } from "../test/fake-page.js";

describe("browser automation evidence (#112)", () => {
	it("omits the field on an ordinary browser", () => {
		expect(
			load({
				automation: { webdriver: false, userAgent: "Mozilla/5.0 Chrome/123.0" },
			}).bodies()[0],
		).not.toHaveProperty("automation");
	});
	it("reads neither sign before consent or under GPC and sends only the names once", () => {
		let reads = 0;
		const automation = {
			get webdriver() {
				reads++;
				return true;
			},
			get userAgent() {
				reads++;
				return "private HeadlessChrome/123.0";
			},
		};
		const t = load({
			automation,
			attrs: { "data-site": "mm_k", "data-require-consent": "" },
		});
		t.api?.track?.("x");
		expect(t.sent).toHaveLength(0);
		expect(load({ automation, gpc: true }).sent).toHaveLength(0);
		expect(reads).toBe(0);
		t.api?.consent?.(true);
		t.api?.track?.("x");
		t.api?.page?.();
		expect(t.bodies()[0].automation).toEqual(["webdriver", "headless"]);
		expect(
			t
				.bodies()
				.slice(1)
				.map((body) => body.automation),
		).toEqual([undefined, undefined]);
		expect(JSON.stringify(t.bodies())).not.toContain("private");
		expect(reads).toBe(2);
	});
	it("checks each sign independently on the first event, even before a manual page view", () => {
		for (const webdriver of [false, true]) {
			const t = load({
				automation: {
					webdriver,
					userAgent: webdriver ? "Chrome/123" : "HeadlessChrome/123",
				},
				attrs: { "data-site": "mm_k", "data-manual": "" },
			});
			t.api?.track?.("first");
			expect(t.bodies()[0]).toMatchObject({
				name: "first",
				automation: [webdriver ? "webdriver" : "headless"],
			});
		}
	});
});

describe("the tracker script, page views", () => {
	it("sends one beacon to /api/event on the origin the script came from", () => {
		const { sent } = load({
			src: "https://stats.example.test:8443/script.js?v=1",
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]?.via).toBe("beacon");
		expect(sent[0]?.url).toBe("https://stats.example.test:8443/api/event");
	});

	it("sends the site key, the type and the page address, and nothing else", () => {
		const t = load({ attrs: { "data-site": "mm_abc123" } });
		expect(t.bodies()).toEqual([
			{
				site: "mm_abc123",
				type: "pageview",
				url: "https://shop.example.test/pricing",
			},
		]);
		// A string body, so the browser sends text/plain and no preflight.
		expect(typeof t.sent[0]?.body).toBe("string");
	});

	it("sends the referrer as origin plus path, and only when there is one", () => {
		const withRef = load({
			referrer: "https://search.example.test/results?q=secret#frag",
		});
		expect(withRef.bodies()[0].referrer).toBe(
			"https://search.example.test/results",
		);
		for (const referrer of ["", "not a url", "javascript:alert(1)"]) {
			expect(load({ referrer }).bodies()[0], referrer).not.toHaveProperty(
				"referrer",
			);
		}
	});

	it("leaves the fragment of the page behind, and sends the host and the path", () => {
		// The fake location throws when the fragment or the whole address is
		// read, so reaching here means neither was read.
		const t = load({ origin: "https://shop.example.test:8443", path: "/a/b" });
		expect(t.bodies()[0].url).toBe("https://shop.example.test:8443/a/b");
	});

	it("reads no cookie and no storage, and sets none", () => {
		// Each of those throws in the fake page.
		const t = load({});
		expect(t.errors).toEqual([]);
		t.api?.track?.("x", { a: 1 });
		expect(t.sent).toHaveLength(2);
	});

	it("has no unload or beforeunload handler, so the page can be cached", () => {
		const t = load({});
		expect([...t.listeners.keys()].sort()).not.toContain("unload");
		expect([...t.listeners.keys()].sort()).not.toContain("beforeunload");
	});

	it("falls back to fetch with keepalive and no preflight when the beacon is missing, refused or throws", () => {
		for (const beacon of ["missing", "refuses", "throws"] as const) {
			const { sent } = load({ beacon });
			const last = sent[sent.length - 1];
			expect(last?.via, beacon).toBe("fetch");
			expect(last?.url, beacon).toBe("http://a.test/api/event");
			expect(last?.init, beacon).toEqual({
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: last?.body,
				keepalive: true,
				mode: "no-cors",
				credentials: "omit",
			});
		}
	});
});

describe("the tracker script, settings", () => {
	it("does nothing at all without a data-site attribute or with an empty one", () => {
		for (const attrs of [{}, { "data-site": "" }] as Record<string, string>[]) {
			const t = load({ attrs });
			expect(t.sent).toEqual([]);
			expect(t.api).toBeUndefined();
			expect(t.listeners.size).toBe(0);
			// It did not wrap history either.
			expect(String(t.history.pushState)).not.toContain("pageview");
			expect(Object.hasOwn(t.window, "folkstats")).toBe(false);
			expect(Object.hasOwn(t.window, "moltedMetrics")).toBe(false);
		}
	});

	it("sends nothing when it does not know where it came from", () => {
		expect(load({ src: null }).sent).toEqual([]);
		expect(load({ src: "" }).sent).toEqual([]);
		expect(load({ src: "not a url" }).sent).toEqual([]);
	});

	it("uses data-endpoint when it is an http or https address, and the script's own origin otherwise", () => {
		const endpoint = (value: string) =>
			load({ attrs: { "data-site": "mm_k", "data-endpoint": value } }).sent[0]
				?.url;
		expect(endpoint("https://collect.example.test/e")).toBe(
			"https://collect.example.test/e",
		);
		// A relative value is the page's own origin, as a first party rewrite is.
		expect(endpoint("/stats/e")).toBe("https://shop.example.test/stats/e");
		for (const bad of [
			"javascript:alert(1)",
			"data:text/plain,x",
			"ftp://x.test/",
			"http://",
			"",
		]) {
			expect(endpoint(bad), bad).toBe("http://a.test/api/event");
		}
	});

	it("data-manual sends no page view, no route view and no restore view, and still tracks", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		expect(t.sent).toEqual([]);
		expect(t.historyCalls).toEqual([]);
		(t.history.pushState as (...a: unknown[]) => unknown)(null, "", "/next");
		t.fire("popstate");
		t.fire("pageshow", { persisted: true });
		expect(t.sent).toEqual([]);
		t.api?.track?.("signup");
		t.api?.page?.();
		expect(t.bodies().map((b) => b.type)).toEqual(["event", "pageview"]);
	});

	it("never evaluates a value from the tag", () => {
		const t = load({
			attrs: { "data-site": "<img src=x onerror=alert(1)>" },
		});
		expect(t.bodies()[0].site).toBe("<img src=x onerror=alert(1)>");
	});
});

describe("the tracker script, the API", () => {
	it("track sends a custom event and returns at once with nothing", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		const result = t.api?.track?.("signup", {
			plan: "pro",
			seats: 3,
			trial: true,
		});
		expect(result).toBeUndefined();
		expect(t.bodies()).toEqual([
			{
				site: "mm_k",
				type: "event",
				name: "signup",
				url: "https://shop.example.test/pricing",
				properties: { plan: "pro", seats: 3, trial: true },
			},
		]);
	});

	it("track drops what the server would refuse and keeps the rest", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		t.api?.track?.("a", {
			ok: "yes",
			nested: { no: 1 },
			list: [1],
			nothing: null,
			missing: undefined,
			nan: Number.NaN,
			inf: Number.POSITIVE_INFINITY,
			fn: () => 1,
			zero: 0,
		});
		expect(t.bodies()[0].properties).toEqual({ ok: "yes", zero: 0 });
		// Not a name, or no name, and nothing is sent.
		t.api?.track?.("");
		t.api?.track?.(undefined);
		t.api?.track?.({ name: "x" });
		t.api?.track?.(42);
		expect(t.sent).toHaveLength(1);
	});

	it("track sends no properties key for properties that are not an object", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		t.api?.track?.("a", "text");
		t.api?.track?.("b", null);
		t.api?.track?.("c", ["x"]);
		for (const body of t.bodies())
			expect(body).not.toHaveProperty("properties");
	});

	it("sends nothing over the payload cap, and sends a body exactly at it", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		// The core package holds the cap. The script carries its own copy, so
		// this reads the number from the source and compares.
		const core = readFileSync(
			new URL("../../core/src/event.ts", import.meta.url),
			"utf8",
		);
		const cap = Number(/MAX_PAYLOAD_BYTES = (\d+)/.exec(core)?.[1]);
		expect(cap).toBe(8192);
		const body = (filler: number) => {
			const props: Record<string, string> = {};
			for (let i = 0; i < 15; i++) props[`k${i}`] = "x".repeat(500);
			props.last = "y".repeat(filler);
			return props;
		};
		t.api?.track?.("probe", body(0));
		const base = t.sent[0]?.body.length ?? 0;
		expect(base).toBeGreaterThan(7000);
		expect(base).toBeLessThan(cap);
		t.api?.track?.("probe", body(cap - base));
		expect(t.sent[1]?.body.length).toBe(cap);
		// Optional evidence never displaces a full-sized first event (#112).
		const marked = load({
			attrs: { "data-site": "mm_k", "data-manual": "" },
			automation: { webdriver: true, userAgent: "HeadlessChrome/123" },
		});
		marked.api?.track?.("probe", body(cap - base));
		expect(marked.sent[0]?.body).toBe(t.sent[1]?.body);
		t.api?.track?.("probe", body(cap - base + 1));
		expect(t.sent).toHaveLength(2);
	});

	it("counts the cap in bytes, not in characters", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		// 3000 characters of three bytes each is over the cap by bytes only.
		t.api?.track?.("wide", {
			a: "€".repeat(500),
			b: "€".repeat(500),
			c: "€".repeat(500),
			d: "€".repeat(500),
			e: "€".repeat(500),
			f: "€".repeat(500),
		});
		expect(t.sent).toEqual([]);
	});

	it("page sends a page view for the current page", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		expect(t.api?.page?.()).toBeUndefined();
		expect(t.bodies()[0]).toEqual({
			site: "mm_k",
			type: "pageview",
			url: "https://shop.example.test/pricing",
		});
	});

	it("reset forgets the referrer it carries", () => {
		const t = load({ referrer: "https://search.example.test/r" });
		t.api?.reset?.();
		t.api?.page?.();
		expect(t.bodies()[0].referrer).toBe("https://search.example.test/r");
		expect(t.bodies()[1]).not.toHaveProperty("referrer");
	});

	it("reset marks the next event it sends, and only that one (#79)", () => {
		const t = load({});
		expect(t.bodies()[0]).not.toHaveProperty("reset");
		t.api?.reset?.();
		t.api?.track?.("signup");
		t.api?.page?.();
		expect(t.bodies()[1]).toMatchObject({ type: "event", reset: true });
		expect(t.bodies()[2]).not.toHaveProperty("reset");
		// Twice in a row is still one mark.
		t.api?.reset?.();
		t.api?.reset?.();
		t.api?.page?.();
		t.api?.page?.();
		expect(t.bodies()[3]?.reset).toBe(true);
		expect(t.bodies()[4]).not.toHaveProperty("reset");
	});

	it("keeps the reset mark for the first event that leaves the page", () => {
		const t = load({
			attrs: { "data-site": "mm_k", "data-exclude": "/admin/*" },
		});
		t.api?.reset?.();
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/admin/x");
		t.api?.track?.("hidden");
		t.api?.track?.("x".repeat(9000));
		t.api?.track?.("big", { v: "y".repeat(8000), w: "z".repeat(500) });
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/back");
		expect(t.bodies().map((b) => [b.url, b.reset])).toEqual([
			["https://shop.example.test/pricing", undefined],
			["https://shop.example.test/back", true],
		]);
	});

	it("ids gives a promise, sends no event and throws nothing (#54, see ids.test.ts)", () => {
		const t = load({});
		const before = t.sent.length;
		expect(typeof t.api?.ids).toBe("function");
		expect(() => t.api?.ids?.("a", "b")).not.toThrow();
		const given = t.api?.ids?.() as { then?: unknown } | undefined;
		expect(typeof given?.then).toBe("function");
		expect(t.sent).toHaveLength(before);
	});

	it("is an own property of window, callable by name as well", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		expect(Object.hasOwn(t.window, "folkstats")).toBe(true);
		expect(Object.hasOwn(t.window, "moltedMetrics")).toBe(true);
		(t.api as unknown as (...a: unknown[]) => void)("track", "vianame", {
			a: 1,
		});
		(t.api as unknown as (...a: unknown[]) => void)("constructor", "x");
		(t.api as unknown as (...a: unknown[]) => void)("nonsense");
		(t.api as unknown as (...a: unknown[]) => void)();
		expect(t.bodies().map((b) => b.name)).toEqual(["vianame"]);
	});
});

describe("identify (#83)", () => {
	it("sends the user id and the proof as an identify, with nothing of the page", () => {
		const t = load({ referrer: "https://a.test/from" });
		const proof = "v1.1765274400.proof-made-by-the-backend";
		t.api?.identify?.("acct_1", proof);
		expect(t.bodies().slice(1)).toEqual([
			{ site: "mm_testkey", type: "identify", user_id: "acct_1", proof },
		]);
		expect(t.sent[1]?.via).toBe("beacon");
	});

	it("sends the traits the page gives with an identify, and leaves out what the server would refuse (#178)", () => {
		const t = load({});
		t.api?.identify?.("acct_1", "v1.1.x", {
			plan: "pro",
			seats: 3,
			trial: true,
			nested: { a: 1 },
			list: ["a"],
			gone: undefined,
			never: null,
			big: Number.POSITIVE_INFINITY,
		});
		expect(t.bodies().slice(1)).toEqual([
			{
				site: "mm_testkey",
				type: "identify",
				user_id: "acct_1",
				proof: "v1.1.x",
				traits: { plan: "pro", seats: 3, trial: true },
			},
		]);
	});

	it("leaves out each trait the server would refuse, so the identify still goes with the rest (review of #178)", () => {
		const t = load({});
		const traits: Record<string, unknown> = {
			plan: "pro",
			long: "v".repeat(201),
			fits: "v".repeat(200),
			nul: "a\u0000b",
			lone: "a\ud800b",
			pair: "a\ud83d\ude00b",
			["k".repeat(65)]: 1,
			["k".repeat(64)]: 2,
		};
		for (let i = 0; i < 20; i++) traits[`n${i}`] = i;
		t.api?.identify?.("acct_1", "v1.1.x", traits);
		const sent = t.bodies()[1]?.traits as Record<string, unknown>;
		const kept = [
			"plan",
			"fits",
			"pair",
			"k".repeat(64),
			...Array.from({ length: 16 }, (_, i) => `n${i}`),
		];
		expect(Object.keys(sent)).toEqual(kept);
		expect(sent.plan).toBe("pro");
	});

	it("sends no traits key when the traits are not an object or hold nothing it keeps (#178)", () => {
		const t = load({});
		for (const traits of [undefined, null, "plan", 7, ["a"], {}, { a: {} }]) {
			t.api?.identify?.("acct_1", "v1.1.x", traits);
		}
		const sent = t.bodies().slice(1);
		expect(sent).toHaveLength(7);
		for (const body of sent) expect(body).not.toHaveProperty("traits");
	});

	it("sends an identify with no proof too, which the server refuses and counts", () => {
		const t = load({});
		t.api?.identify?.("acct_1");
		t.api?.identify?.("acct_2", 42);
		expect(t.bodies().slice(1)).toEqual([
			{ site: "mm_testkey", type: "identify", user_id: "acct_1" },
			{ site: "mm_testkey", type: "identify", user_id: "acct_2" },
		]);
	});

	it("sends nothing for a user id that is not a string or is empty, and throws nothing", () => {
		const t = load({});
		for (const user of [undefined, "", 7, null, {}, ["a"]]) {
			expect(() => t.api?.identify?.(user, "v1.1.x")).not.toThrow();
		}
		expect(t.bodies()).toHaveLength(1);
	});

	it("waits while the page is prerendering, and goes out once after the page view when the page is shown (review of #83)", () => {
		const t = load({ prerendering: true });
		t.api?.identify?.("acct_1", "v1.1.x");
		expect(t.sent).toEqual([]);
		t.show();
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview", "identify"]);
		t.fire("prerenderingchange");
		t.api?.page?.();
		expect(t.bodies().map((b) => b.type)).toEqual([
			"pageview",
			"identify",
			"pageview",
		]);
	});

	it("waits in manual mode until the page sends its page view, then goes out once (review of #83)", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-manual": "" } });
		t.api?.identify?.("acct_1", "v1.1.x");
		t.api?.track?.("before");
		expect(t.bodies().map((b) => b.type)).toEqual(["event"]);
		t.api?.page?.();
		expect(t.bodies().map((b) => b.type)).toEqual([
			"event",
			"pageview",
			"identify",
		]);
		// Once a page view has gone out, an identify goes at once.
		t.api?.identify?.("acct_2", "v1.1.y");
		expect(t.bodies().at(-1)).toMatchObject({
			type: "identify",
			user_id: "acct_2",
		});
	});

	it("leaves the reset mark for the next event", () => {
		const t = load({});
		t.api?.reset?.();
		t.api?.identify?.("acct_1", "v1.1.x");
		t.api?.track?.("after");
		expect(
			t
				.bodies()
				.slice(1)
				.map((b) => [b.type, b.reset]),
		).toEqual([
			["identify", undefined],
			["event", true],
		]);
	});
});

describe("the tracker script, the queue", () => {
	const stub = () => {
		const f = (...args: unknown[]) => {
			// The shape of the documented snippet.
			const g = f as unknown as { q?: unknown[] };
			g.q = g.q ?? [];
			g.q.push(args);
		};
		return f;
	};

	it("shares the Folkstats tracker and its consent decision with legacy callers (#512)", () => {
		const early = stub();
		early("track", "before");
		early("consent", true);
		early("track", "after");
		const t = load({
			attrs: { "data-site": "mm_k", "data-require-consent": "" },
			folkstats: early,
		});
		expect(t.window.folkstats).toBe(t.window.moltedMetrics);
		(t.window.moltedMetrics as typeof early)("consent", false);
		t.api?.track?.("withdrawn");
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"after",
		]);
	});

	it("replays both early queues once and starts one tracker (#512)", () => {
		const old = stub();
		const current = stub();
		old("track", "old");
		current("track", "current");
		const t = load({ existing: old, folkstats: current });
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/next");
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"old",
			"current",
			"pageview",
		]);
	});

	it("replays a shared queue only once even with two wrappers (#512)", () => {
		const q = [["track", "shared"]];
		const t = load({
			existing: Object.assign(stub(), { q }),
			folkstats: Object.assign(stub(), { q }),
		});
		expect(t.window.folkstats).toBe(t.window.moltedMetrics);
		expect(t.bodies().map((b) => b.name ?? b.type)).toEqual([
			"pageview",
			"shared",
		]);
	});

	it("does not grant early actions from an independent queue (#512)", () => {
		for (const legacyGrant of [true, false]) {
			const old = stub();
			const current = stub();
			const actions = legacyGrant ? current : old;
			const choice = legacyGrant ? old : current;
			actions("track", "before");
			actions("page");
			actions("identify", "acct_1");
			actions("reset");
			choice("consent", true);
			const t = load({
				existing: old,
				folkstats: current,
				attrs: { "data-site": "mm_k", "data-require-consent": "" },
			});
			t.api?.track?.("after");
			expect(t.bodies().map((b) => [b.name ?? b.type, b.reset])).toEqual([
				["pageview", true],
				["after", undefined],
			]);
		}
	});

	it("waits for a fresh grant if the two early queues disagree on consent (#512)", () => {
		for (const first of [true, false]) {
			const old = stub();
			const current = stub();
			old("reset");
			old("consent", first);
			old("track", "old");
			current("consent", !first);
			current("track", "current");
			const t = load({
				existing: old,
				folkstats: current,
				attrs: { "data-site": "mm_k", "data-require-consent": "" },
			});
			expect(t.sent).toEqual([]);
			t.api?.consent?.(true);
			expect(t.bodies().map((b) => [b.type, b.reset])).toEqual([
				["pageview", true],
			]);
		}
	});

	it("replays an identify queued before it loaded after the first page view, so the session exists (#83)", () => {
		const early = stub();
		early("identify", "acct_1", "v1.1.x");
		const t = load({ existing: early });
		expect(t.bodies().map((b) => [b.type, b.user_id])).toEqual([
			["pageview", undefined],
			["identify", "acct_1"],
		]);
	});

	it("replays calls made before it loaded, in order, after the page view", () => {
		const early = stub();
		early("track", "first", { n: 1 });
		early("page");
		early("track", "third");
		const t = load({ existing: early });
		expect(t.bodies().map((b) => [b.type, b.name])).toEqual([
			["pageview", undefined],
			["event", "first"],
			["pageview", undefined],
			["event", "third"],
		]);
		expect(t.api).not.toBe(early);
	});

	it("applies a reset queued before it loaded to its first page view, and only once (#79)", () => {
		const early = stub();
		early("track", "before");
		early("reset");
		early("track", "after");
		const t = load({ existing: early, referrer: "https://a.test/signed-in" });
		expect(
			t.bodies().map((b) => [b.type, b.name, b.reset, b.referrer]),
		).toEqual([
			["pageview", undefined, true, undefined],
			["event", "before", undefined, undefined],
			["event", "after", undefined, undefined],
		]);
	});

	it("keeps a queued reset for the first event in manual mode", () => {
		const early = stub();
		early("reset");
		early("track", "first");
		const t = load({
			attrs: { "data-site": "mm_k", "data-manual": "" },
			existing: early,
		});
		expect(t.bodies().map((b) => [b.name, b.reset])).toEqual([["first", true]]);
	});

	it("replays arguments objects and ignores entries it does not understand", () => {
		const early = stub() as unknown as { q: unknown[] };
		(early as unknown as (...args: unknown[]) => void)("track", "kept");
		early.q.push(null, 7, "text", [], [null], ["constructor"], ["track"]);
		early.q.push(() => 1);
		const t = load({
			attrs: { "data-site": "mm_k", "data-manual": "" },
			existing: early,
		});
		expect(t.bodies().map((b) => b.name)).toEqual(["kept"]);
	});

	it("is not confused by a q that is not an array", () => {
		const fake = Object.assign(() => 0, { q: { length: 5 } });
		expect(() => load({ existing: fake })).not.toThrow();
		expect(load({ existing: fake }).bodies()).toHaveLength(1);
	});

	it("installs itself over something that is not a queue, such as an element", () => {
		const element = {
			nodeName: "DIV",
			id: "moltedMetrics",
			q: [["track", "x"]],
		};
		const t = load({ existing: element });
		expect(typeof t.api?.track).toBe("function");
		expect(t.api).not.toBe(element);
		expect(t.bodies()).toHaveLength(1);
		expect(t.bodies()[0].type).toBe("pageview");
	});
});

describe("consent (#93)", () => {
	const WAIT = { "data-site": "mm_k", "data-require-consent": "" };
	const stub = () => {
		const f = (...args: unknown[]) => {
			const g = f as unknown as { q?: unknown[] };
			g.q = g.q ?? [];
			g.q.push(args);
		};
		return f;
	};

	it("with data-require-consent sends nothing before consent(true), page views, events and identify alike", () => {
		const t = load({ attrs: WAIT });
		t.api?.track?.("before", { a: 1 });
		t.api?.identify?.("acct_1", "v1.1.x");
		t.api?.page?.();
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/next");
		t.api?.reset?.();
		expect(t.sent).toEqual([]);
		expect(t.errors).toEqual([]);
	});

	it("takes any value of the attribute as a request to wait, the empty one and false included", () => {
		for (const value of ["", "true", "false", "no"]) {
			const t = load({
				attrs: { "data-site": "mm_k", "data-require-consent": value },
			});
			t.api?.track?.("x");
			expect(t.sent, value).toEqual([]);
		}
	});

	it("after consent(true) sends the held page view once, then events, each with consent true", () => {
		const t = load({ attrs: WAIT });
		t.api?.track?.("dropped");
		t.api?.consent?.(true);
		t.api?.track?.("kept");
		t.api?.consent?.(true);
		expect(t.bodies().map((b) => [b.type, b.name, b.consent])).toEqual([
			["pageview", undefined, true],
			["event", "kept", true],
		]);
	});

	it("sends a held identify after the page view that consent lets out, with consent true", () => {
		const t = load({ attrs: WAIT });
		t.api?.identify?.("acct_1", "v1.1.x");
		t.api?.consent?.(true);
		expect(t.bodies().map((b) => [b.type, b.consent])).toEqual([
			["pageview", true],
			["identify", true],
		]);
	});

	it("consent(false), or anything that is not true, stops it again", () => {
		for (const refusal of [[false], [], ["true"], [1], [null]]) {
			const t = load({ attrs: WAIT });
			t.api?.consent?.(true);
			t.api?.consent?.(...refusal);
			t.api?.track?.("after");
			t.api?.identify?.("acct_1", "v1.1.x");
			(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/next");
			expect(
				t.bodies().map((b) => b.type),
				JSON.stringify(refusal),
			).toEqual(["pageview"]);
		}
	});

	it("does not send a page view twice when consent is taken back and given again on one page", () => {
		const t = load({ attrs: WAIT });
		t.api?.consent?.(true);
		t.api?.consent?.(false);
		t.api?.consent?.(true);
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview"]);
	});

	it("sends the page the visitor is on when consent comes after a route change", () => {
		const t = load({ attrs: WAIT, path: "/a" });
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/b");
		t.api?.consent?.(true);
		expect(t.bodies().map((b) => b.url)).toEqual([`${PAGE}/b`]);
	});

	it("in manual mode sends nothing on consent until the page asks for a page view", () => {
		const t = load({ attrs: { ...WAIT, "data-manual": "" } });
		t.api?.consent?.(true);
		expect(t.sent).toEqual([]);
		t.api?.page?.();
		expect(t.bodies().map((b) => [b.type, b.consent])).toEqual([
			["pageview", true],
		]);
	});

	it("marks events with consent true once consent is given, also without the attribute", () => {
		const t = load({});
		t.api?.track?.("before");
		t.api?.consent?.(true);
		t.api?.track?.("after");
		expect(t.bodies().map((b) => [b.name, b.consent])).toEqual([
			[undefined, undefined],
			["before", undefined],
			["after", true],
		]);
	});

	it("lets the last queued consent decide the first page view, and replays the queue under the consent each entry saw (review of #93)", () => {
		const early = stub();
		early("track", "queued_before");
		early("consent", true);
		early("track", "queued_after");
		const t = load({ attrs: WAIT, existing: early });
		expect(t.bodies().map((b) => [b.type, b.name, b.consent])).toEqual([
			["pageview", undefined, true],
			["event", "queued_after", true],
		]);
	});

	it("gives a queued track the same answer as a live one, whichever loads first (review of #93)", () => {
		const early = stub();
		early("track", "before_consent", { a: 1 });
		early("consent", true);
		const queued = load({ attrs: WAIT, existing: early });
		const live = load({ attrs: WAIT });
		live.api?.track?.("before_consent", { a: 1 });
		live.api?.consent?.(true);
		const shape = (t: ReturnType<typeof load>) =>
			t.bodies().map((b) => [b.type, b.name, b.consent]);
		expect(shape(queued)).toEqual([["pageview", undefined, true]]);
		expect(shape(queued)).toEqual(shape(live));
	});

	it("sends a track queued between a queued grant and a queued refusal, holds the first page view, and skips what came after (review of #93)", () => {
		const early = stub();
		early("consent", true);
		early("track", "x");
		early("consent", false);
		early("track", "y");
		const t = load({ attrs: WAIT, existing: early });
		expect(t.bodies().map((b) => [b.type, b.name, b.consent])).toEqual([
			["event", "x", true],
		]);
		// The page view waits for the consent tool, as on a live page.
		t.api?.consent?.(true);
		expect(
			t
				.bodies()
				.map((b) => [b.type, b.consent])
				.at(-1),
		).toEqual(["pageview", true]);
	});

	it("holds a queued identify until a queued consent lets it out, as a live page does (review of #93)", () => {
		const early = stub();
		early("identify", "acct_1", "v1.1.x");
		early("consent", true);
		const t = load({ attrs: WAIT, existing: early });
		expect(t.bodies().map((b) => [b.type, b.consent])).toEqual([
			["pageview", true],
			["identify", true],
		]);
	});

	it("holds the page view of a page restored from the back-forward cache until consent is called again (review of #93)", () => {
		const t = load({ attrs: WAIT });
		t.api?.consent?.(true);
		const before = t.sent.length;
		t.fire("pageshow", { persisted: true });
		t.api?.track?.("restored");
		expect(t.sent.length).toBe(before);
		t.api?.consent?.(true);
		expect(
			t
				.bodies()
				.slice(before)
				.map((b) => [b.type, b.consent]),
		).toEqual([["pageview", true]]);
	});

	it("still sends the restored page view at once on a tag that does not wait", () => {
		const t = load({});
		t.fire("pageshow", { persisted: true });
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview", "pageview"]);
	});

	it("forgets a held identify on reset, so a signed-out user is never linked after consent (review of #93)", () => {
		const t = load({ attrs: WAIT });
		t.api?.identify?.("acct_old", "v1.1.x");
		t.api?.reset?.();
		t.api?.consent?.(true);
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview"]);
		expect(t.bodies()[0]?.reset).toBe(true);
	});

	it("stores nothing and remembers nothing, so a new page load waits again", () => {
		// Storage and cookies throw in the fake page.
		const first = load({ attrs: WAIT });
		first.api?.consent?.(true);
		expect(first.errors).toEqual([]);
		expect(first.sent).toHaveLength(1);
		const second = load({ attrs: WAIT });
		second.api?.track?.("x");
		expect(second.sent).toEqual([]);
	});
});

describe("Global Privacy Control (#93)", () => {
	it("sends nothing when navigator.globalPrivacyControl is true, and consent(true) does not change that", () => {
		for (const attrs of [
			{ "data-site": "mm_k" } as Record<string, string>,
			{ "data-site": "mm_k", "data-require-consent": "" },
			{ "data-site": "mm_k", "data-respect-gpc": "" },
			{ "data-site": "mm_k", "data-respect-gpc": "true" },
		]) {
			const t = load({ attrs, gpc: true });
			t.api?.consent?.(true);
			t.api?.track?.("x");
			t.api?.identify?.("acct_1", "v1.1.x");
			t.api?.page?.();
			expect(t.sent, JSON.stringify(attrs)).toEqual([]);
		}
	});

	it("sends nothing at all with the signal on, whatever the page calls or however it moves (review of #93)", () => {
		// Only the exact value false turns the check off, so FALSE does not.
		const t = load({
			gpc: true,
			attrs: { "data-site": "mm_k", "data-respect-gpc": "FALSE" },
		});
		t.api?.consent?.(true);
		t.api?.identify?.("a", "v1.1.x");
		t.api?.track?.("e");
		t.api?.page?.();
		t.fire("pageshow", { persisted: true });
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/next");
		t.fire("popstate");
		expect(t.sent).toEqual([]);
	});

	it("sends as before when the property is false, missing, or anything but true", () => {
		for (const gpc of [false, undefined, 1, "true", null]) {
			const t = load({ gpc });
			expect(
				t.bodies().map((b) => b.type),
				String(gpc),
			).toEqual(["pageview"]);
		}
		expect(load({}).sent).toHaveLength(1);
	});

	it('sends when the tag says data-respect-gpc="false", and still waits for consent when asked to', () => {
		const t = load({
			attrs: { "data-site": "mm_k", "data-respect-gpc": "false" },
			gpc: true,
		});
		expect(t.bodies().map((b) => b.type)).toEqual(["pageview"]);
		const waits = load({
			attrs: {
				"data-site": "mm_k",
				"data-respect-gpc": "false",
				"data-require-consent": "",
			},
			gpc: true,
		});
		expect(waits.sent).toEqual([]);
		waits.api?.consent?.(true);
		expect(waits.bodies().map((b) => [b.type, b.consent])).toEqual([
			["pageview", true],
		]);
	});
});

describe("the tracker script, route changes", () => {
	const push = (t: ReturnType<typeof load>, to: string) =>
		(t.history.pushState as (...a: unknown[]) => unknown)({ s: 1 }, "", to);
	const replace = (t: ReturnType<typeof load>, to: string) =>
		(t.history.replaceState as (...a: unknown[]) => unknown)({ s: 1 }, "", to);

	it("sends a page view when pushState or replaceState changes the path", () => {
		const t = load({});
		push(t, "/docs");
		replace(t, "/docs/intro");
		expect(t.bodies().map((b) => b.url)).toEqual([
			"https://shop.example.test/pricing",
			"https://shop.example.test/docs",
			"https://shop.example.test/docs/intro",
		]);
	});

	it("carries the previous page as the referrer after a route change", () => {
		const t = load({ referrer: "https://search.example.test/r?q=1" });
		push(t, "/docs");
		expect(t.bodies()[1].referrer).toBe("https://shop.example.test/pricing");
	});

	it("sends nothing when only the query or the fragment changes", () => {
		const t = load({});
		push(t, "/pricing?plan=pro");
		push(t, "/pricing#faq");
		replace(t, "/pricing?x=1#y");
		expect(t.sent).toHaveLength(1);
	});

	it("keeps the original's this, arguments and return value", () => {
		const t = load({});
		const history = t.history as Record<string, (...a: unknown[]) => unknown>;
		const result = history.pushState?.call(history, "state", "title", "/a");
		expect(result).toBe("pushState-result");
		expect(t.historyCalls[0]?.self).toBe(history);
		expect(t.historyCalls[0]?.args).toEqual(["state", "title", "/a"]);
	});

	it("survives another library wrapping history after it, and before it", () => {
		const t = load({});
		const ours = t.history.pushState as (...a: unknown[]) => unknown;
		let theirs = 0;
		t.history.pushState = function (this: unknown, ...args: unknown[]) {
			theirs++;
			return ours.apply(this, args);
		};
		(t.history.pushState as (...a: unknown[]) => unknown)(null, "", "/x");
		expect(theirs).toBe(1);
		expect(t.bodies()).toHaveLength(2);
	});

	it("sends a page view on popstate when the path changed, and not when it did not", () => {
		const t = load({});
		push(t, "/docs");
		t.moveTo("/pricing");
		t.fire("popstate");
		t.fire("popstate");
		expect(t.bodies().map((b) => b.url)).toEqual([
			"https://shop.example.test/pricing",
			"https://shop.example.test/docs",
			"https://shop.example.test/pricing",
		]);
	});

	it("does not break the page when the history methods cannot be replaced", () => {
		const t = load({ freezeHistory: true });
		expect(t.errors).toEqual([]);
		expect(t.bodies()).toHaveLength(1);
		// popstate still works.
		t.moveTo("/else");
		t.fire("popstate");
		expect(t.bodies()).toHaveLength(2);
	});

	it("does not throw when the original history method throws", () => {
		// The page's own call must behave as it did without the script: the
		// error reaches the page, and no page view is sent for a change that
		// did not happen.
		const t = load({ historyThrows: true });
		expect(() =>
			(t.history.pushState as (...a: unknown[]) => unknown)(null, "", "/x"),
		).toThrow("SecurityError");
		expect(t.sent).toHaveLength(1);
	});
});

describe("the tracker script, prerendering and the cache", () => {
	it("sends no page view while prerendering, and one when the page is shown", () => {
		const t = load({ prerendering: true });
		expect(t.sent).toEqual([]);
		t.show();
		expect(t.bodies()).toHaveLength(1);
		expect(t.bodies()[0].type).toBe("pageview");
		t.fire("prerenderingchange");
		expect(t.bodies()).toHaveLength(1);
	});

	it("sends no route page view while prerendering either", () => {
		const t = load({ prerendering: true });
		(t.history.pushState as (...a: unknown[]) => unknown)(null, "", "/next");
		expect(t.sent).toEqual([]);
		t.show();
		// One page view, for where the visitor is now.
		expect(t.bodies().map((b) => b.url)).toEqual([
			"https://shop.example.test/next",
		]);
	});

	it("sends a page view when the page comes back from the back-forward cache", () => {
		const t = load({});
		t.fire("pageshow", { persisted: false });
		expect(t.sent).toHaveLength(1);
		t.fire("pageshow", { persisted: true });
		expect(t.sent).toHaveLength(2);
		expect(t.bodies()[1].type).toBe("pageview");
	});

	it("behaves as before where document.prerendering does not exist", () => {
		const t = load({});
		expect(t.sent).toHaveLength(1);
	});
});

describe("the tracker script, hostile pages", () => {
	const cases: [string, Options][] = [
		["no fetch and no beacon", { beacon: "missing", fetchMode: "missing" }],
		[
			"a beacon that throws and no fetch",
			{ beacon: "throws", fetchMode: "missing" },
		],
		[
			"a beacon that throws and a fetch that throws",
			{ beacon: "throws", fetchMode: "throws" },
		],
		["a blocked endpoint", { beacon: "refuses", fetchMode: "rejects" }],
		["a frozen window", { freezeWindow: true }],
		["history methods that are not writable", { freezeHistory: true }],
		["no current script", { src: null }],
		["an attribute read that throws", { attributeThrows: true }],
		["a window that refuses listeners", { noWindowListeners: true }],
		[
			"a queue that throws",
			{
				existing: new Proxy(() => 0, {
					get() {
						throw new Error("proxy");
					},
				}),
			},
		],
	];

	for (const [label, options] of cases) {
		it(`throws nothing into the page with ${label}`, () => {
			const t = load(options);
			expect(t.errors).toEqual([]);
			// Whatever the API is, calling it throws nothing.
			for (const name of [
				"track",
				"page",
				"reset",
				"identify",
				"ids",
				"consent",
			]) {
				expect(() => t.api?.[name]?.("x", { a: 1 }), name).not.toThrow();
			}
		});
	}

	it("still sends its page view on a frozen window, only without a global", () => {
		const t = load({ freezeWindow: true });
		expect(t.api).toBeUndefined();
		expect(t.bodies()).toHaveLength(1);
	});

	it("still tracks when the beacon throws, through fetch", () => {
		const t = load({ beacon: "throws" });
		expect(t.sent[0]?.via).toBe("fetch");
	});

	it("swallows a fetch that rejects", async () => {
		const t = load({ beacon: "missing", fetchMode: "rejects" });
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(t.errors).toEqual([]);
	});
});

describe("the tracker script, cleaning the address", () => {
	const SECRET = "SECRETVALUE123";

	it("sends the allowed parameters only, and a click id as a flag with no value", () => {
		const t = load({
			path: "/pricing",
			search: `?token=${SECRET}&utm_source=News&UTM_MEDIUM=mail&gclid=${SECRET}&fbclid=${SECRET}&ref=a%20b&ref=second&x=1`,
		});
		const [body] = t.bodies();
		expect(body.url).toBe(
			// The server takes the first value of a name, so both are sent.
			"https://shop.example.test/pricing?utm_source=News&utm_medium=mail&ref=a+b&ref=second",
		);
		expect(body.click_id).toBe(true);
		expect(t.sent[0]?.body).not.toContain(SECRET);
	});

	it("sends no click_id when there was no click id", () => {
		const t = load({ search: "?utm_source=a" });
		expect(t.bodies()[0]).not.toHaveProperty("click_id");
	});

	it("drops a path parameter", () => {
		const t = load({ path: `/p;jsessionid=${SECRET}/q;x` });
		expect(t.bodies()[0].url).toBe("https://shop.example.test/p/q");
		expect(t.sent[0]?.body).not.toContain(SECRET);
	});

	it("sends the values of allowed names as they are, for the server to trim, cap and check", () => {
		const long = "a".repeat(150);
		const t = load({
			search: `?utm_source=&utm_campaign=${long}&utm_term=%20x%20`,
		});
		const url = new URL(t.bodies()[0].url);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			utm_source: "",
			utm_campaign: long,
			utm_term: " x ",
		});
	});

	it("adds the names in data-params, in lower case, and never a click id", () => {
		const t = load({
			attrs: {
				"data-site": "mm_k",
				"data-params": "Plan, promo_code ,gclid,bad name,__proto__",
			},
			search: `?plan=pro&promo_code=x&gclid=${SECRET}&other=1`,
		});
		expect(Object.fromEntries(new URL(t.bodies()[0].url).searchParams)).toEqual(
			{
				plan: "pro",
				promo_code: "x",
			},
		);
		expect(t.bodies()[0].click_id).toBe(true);
		expect(t.sent[0]?.body).not.toContain(SECRET);
	});

	it("keeps a parameter a site did not name out, with no data-params", () => {
		const t = load({ search: "?plan=pro" });
		expect(t.bodies()[0].url).toBe("https://shop.example.test/pricing");
	});

	it("cleans the referrer the same way", () => {
		const t = load({
			referrer: `https://u:p@search.example.test/r;s=1?utm_source=g&q=${SECRET}&gclid=${SECRET}#${SECRET}`,
		});
		expect(t.bodies()[0].referrer).toBe(
			"https://search.example.test/r?utm_source=g",
		);
		expect(t.sent[0]?.body).not.toContain(SECRET);
	});

	it("sends the host and the path alone when the cleaned address would be over the schema's cap", () => {
		const emoji = encodeURIComponent("\u{1F600}".repeat(50));
		const search = `?${[
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
		]
			.map((name) => `${name}=${emoji}`)
			.join("&")}`;
		const t = load({ search });
		expect(t.bodies()[0].url).toBe("https://shop.example.test/pricing");
	});

	it("carries the cleaned previous page as the referrer after a route change", () => {
		const t = load({ search: `?utm_source=a&token=${SECRET}` });
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", "/docs");
		expect(t.bodies()[1].referrer).toBe(
			"https://shop.example.test/pricing?utm_source=a",
		);
		expect(t.sent[1]?.body).not.toContain(SECRET);
	});
});

describe("the tracker script, excluded paths", () => {
	const attrs = { "data-site": "mm_k", "data-exclude": "/admin/*, /thanks" };
	const push = (t: ReturnType<typeof load>, to: string) =>
		(t.history.pushState as (...a: unknown[]) => unknown)({}, "", to);

	it("sends nothing on an excluded path, for a page view, track and page", () => {
		for (const path of [
			"/admin",
			"/admin/",
			"/admin/users",
			"/thanks",
			"/thanks/",
			"/%61dmin/x",
			"/x/../thanks",
			"/admin;sid=1/y",
		]) {
			const t = load({ attrs, path });
			t.api?.track?.("signup", { a: 1 });
			t.api?.page?.();
			(t.window.moltedMetrics as (...a: unknown[]) => unknown)(
				"track",
				"again",
			);
			expect(t.sent, path).toEqual([]);
			expect(t.errors).toEqual([]);
		}
	});

	it("sends on a path that is not excluded", () => {
		for (const path of ["/", "/administrator", "/thanks-a-lot", "/Admin"]) {
			expect(load({ attrs, path }).sent, path).toHaveLength(1);
		}
	});

	it("sends nothing after a route change into an excluded path, and again after one out", () => {
		const t = load({ attrs, path: "/pricing" });
		expect(t.sent).toHaveLength(1);
		push(t, "/admin/users");
		expect(t.sent).toHaveLength(1);
		t.api?.track?.("clicked");
		expect(t.sent).toHaveLength(1);
		push(t, "/thanks?x=1");
		expect(t.sent).toHaveLength(1);
		push(t, "/pricing");
		expect(t.sent).toHaveLength(2);
		t.api?.track?.("clicked");
		expect(t.sent).toHaveLength(3);
	});

	it("never carries an excluded page as the referrer", () => {
		const t = load({ attrs, path: "/admin/users" });
		push(t, "/docs");
		expect(t.bodies()).toHaveLength(1);
		expect(t.bodies()[0]).not.toHaveProperty("referrer");
		push(t, "/docs/more");
		expect(t.bodies()[1].referrer).toBe("https://shop.example.test/docs");
		expect(t.sent.map((s) => s.body).join()).not.toContain("admin");
	});

	it("drops a referrer that is on an excluded path", () => {
		const t = load({
			attrs,
			referrer: "https://shop.example.test/admin/users",
		});
		expect(t.bodies()[0]).not.toHaveProperty("referrer");
	});

	it("sends nothing on an excluded path after popstate, and after the back-forward cache", () => {
		const t = load({ attrs, path: "/pricing" });
		t.moveTo("/admin");
		t.fire("popstate");
		t.fire("pageshow", { persisted: true });
		expect(t.sent).toHaveLength(1);
		t.moveTo("/pricing");
		t.fire("popstate");
		expect(t.sent).toHaveLength(2);
	});

	it("sends nothing in manual mode either", () => {
		const t = load({
			attrs: { ...attrs, "data-manual": "" },
			path: "/admin",
		});
		t.api?.page?.();
		t.api?.track?.("x");
		expect(t.sent).toEqual([]);
	});

	it("sends nothing for a prerendered excluded page when it is shown", () => {
		const t = load({ attrs, path: "/admin", prerendering: true });
		t.show();
		expect(t.sent).toEqual([]);
	});

	it("ignores an empty or odd data-exclude, and matches by exact case", () => {
		for (const value of ["", " , ,", "admin", "/ad*min", "/Admin"]) {
			const t = load({
				attrs: { "data-site": "mm_k", "data-exclude": value },
				path: "/admin",
			});
			expect(t.sent, value).toHaveLength(1);
		}
	});
});

describe("the tracker script, the marker of the site's own traffic (#114)", () => {
	it("sends the tag's data-marker with every page view and custom event, as it is written", () => {
		const t = load({
			attrs: { "data-site": "mm_k", "data-marker": "e2e_Run-1" },
		});
		t.api?.track?.("signup", { plan: "pro" });
		const bodies = t.bodies();
		expect(bodies.map((b) => [b.type, b.marker])).toEqual([
			["pageview", "e2e_Run-1"],
			["event", "e2e_Run-1"],
		]);
		// The marker is not a property, so it never reaches what is stored.
		expect(bodies[1]?.properties).toEqual({ plan: "pro" });
	});

	it("sends no marker without the attribute, or with an empty one", () => {
		const tags: Record<string, string>[] = [
			{ "data-site": "mm_k" },
			{ "data-site": "mm_k", "data-marker": "" },
		];
		for (const attrs of tags) {
			const t = load({ attrs });
			t.api?.track?.("signup");
			for (const body of t.bodies()) {
				expect(Object.hasOwn(body, "marker")).toBe(false);
			}
		}
	});

	it("puts the marker on an identify too, so a traffic rule can keep it from linking (review)", () => {
		const t = load({ attrs: { "data-site": "mm_k", "data-marker": "e2e" } });
		t.api?.identify?.("user-1", "v1.1.x");
		const identify = t.bodies().find((b) => b.type === "identify");
		expect(identify).toBeDefined();
		expect(identify?.marker).toBe("e2e");
		const plain = load({ attrs: { "data-site": "mm_k" } });
		plain.api?.identify?.("user-1", "v1.1.x");
		const none = plain.bodies().find((b) => b.type === "identify");
		expect(Object.hasOwn(none ?? {}, "marker")).toBe(false);
	});
});
