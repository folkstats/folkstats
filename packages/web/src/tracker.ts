/**
 * The tracker's core, shared by its two ways to load (#86). `script.ts` is the
 * classic script that `/script.js` serves and reads its settings from its own
 * tag. `browser.ts` is the npm module and takes the same settings as options
 * of `init`. Both call `create` here, so they send the same events for the
 * same page. The build bundles this file into each of them.
 *
 * What leaves the page is the site key, the type, the name, the properties,
 * the page address and the referrer, both cleaned: the origin, the path
 * without path parameters, and only the allowed query parameters. A click id
 * is sent as `click_id: true` and its value never leaves. `googsrc` is sent
 * only when its value is exactly `ai-uk`. It never reads the
 * fragment or document storage. The default uses no visitor cookie.
 * With explicit opt-in, a same-origin HTTPS endpoint may issue and read
 * a host-bound HttpOnly cookie. The rules for cleaning addresses are a
 * copy of `cleanUrl` in `packages/core`, and
 * `apps/server/src/script-parity.test.ts` checks that the two agree. The
 * server cleans again, so what it stores never depends on this file.
 *
 * Only the first page view or custom event sent on a page load may carry
 * `automation`, the names of two yes/no signs (#112). No fingerprinting.
 *
 * `reset()` forgets the referrer and puts `reset: true` on the next event
 * that leaves, so the server ends the visitor's session there (#79).
 *
 * `identify(userId, proof)` sends the user id and the proof the site's
 * backend made, as the type `identify`, and nothing of the page (#83). The
 * server links the visitor's open session only when the proof checks. It goes
 * out only after this page has sent a page view, so the session exists. A call
 * made before that, queued or while prerendering or in manual mode, waits, and
 * the last one goes out once after the page view.
 *
 * `identify(userId, proof, traits)` also sends `traits`, a flat object of
 * strings, numbers and booleans (#178). Each trait the server would refuse is
 * left out, so the identify still goes: any other value, a key over 64
 * characters, a string over 200 or one the database cannot store, and any
 * past the first 20. The
 * visitor can write them, since they run in the visitor's browser. The server
 * keeps only the keys the site names, refuses a value that looks like an
 * email address unless the site allows one, and stores them only when the
 * proof checks. A trait from the browser never replaces one the site's
 * backend sent.
 *
 * With `wait` (the tag's `data-require-consent`, the module's
 * `requireConsent`) nothing is sent until the page calls `consent(true)`
 * (#93): no page view, no event and no identify. An event tracked before that
 * is dropped. The page view of the current page and the last identify wait in
 * memory, and go out when `consent(true)` comes on that page. `consent` with
 * anything but `true` stops it again. The decision lives in this page's memory
 * only and is never stored, so the site's consent tool calls `consent` on
 * every page load, and on `pageshow` when the page comes back from the
 * back-forward cache, which forgets the decision. `reset()` forgets a held
 * identify. Of the calls the page queued before the tracker started, the last
 * `consent` decides the first page view, and the queue then replays in its
 * own order under the consent each entry saw, none before its first
 * `consent`. Once consent is given, every event carries `consent: true`,
 * which the server of a site that requires consent looks for. It is a claim,
 * not a proof.
 *
 * When `navigator.globalPrivacyControl` is true the tracker sends nothing at
 * all, with or without `wait`, and `consent(true)` does not change that. Only
 * `respectGpc` false (the tag's `data-respect-gpc="false"`) turns this off. A
 * browser without the property sends as before.
 *
 * `ids()` (#54) asks the server for the visitor id and the session id of this
 * page's open session, with a `GET` to the event endpoint, so the page can
 * hand them to its own backend at checkout. It gives a promise of
 * `{ visitor_id, session_id, ref }`, where `ref` is the checkout ref
 * `mm1_<visitor id>_<session id>` of `packages/core/src/checkout.ts`, or
 * null. When nothing may be sent (consent required and not given, Global
 * Privacy Control, an excluded path) it gives null at once and asks nothing.
 * Otherwise it waits for this page's page view, as `identify` does, and asks.
 * An answer with no ids is asked once more after half a second, because the
 * page view's beacon may land after the question. It always settles, with
 * null at the latest 1.5 seconds after the call, so a checkout never waits on
 * it. Every call shares the question in flight. An answer with ids is kept
 * until the next page view, consent change or `reset()`. A null is not kept,
 * and the next call asks again, at most once in five seconds after it. Ids in any other form than the server makes give null, so
 * the ref holds only letters, digits, dash and underscore, which a Payment
 * Link keeps. Nothing of it is stored.
 *
 * The default sends by `navigator.sendBeacon`, with `fetch` and
 * `keepalive` as the fallback, as `text/plain`. Both outlive the page and
 * neither needs a preflight. Persistent requests always use fetch, in
 * order, so an accepted first page can set the cookie before identify.
 * Withdrawal cancels that queue and sends a deletion request at the
 * same endpoint, even if the cookie was set on an earlier page.
 * `track` returns at once. Nothing is retried.
 *
 * Nothing in here may throw into the page that loaded it.
 */

/**
 * Set by the build: true in the module, false in the served script. What it
 * guards is module-only, and the minifier drops it from the script, so the
 * script's size budget never pays for it.
 */
declare const MM_MODULE: boolean;

export type Fn = (...args: unknown[]) => unknown;

export interface Settings {
	/** The site's public key. Not empty. */
	site: string;
	/** Where events go, an http or https address. */
	endpoint: string;
	/** No automatic page view, no route page view and no restore page view. */
	manual: boolean;
	/** Path patterns where nothing is sent, each exact or ending in `/*`. */
	exclude: string[];
	/** Extra query parameter names to send. */
	params: string[];
	/** Send nothing until `consent(true)`. */
	wait: boolean;
	/** The site opts in at both the endpoint and the tracker. */
	persistent?: boolean;
	/** Send nothing when the browser sends Global Privacy Control. */
	gpc: boolean;
	/**
	 * The marker of the site's own traffic (#114), sent with every page view,
	 * custom event and identify and with the question of `ids()`. Empty for
	 * none.
	 */
	marker?: string;
	/** The module's `beforeSend`. Read only in the module build. */
	hook?: unknown;
}

/** The endpoint from a setting, or the default when it is not http(s). */
export function endpointFrom(given: unknown, base: string): string {
	const text = typeof given === "string" ? given : "";
	let endpoint = "";
	try {
		const url = new URL(text, location.origin);
		if (text && /^https?:$/.test(url.protocol)) endpoint = url.href;
	} catch {}
	return endpoint || new URL("/api/event", base).href;
}

/**
 * Makes the tracker. It returns its API, a function that takes a method's
 * name and its arguments and also has each method on it, and `start`, which
 * applies what the page queued, sends the first page view and replays the
 * rest. The script installs the API as its global between the two.
 */
export function create(settings: Settings) {
	const { site, endpoint, manual, wait } = settings;
	const clicks = /^(gclid|fbclid|msclkid|ttclid)$/;
	const keep = [
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"ref",
		"source",
	];
	// A click id is taken out before this list is looked at, so a name in
	// it can never make a click id's value leave the page.
	for (const name of settings.params) keep.push(name.toLowerCase());
	const patterns = settings.exclude;
	// The form a path and a pattern are compared in. Every escape is
	// decoded, a repeated slash is one slash, a trailing slash is dropped.
	const fold = (path: string) => {
		const folded = path
			.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) =>
				String.fromCharCode(parseInt(hex, 16)),
			)
			.replace(/\/+/g, "/");
		return folded.length > 1 && folded.endsWith("/")
			? folded.slice(0, -1)
			: folded;
	};
	// Text from the page. It is only ever parsed as an address, and only an
	// http or https one is used. Gives the cleaned address, whether a click
	// id was in it, and whether its path is excluded.
	const clean = (value: string) => {
		try {
			const url = new URL(value);
			if (!/^https?:$/.test(url.protocol)) return null;
			// A path parameter can hide a dot segment, so the path is parsed again.
			const path = new URL(`http://h${url.pathname.replace(/;[^/]*/g, "")}`)
				.pathname;
			const here = fold(path);
			const query = new URLSearchParams();
			let click = false;
			let marks = 0;
			url.searchParams.forEach((text, key) => {
				const name = key.toLowerCase();
				if (clicks.test(name)) click = true;
				// The marker Google adds for the United Kingdom leaves only with its
				// one value, and only the first of its name counts.
				else if (name === "googsrc") {
					if (!marks++ && text === "ai-uk") query.append(name, text);
				} else if (keep.includes(name)) query.append(name, text);
			});
			const base = `${url.protocol}//${url.host}${path}`;
			const text = String(query);
			return {
				// The server trims, caps and takes the first of each name. A
				// cleaned address over the schema's cap goes without its query.
				url:
					text && base.length + text.length < 2000 ? `${base}?${text}` : base,
				click,
				skip: patterns.some((pattern) => {
					if (pattern.endsWith("/*")) {
						const head = fold(pattern.slice(0, -2));
						return here === head || here.startsWith(`${head}/`);
					}
					return pattern.startsWith("/") && here === fold(pattern);
				}),
			};
		} catch {
			return null;
		}
	};
	// The flat values the server would take, with the rest left out, or
	// nothing when none is left. Properties and traits alike. For traits
	// (#178) also each the server would refuse whole: a key over 64
	// characters, a string over 200 or with a NUL or a lone surrogate, and
	// any past the first 20.
	const kept = (of: unknown, traits?: 1) => {
		if (of && typeof of === "object" && !Array.isArray(of)) {
			const out = Object.create(null) as Record<string, unknown>;
			let count = 0;
			for (const [key, value] of Object.entries(of)) {
				const kind = typeof value;
				if (
					(kind === "string" ||
						kind === "boolean" ||
						(kind === "number" && Number.isFinite(value))) &&
					!(
						traits &&
						(count > 19 ||
							key.length > 64 ||
							(kind === "string" &&
								((value as string).length > 200 ||
									/\0|[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/.test(
										value as string,
									))))
					)
				) {
					out[key] = value;
					count++;
				}
			}
			if (count) return out;
		}
		return 0;
	};
	// Global Privacy Control is a refusal that consent(true) cannot undo.
	const refused = () =>
		(navigator as unknown as Record<string, unknown>).globalPrivacyControl ===
			true && settings.gpc;
	// The decision, in this page's memory only (#93), and whether this
	// page's page view waits for it.
	// -1 is an explicit withdrawal for the persistent tracker, including
	// when the publisher permits initial collection without a decision.
	let granted = 0;
	let pend = 0;
	// This nonce identifies one live page until reset. It is never the
	// stored cookie and never goes into a URL or through beforeSend.
	let persistence =
		!refused() &&
		settings.persistent &&
		location.origin.startsWith("https:") &&
		new URL(endpoint).origin === location.origin
			? crypto.randomUUID?.()
			: undefined;
	let pending = persistence ? new AbortController() : undefined;
	let queue: Promise<unknown> = Promise.resolve();
	let ready = false;
	// A first response can create or clear a cookie. Wait for it before
	// sending the next request. Capture the old signal before queuing so
	// withdrawal cancels unsent events as well as a delayed response.
	const fetchOne = (url: string, options: RequestInit) => {
		const signal = pending?.signal;
		return signal
			? queue.then(() =>
					fetch(url, {
						...options,
						signal,
						mode: "same-origin",
						credentials: "same-origin",
						redirect: "error",
						referrerPolicy: "origin",
					}),
				)
			: fetch(url, options);
	};
	const ok = () => !refused() && (granted > 0 || (!wait && !granted));

	// Reading `location.hash` would put what a visitor typed after the `#`
	// into reach, so it is never read. The query is read and cleaned.
	const here = () =>
		clean(location.origin + location.pathname + location.search);
	const key = () => location.origin + location.pathname;
	let last = "";
	let waiting = false;
	// The cleaned address of the last page that was sent, or nothing.
	let shown = "";
	const from = clean(document.referrer);
	let ref = from && !from.skip ? from.url : "";
	// Set by reset(). The next event that leaves carries `reset: true`, and
	// the server starts a new session with no link to a user from it.
	let cut = 0;
	// Whether this page has sent a page view, and the identify that waits
	// for one. The server links the session a page view opened, so an
	// identify goes out only after one (the review of #83).
	let viewed = 0;
	let held: Record<string, unknown> | 0 = 0;
	// The question of `ids()` for this page view (#54), and its ask that
	// waits for the page view.
	let q: Promise<unknown> | 0 = 0;
	let asking: Fn | 0 = 0;

	const post = (body: string) => {
		try {
			if (!persistence && navigator.sendBeacon(endpoint, body)) return;
		} catch {}
		try {
			const sent = fetchOne(endpoint, {
				method: "POST",
				headers: { "content-type": "text/plain" },
				body,
				keepalive: !persistence,
				mode: "no-cors",
				credentials: "omit",
			}).catch(() => {});
			if (persistence) queue = sent;
		} catch {}
	};

	const forget = () => {
		if (persistence) {
			viewed = 0;
			pending?.abort();
			pending = new AbortController();
			post(
				JSON.stringify({ type: "consent", site, persistence, consent: false }),
			);
			persistence = crypto.randomUUID();
		}
	};
	// The identify that waits goes out once there is a page view and consent.
	const out = () => {
		if (held && viewed && ok()) {
			held.persistence = persistence;
			if (granted) held.consent = true;
			post(JSON.stringify(held));
			held = 0;
		}
	};

	// The module's `beforeSend` (#86, "`beforeSend`" in docs/architecture.md).
	// It gets a copy of the cleaned event and returns it, a changed copy, or
	// nothing to drop it. It may rewrite what the event holds and drop it, and
	// never add a field the event did not have. A referrer, properties or a
	// click id are taken from it only when the event had them (review of #86).
	// What it returns is cleaned again. A throw, a promise or anything that is
	// not an event drops the event. The site and the type stay as the tracker
	// set them.
	const rework = (data: Record<string, unknown>) => {
		const hook = settings.hook;
		if (typeof hook !== "function") return data;
		let given: unknown;
		try {
			const copy = { ...data };
			if (data.properties) copy.properties = { ...data.properties };
			given = hook(copy);
		} catch {
			return 0;
		}
		if (!given || typeof given !== "object" || Array.isArray(given)) return 0;
		const event = given as Record<string, unknown>;
		if (typeof event.then === "function" || typeof event.url !== "string") {
			return 0;
		}
		const at = clean(event.url);
		if (!at || at.skip) return 0;
		const next: Record<string, unknown> = {
			site,
			type: data.type,
			url: at.url,
		};
		if (data.click_id && event.click_id === true) next.click_id = true;
		if (data.referrer && typeof event.referrer === "string") {
			const back = clean(event.referrer);
			if (back && !back.skip) next.referrer = back.url;
		}
		if (data.type === "event") {
			if (typeof event.name !== "string" || event.name === "") return 0;
			next.name = event.name;
		}
		if (data.properties) {
			const props = kept(event.properties);
			if (props) {
				// A hook may edit or remove a page key, never invent a
				// resource ID. Custom events retain their existing contract.
				if (data.type === "pageview")
					for (const key of Object.keys(props))
						if (!Object.hasOwn(data.properties, key)) delete props[key];
				if (Object.keys(props).length) next.properties = props;
			}
		}
		return next;
	};

	let first = true;
	const send = (type: string, name?: unknown, props?: unknown) => {
		const at = here();
		// Nothing is sent from a path the site excludes.
		if (type === "pageview") shown = at && !at.skip ? at.url : "";
		if (!at || at.skip) return;
		// Without consent nothing leaves. Only the page view is remembered.
		if (!ok()) {
			if (type === "pageview") pend = 1;
			return;
		}
		let data: Record<string, unknown> | 0 = { site, type, url: at.url };
		if (at.click) data.click_id = true;
		if (ref) data.referrer = ref;
		if (type === "event") {
			if (typeof name !== "string" || name === "") return;
			data.name = name;
		}
		if (MM_MODULE || type === "event") {
			const properties = kept(props);
			if (properties) data.properties = properties;
		}
		if (MM_MODULE) {
			data = rework(data);
			if (!data) return;
		}
		data.persistence = persistence;
		if (cut) data.reset = true;
		if (granted) data.consent = true;
		if (settings.marker) data.marker = settings.marker;
		const body = JSON.stringify(data);
		// The server's payload cap, in bytes. The server is the authority.
		const bytes =
			typeof TextEncoder === "function"
				? new TextEncoder().encode(body).length
				: body.length;
		if (bytes <= 8192) {
			let payload = body;
			if (first) {
				first = false;
				// Automation evidence only (#112). Never fingerprint devices. Test only
				// these two yes/no signs, never send a user agent or a version.
				const signs = [];
				try {
					if (navigator.webdriver === true) signs.push("webdriver");
				} catch {}
				try {
					if (navigator.userAgent.includes("HeadlessChrome/"))
						signs.push("headless");
				} catch {}
				if (signs.length) {
					data.automation = signs;
					const marked = JSON.stringify(data);
					// The extra field is ASCII. Never displace an event at the byte cap.
					if (bytes + marked.length - body.length <= 8192) payload = marked;
				}
			}
			post(payload);
			cut = 0;
			if (type === "pageview") {
				viewed = 1;
				pend = 0;
				out();
				// A question that waited asks now. Otherwise a new page view
				// gets a new question.
				const waited = asking;
				asking = 0;
				if (waited) waited();
				else q = 0;
			}
		}
	};

	// A pending manual view belongs to one path. A consent grant may
	// arrive after history changed but before React committed that route.
	let offered: { path: string; properties: unknown } | undefined;
	const resume = () => {
		if (MM_MODULE && offered && offered.path !== key()) {
			offered = undefined;
			pend = 0;
			return;
		}
		page(MM_MODULE ? offered : undefined);
	};
	const page = (view?: typeof offered) => {
		if (MM_MODULE) {
			pend = 0;
			offered = view;
		}
		if ((document as unknown as { prerendering?: boolean }).prerendering) {
			// Nobody sees a prerendered page yet. Send when somebody does.
			if (!waiting) {
				waiting = true;
				document.addEventListener("prerenderingchange", () => {
					if (waiting) {
						waiting = false;
						resume();
					}
				});
			}
			return;
		}
		last = key();
		send("pageview", undefined, MM_MODULE ? view?.properties : undefined);
		if (MM_MODULE && !pend) offered = undefined;
	};

	// A change of the query or the fragment leaves the page where it was.
	const route = () => {
		if (key() !== last) {
			if (last) ref = shown;
			page();
		}
	};

	const methods: Record<string, Fn> = {
		track: (name, props) => send("event", name, props),
		page: MM_MODULE
			? (props, path) => {
					if (path !== undefined && path !== location.pathname) return;
					page({ path: key(), properties: kept(props) });
				}
			: () => page(),
		reset: () => {
			if (ok()) forget();
			ref = "";
			cut = 1;
			// The identify of a user who signed out never goes out after.
			held = 0;
			q = 0;
		},
		identify: (user, proof, traits) => {
			if (typeof user !== "string" || !user) return;
			const data: Record<string, unknown> = {
				site,
				type: "identify",
				user_id: user,
			};
			if (typeof proof === "string") data.proof = proof;
			const picked = kept(traits, 1);
			if (picked) data.traits = picked;
			if (settings.marker) data.marker = settings.marker;
			// Before this page's first page view (prerendering, manual mode)
			// or without consent it waits, and the last one goes out after.
			held = data;
			out();
		},
		consent: (yes) => {
			granted = yes === true ? 1 : persistence ? -1 : 0;
			if (granted < 0) {
				// A failed deletion must not reuse an old cookie on regrant.
				cut = 1;
				if (viewed) pend = 1;
				if (ready && !refused()) forget();
				held = 0;
			} else if (ready && persistence && viewed && ok())
				post(
					JSON.stringify({ type: "consent", site, persistence, consent: true }),
				);
			q = 0;
			if (granted > 0 && pend) resume();
			out();
		},
		// One question for each page view, shared by every call, so a page
		// that calls on each render spends one request (review of #54).
		ids: () => {
			if (!ok()) return Promise.resolve(null);
			const initial = persistence;
			if (!q) {
				const mine: Promise<unknown> = new Promise((done) => {
					let end = 0;
					const give = (value: unknown) => {
						if (end) return;
						if (asking === ask) asking = 0;
						end = 1;
						done(value);
						// Only ids are kept for the page view. After a null, the next
						// call asks again, at most once in five seconds, so a page that
						// calls in a loop spends less than an address's bucket refills.
						try {
							if (!value)
								setTimeout(() => {
									if (q === mine) q = 0;
								}, 5000);
						} catch {}
					};
					// Null when nothing may be sent, then and when the page view comes.
					const ask = (again?: unknown) => {
						try {
							const at = here();
							if (end || initial !== persistence || !ok() || !at || at.skip)
								return give(null);
							const url = new URL(endpoint);
							url.searchParams.set("site", site);
							if (settings.marker) {
								url.searchParams.set("marker", settings.marker);
							}
							if (granted) url.searchParams.set("consent", "1");
							fetchOne(url.href, { credentials: "omit", cache: "no-store" })
								.then((answer) => answer.json())
								.then((body) => {
									if (initial !== persistence || !ok()) return give(null);
									const ids = body.ids;
									const ref = `mm1_${ids.visitor_id}_${ids.session_id}`;
									// Only the form the server makes, so only characters a
									// Payment Link keeps.
									if (
										/^mm1_[0-9a-f]{32}_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
											ref,
										)
									) {
										give({
											visitor_id: ref.slice(4, 36),
											session_id: ref.slice(37),
											ref,
										});
									} else throw 0;
								})
								.catch(() => {
									try {
										if (again) throw 0;
										setTimeout(() => ask(1), 500);
									} catch {
										give(null);
									}
								});
						} catch {
							give(null);
						}
					};
					try {
						// A checkout never waits on analytics. Null after 1.5 seconds,
						// whatever is still pending.
						setTimeout(() => give(null), 1500);
						const at = here();
						if (!viewed && ok() && at && !at.skip) asking = ask;
						else ask();
					} catch {
						give(null);
					}
				});
				q = mine;
			}
			return q;
		},
	};
	const run = (name: unknown, args: unknown[]) => {
		try {
			if (typeof name === "string" && Object.hasOwn(methods, name)) {
				return methods[name]?.(...args);
			}
		} catch {}
	};
	const api = (name?: unknown, ...args: unknown[]) => run(name, args);
	for (const key of Object.keys(methods)) {
		(api as unknown as Record<string, Fn>)[key] = (...args) => run(key, args);
	}

	/** `queued` holds the calls made before, each an array-like of a name and its arguments. */
	const start = (queued: unknown[]) => {
		// A reset the page queued before the tracker started is applied before
		// the first page view, so a page loaded after a sign-out marks its own
		// first event (#79). The queued consents are applied too, so the last
		// one decides the first page view (#93), and they stay in the queue for
		// the replay. Both live in this page's memory only.
		queued = queued.filter((entry) => {
			try {
				const name = (entry as unknown[])[0];
				if (name === "reset" || name === "consent") {
					run(name, Array.prototype.slice.call(entry, 1));
					return name === "consent";
				}
			} catch {}
			return true;
		});

		const on = (type: string, fn: (event: Event) => void) => {
			try {
				addEventListener(type, fn);
			} catch {}
		};
		// A page restored from the back-forward cache runs no script again.
		on("pageshow", (event) => {
			if ((event as PageTransitionEvent).persisted) {
				// A restored page waits for the consent tool to call consent
				// again, as a new page load does (review of #93).
				if (wait) {
					granted = viewed = 0;
					q = 0;
				}
				if (!manual) page();
			}
		});

		if (!manual) {
			for (const method of ["pushState", "replaceState"]) {
				try {
					const original = (history as unknown as Record<string, Fn>)[method];
					if (typeof original !== "function") continue;
					(history as unknown as Record<string, Fn>)[method] = function (
						this: unknown,
						...args: unknown[]
					) {
						const result = original.apply(this, args);
						try {
							route();
						} catch {}
						return result;
					};
				} catch {}
			}
			on("popstate", route);
			page();
		}

		// The queue replays in its own order under the consent each entry saw,
		// which is none before its first consent, so a queued call gets the
		// answer a live one would (review of #93). A first page view that the
		// last queued consent held waits for a consent after the replay.
		const first = pend;
		pend = granted = 0;
		for (const entry of queued) {
			try {
				const call = Array.prototype.slice.call(entry);
				run(call[0], call.slice(1));
			} catch {}
		}
		pend = pend || first;
		ready = true;
		if (granted < 0 && !refused()) forget();
	};

	return { api, start };
}
