/**
 * The tracker as an npm module (#86), `@folkstats/web/browser`. The same
 * core as the served script (`tracker.ts`), loaded by the site's bundler
 * instead of a script tag. See the package README.
 *
 * `init(options)` starts it once per page. A call made before `init` is kept
 * in memory and replayed by the same rules as the snippet's queue. At most
 * 100 `track` and `page` calls are kept. A `consent`, a `reset` and an
 * `identify` are always kept, because dropping one would lose a withdrawal
 * of consent, a sign-out or a sign-in (review of #86). On a server (no `window` or no `document`) every function
 * does nothing, keeps nothing and throws nothing, so the module can be
 * imported by code that also renders on the server. It installs no global.
 *
 * Nothing in here may throw into the page that loaded it.
 */
import { create, endpointFrom, type Fn } from "./tracker.js";

/** The event `beforeSend` gets, after cleaning. */
export interface TrackerEvent {
	site: string;
	type: "pageview" | "event";
	url: string;
	name?: string;
	referrer?: string;
	properties?: Record<string, string | number | boolean>;
	click_id?: true;
}

export interface InitOptions {
	/** The site's public key. Required. With none the module does nothing. */
	site: string;
	/**
	 * Where events go. A relative address is resolved against the page's
	 * origin. The default is `/api/event` on the page's origin, which the
	 * first-party proxy serves.
	 */
	endpoint?: string;
	/** No automatic page view. `page()` and `track` still work. */
	manual?: boolean;
	/** Paths where nothing is sent, each exact (`/thanks`) or ending in `/*`. */
	exclude?: string[];
	/** Extra query parameter names to send, such as `plan`. */
	params?: string[];
	/** Wait for consent before analytics. Withdrawal may clear a cookie. */
	requireConsent?: boolean;
	/** Opt into the site's persistent cookie at a same-origin HTTPS endpoint. */
	persistent?: boolean;
	/** `false` sends even when the browser sends Global Privacy Control. */
	respectGpc?: boolean;
	/**
	 * Sent with every page view and custom event, so a traffic rule of the
	 * site with this marker counts them as its own traffic and stores none of
	 * them (#114). Anyone who reads the page can send it too.
	 */
	marker?: string;
	/**
	 * Sees each page view and custom event after cleaning, and returns it, a
	 * changed copy, or `null` or `undefined` to drop it. What it returns is
	 * cleaned again. A throw or a promise drops that one event.
	 */
	beforeSend?: (event: TrackerEvent) => TrackerEvent | null | undefined;
}

/** How long `ids()` may take at most, in milliseconds, before it gives null. */
const IDS_BOUND_MS = 1500;
/** The most `track` and `page` calls kept before `init`. */
const MAX_EARLY = 100;
/** How many of the calls kept before `init` the cap counts. */
let counted = 0;

let api: Fn | undefined;
let early: unknown[][] | undefined = [];
/** The `ids()` calls made before `init`, which `init` answers (#54). */
const waiting: ((value: unknown) => void)[] = [];

const browser = () =>
	typeof window !== "undefined" && typeof document !== "undefined";

const call = (name: string, args: unknown[]) => {
	try {
		if (!browser()) return;
		if (api) api(name, ...args);
		else if (early) {
			const capped = name === "track" || name === "page";
			if (capped && counted >= MAX_EARLY) return;
			if (capped) counted++;
			if (name === "page") {
				// Keep the current route's calls only, including after back
				// navigation. The caller can reuse its object before init.
				const path = location.pathname;
				early = early.filter(
					([method, , at]) => method !== "page" || at === path,
				);
				const props = args[0];
				if (props && typeof props === "object" && !Array.isArray(props))
					args[0] = { ...props };
				args.push(path);
			}
			early.push([name, ...args]);
		}
	} catch {}
};

const list = (value: unknown) =>
	Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];

/** Starts the tracker on this page. A second call does nothing. */
export function init(options: InitOptions): void {
	try {
		if (api || !browser() || !options || typeof options !== "object") return;
		const site: unknown = options.site;
		if (typeof site !== "string" || site === "") return;
		const tracker = create({
			site,
			endpoint: endpointFrom(options.endpoint, location.origin),
			manual: options.manual === true,
			exclude: list(options.exclude),
			params: list(options.params),
			wait: options.requireConsent === true,
			persistent: options.persistent === true,
			gpc: options.respectGpc !== false,
			marker: typeof options.marker === "string" ? options.marker : "",
			hook: options.beforeSend,
		});
		api = tracker.api;
		const queued = early ?? [];
		early = undefined;
		tracker.start(queued);
		for (const answer of waiting.splice(0)) answer(api("ids") ?? null);
	} catch {
		// A failed start answers the calls that waited for it.
		for (const answer of waiting.splice(0)) answer(null);
	}
}

/** Sends a custom event. Properties that are not text, a number or a boolean are left out. */
export function track(
	name: string,
	properties?: Record<string, string | number | boolean>,
): void {
	call("track", [name, properties]);
}

/** Sends a page view. The optional properties apply to this view only. */
export function page(properties?: TrackerEvent["properties"]): void {
	call("page", [properties]);
}

/**
 * Links this visitor's session to a signed-in user, with the proof the site's
 * backend made (#83), and optional traits (#178), a flat object of strings,
 * numbers and booleans. Each trait the server would refuse is left out.
 */
export function identify(
	userId: string,
	proof?: string,
	traits?: Record<string, string | number | boolean>,
): void {
	call("identify", [userId, proof, traits]);
}

/** Ends the visitor's session with the next event, such as on sign-out (#79). */
export function reset(): void {
	call("reset", []);
}

/** The visitor's decision (#93). Only `true` lets events out. */
export function consent(granted: boolean): void {
	call("consent", [granted]);
}

/** The ids of this page, for checkout (#54). */
export interface PageIds {
	/** The visitor id, 32 lower case hex characters. */
	visitor_id: string;
	/** The session id, a UUID in lower case. */
	session_id: string;
	/**
	 * Both in one value, `mm1_<visitor id>_<session id>`, made only of letters,
	 * digits, dash and underscore. For a Payment Link's `client_reference_id`
	 * and the `mm-ids` header a page sends to its own backend.
	 */
	ref: string;
}

/**
 * The visitor id and the session id of this page's open session, as the
 * server made them, for the page to hand to its own backend at checkout
 * (#54). Null when nothing may be sent (consent required and not given,
 * Global Privacy Control, an excluded path), when the server has no open
 * session, and on any failure. It waits for this page's page view, and a
 * call before `init` waits for `init`, but it always settles, with null at
 * the latest 1.5 seconds after the call, so a checkout never waits on it.
 * Calls share the question in flight, ids are kept for the page view, and
 * after a null the next call asks again, at most once in five seconds.
 * Nothing is stored.
 */
export function ids(): Promise<PageIds | null> {
	try {
		if (!browser()) return Promise.resolve(null);
		const asked: Promise<unknown> = api
			? Promise.resolve(api("ids"))
			: waiting.length >= MAX_EARLY
				? Promise.resolve(null)
				: new Promise((answer) => waiting.push(answer));
		// A checkout never waits on analytics, also when `init` never runs.
		const bound = new Promise((answer) =>
			setTimeout(() => answer(null), IDS_BOUND_MS),
		);
		return Promise.race([asked, bound]).then(
			(value) => (value ?? null) as PageIds | null,
			() => null,
		);
	} catch {
		return Promise.resolve(null);
	}
}
