import { existsSync, readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { build } from "rolldown";

/**
 * The tracker without a browser, shared by `src/script.test.ts` and
 * `src/module.test.ts`. The built file runs in a bare context that
 * holds a fake page: a location that throws when the fragment or the whole
 * address is read (the query is readable, because the script cleans it), a document whose cookies throw, storages that
 * throw, a history that moves the fake location, and a beacon and a fetch
 * that record what they get. The real browser runs are in `e2e/`.
 *
 * It runs `dist/script.js`, the file that is served, or, with `via:
 * "module"`, `dist/browser.js`, the npm module, so the `test` script builds
 * first. The module is an ES module, so it is bundled here into one classic
 * script whose value is its exports, and adds no global to the fake page, as
 * a site's bundler adds none. Nothing else changes between the two, so the
 * same fake page drives both.
 */
const source = readFileSync(
	new URL("../dist/script.js", import.meta.url),
	"utf8",
);

const moduleFile = new URL("../dist/browser.js", import.meta.url);
const moduleSource = await (async () => {
	if (!existsSync(moduleFile)) return null;
	const result = await build({
		input: moduleFile.pathname,
		write: false,
		logLevel: "silent",
		output: { format: "cjs" },
	});
	const chunk = result.output[0];
	if (chunk.type !== "chunk") throw new Error("The module did not bundle.");
	return `(function () { var module = { exports: {} }; var exports = module.exports;\n${chunk.code}\nreturn module.exports; })()`;
})();

export const PAGE = "https://shop.example.test";

interface Sent {
	via: "beacon" | "fetch";
	url: string;
	body: string;
	init?: Record<string, unknown>;
}

export type Api = Record<string, (...args: unknown[]) => unknown>;

export interface Options {
	automation?: { webdriver: boolean; userAgent: string };
	/** Which build runs. The default is the served script. */
	via?: "script" | "module";
	/**
	 * For the script only. The text of another build of it, such as the one
	 * on `main`, to compare a change against. The default is `dist/script.js`.
	 */
	scriptSource?: string;
	/**
	 * For the module only. The options `init` gets, or `null` for no call to
	 * `init`. The default is the options that match `attrs`.
	 */
	init?: unknown;
	/** For the module only. Runs after the module loads and before `init`. */
	before?: (module: Api) => void;
	src?: string | null;
	/** Attributes of the script tag. A missing key reads as no attribute. */
	attrs?: Record<string, string>;
	path?: string;
	/** What the page's query is, with the question mark. Default none. */
	search?: string;
	origin?: string;
	referrer?: string;
	beacon?: "accepts" | "refuses" | "missing" | "throws";
	fetchMode?: "ok" | "rejects" | "throws" | "missing";
	prerendering?: boolean;
	/** What the page had at `window.moltedMetrics` before the script ran. */
	existing?: unknown;
	/** Early calls through the current global. */
	folkstats?: unknown;
	freezeWindow?: boolean;
	freezeHistory?: boolean;
	historyThrows?: boolean;
	attributeThrows?: boolean;
	noWindowListeners?: boolean;
	/** `navigator.globalPrivacyControl`. Left out, the property is missing. */
	gpc?: unknown;
	/** No `window` and no `document`, as on a server that renders the page. */
	server?: boolean;
	/**
	 * What a `GET` to the endpoint answers, the ids of a page (#54), in the
	 * order they are asked. Past the end, the last one. `"rejects"`, `"not-json"` and `"hangs"` stand for a
	 * network failure, a body that is not JSON and a server that never
	 * answers. The default is `{ ids: null }`.
	 */
	answers?: unknown[];
}

/**
 * The options of the module's `init` that say what the attributes of a
 * script tag say, so one flow can be run through both.
 */
export function optionsFromAttrs(attrs: Record<string, string>) {
	const list = (name: string) =>
		(attrs[name] ?? "")
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
	const options: Record<string, unknown> = { site: attrs["data-site"] };
	if (Object.hasOwn(attrs, "data-endpoint")) {
		options.endpoint = attrs["data-endpoint"];
	}
	if (Object.hasOwn(attrs, "data-manual")) options.manual = true;
	if (Object.hasOwn(attrs, "data-exclude")) {
		options.exclude = list("data-exclude");
	}
	if (Object.hasOwn(attrs, "data-params")) options.params = list("data-params");
	if (Object.hasOwn(attrs, "data-require-consent")) {
		options.requireConsent = true;
	}
	if (attrs["data-respect-gpc"] === "false") options.respectGpc = false;
	if (Object.hasOwn(attrs, "data-marker"))
		options.marker = attrs["data-marker"];
	return options;
}

type Listener = (event: unknown) => void;

export function load(options: Options = {}) {
	const sent: Sent[] = [];
	const errors: unknown[] = [];
	/** Every `GET` the tracker made, the ids of a page (#54). Never in `sent`. */
	const asked: { url: string; init: Record<string, unknown> }[] = [];
	/**
	 * Timers the tracker set, on a clock of their own that moves only when the
	 * test calls `advance`. No test waits in real time.
	 */
	const timers: { fn: () => void; ms: number; at: number }[] = [];
	let clock = 0;
	/** Lets the promises that are ready run. */
	const flush = () => new Promise((resolve) => setImmediate(resolve));
	/** Moves the clock by `ms`, running each timer that falls due, in order. */
	const advance = async (ms: number) => {
		const target = clock + ms;
		await flush();
		for (;;) {
			timers.sort((a, b) => a.at - b.at);
			const next = timers[0];
			if (next === undefined || next.at > target) break;
			timers.shift();
			clock = next.at;
			next.fn();
			await flush();
		}
		clock = target;
		await flush();
	};
	const listeners = new Map<string, Listener[]>();
	const addListener = (type: string, fn: Listener) => {
		listeners.set(type, [...(listeners.get(type) ?? []), fn]);
	};
	const fire = (type: string, event: Record<string, unknown> = {}) => {
		for (const fn of listeners.get(type) ?? []) fn({ type, ...event });
	};

	let path = options.path ?? "/pricing";
	let search = options.search ?? "";
	const origin = options.origin ?? PAGE;
	const location = {
		origin,
		get pathname() {
			return path;
		},
		get search(): string {
			return search;
		},
		get hash(): string {
			throw new Error("The script read the fragment.");
		},
		get href(): string {
			throw new Error("The script read the whole address.");
		},
	};
	/** What the browser does on a navigation: only the path is kept here. */
	const moveTo = (to: string) => {
		const next = new URL(to, origin);
		path = next.pathname;
		search = next.search;
	};

	const historyCalls: { method: string; self: unknown; args: unknown[] }[] = [];
	const history: Record<string, unknown> = {};
	for (const method of ["pushState", "replaceState"]) {
		history[method] = function (this: unknown, ...args: unknown[]) {
			if (options.historyThrows) throw new Error("SecurityError");
			historyCalls.push({ method, self: this, args });
			moveTo(String(args[2]));
			return `${method}-result`;
		};
	}
	if (options.freezeHistory) Object.freeze(history);

	const navigator: Record<string, unknown> = {
		// Only test for a headless product token. Never send the string.
		userAgent: "ordinary",
		language: "never-read",
	};
	if (options.automation)
		Object.defineProperties(
			navigator,
			Object.getOwnPropertyDescriptors(options.automation),
		);
	if (Object.hasOwn(options, "gpc")) {
		navigator.globalPrivacyControl = options.gpc;
	}
	const beacon = options.beacon ?? "accepts";
	if (beacon !== "missing") {
		navigator.sendBeacon = function (this: unknown, url: string, body: string) {
			if (this !== navigator) throw new TypeError("Illegal invocation");
			if (beacon === "throws") throw new Error("beacon");
			sent.push({ via: "beacon", url, body });
			return beacon === "accepts";
		};
	}

	const attrs = options.attrs ?? { "data-site": "mm_testkey" };
	const script =
		options.src === null
			? null
			: {
					src: options.src ?? "http://a.test/script.js",
					getAttribute: (name: string) => {
						if (options.attributeThrows) throw new Error("attribute");
						return Object.hasOwn(attrs, name) ? (attrs[name] ?? null) : null;
					},
				};

	const document = {
		currentScript: script,
		referrer: options.referrer ?? "",
		prerendering: options.prerendering ?? false,
		addEventListener: addListener,
		get cookie(): string {
			throw new Error("The script read the cookies.");
		},
	};

	const context: Record<string, unknown> = {
		document,
		location,
		history,
		navigator,
		URL,
		URLSearchParams,
		TextEncoder,
		addEventListener: options.noWindowListeners
			? () => {
					throw new Error("listener");
				}
			: addListener,
		get localStorage(): unknown {
			throw new Error("The script touched local storage.");
		},
		get sessionStorage(): unknown {
			throw new Error("The script touched session storage.");
		},
		get indexedDB(): unknown {
			throw new Error("The script touched IndexedDB.");
		},
		onerror: null,
		setTimeout: (fn: () => void, ms: number) => {
			timers.push({ fn, ms, at: clock + ms });
			return timers.length;
		},
	};
	context.window = context;
	if (options.server) {
		delete context.window;
		delete context.document;
	}
	if (options.fetchMode !== "missing") {
		context.fetch = (url: string, init: Record<string, unknown> = {}) => {
			if (options.fetchMode === "throws") throw new Error("fetch");
			if ((init.method ?? "GET") === "GET") {
				asked.push({ url: String(url), init });
				if (options.fetchMode === "rejects") {
					return Promise.reject(new Error("offline"));
				}
				const answers = options.answers ?? [{ ids: null }];
				const answer =
					answers[Math.min(asked.length, answers.length) - 1] ?? null;
				if (answer === "rejects") return Promise.reject(new Error("offline"));
				// A metrics server that never answers.
				if (answer === "hangs") return new Promise(() => {});
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						answer === "not-json"
							? Promise.reject(new SyntaxError("not JSON"))
							: Promise.resolve(answer),
				});
			}
			sent.push({ via: "fetch", url, body: String(init.body), init });
			return options.fetchMode === "rejects"
				? Promise.reject(new Error("offline"))
				: Promise.resolve({});
		};
	}
	if (options.existing !== undefined) context.moltedMetrics = options.existing;
	if (options.folkstats !== undefined) context.folkstats = options.folkstats;
	if (options.freezeWindow) Object.freeze(context);

	const vmContext = createContext(context);
	let module: Api | undefined;
	try {
		if (options.via === "module") {
			if (moduleSource === null)
				throw new Error("dist/browser.js is not built.");
			module = runInContext(moduleSource, vmContext) as Api;
			options.before?.(module);
			if (options.init !== null) {
				module.init?.(options.init ?? optionsFromAttrs(attrs));
			}
		} else {
			runInContext(options.scriptSource ?? source, vmContext);
		}
	} catch (error) {
		errors.push(error);
	}
	return {
		sent,
		errors,
		fire,
		listeners,
		historyCalls,
		history,
		moveTo,
		/** The global the script installs, or the module's exports. */
		api: (module ?? context.folkstats ?? undefined) as Api | undefined,
		/** The module's exports, when the module runs. */
		module,
		/** What a page would do: put the browser back in a context that had none. */
		context,
		window: context,
		/** What the browser does when the visitor gets to see a prerendered page. */
		show: () => {
			document.prerendering = false;
			fire("prerenderingchange");
		},
		bodies: () => sent.map((s) => JSON.parse(s.body)),
		asked,
		timers,
		/** Moves the timers' clock, running what falls due. */
		advance,
		flush,
	};
}
