/**
 * Event ingest (#15). The contract has not changed since the walking skeleton:
 * the answer is 202 with an empty body whatever happened, it never reflects
 * input, and nothing a request holds is logged.
 *
 * A body is untrusted text. It is read up to the payload cap, as
 * `text/plain` or `application/json`, parsed, and checked against the one
 * schema in `packages/core`. Extended drops unknown keys. Privacy (#405)
 * drops the whole event for unknown fields or unsafe paths. It allows only
 * declared public labels and stores no parameters, click flag or referrer
 * host. Identify and checkout handoff are available only in Extended. A good event for a
 * site that exists and is not archived is stored with the site, the type, the
 * name of a custom event, its properties and the time the server received
 * it. A time in the body is never read. The URL is cleaned for the site (#32,
 * see `address.ts`) and only its host, its path, its allowed parameters and a
 * click id flag are stored. An event on a path the site excludes is dropped
 * and counted. The referrer is cleaned and never stored. Its host, and the
 * allowed parameters, are classified when the event starts a session (#43, see
 * `sources/`), and only the host and the label are stored on the session.
 *
 * The event goes into the write buffer (#21) and the answer does not wait for
 * the database write. A 202 alone says nothing about acceptance.
 *
 * An event with `reset` set (#79) carries the mark the tracker's `reset()`
 * puts on the next event it sends. It ends the visitor's open session, and
 * the event starts a new one with no link to a user. The mark is read here
 * and is not stored.
 *
 * An `identify` (#83) is not an event. It carries a user id and the proof the
 * site's backend made, and is handed to the identifier with the request's
 * socket and headers, which find the sender's open session. It is never given
 * to the buffer and makes no visitor and no session. It is answered as every
 * event is, so the answer says nothing about whether the proof checked.
 *
 * Consent (#93). A site whose `require_consent` is true drops a browser event
 * or identify that does not carry `consent: true`, the mark the tracker puts
 * on what it sends once the page called `consent(true)`, and counts it as
 * `consent_missing`. A site whose `respect_gpc` is on drops one whose request
 * carries `Sec-GPC: 1` and counts it as `gpc`. The mark is a claim from the
 * browser, not a proof: it catches a snippet that does not wait, and does not
 * stop a request written by hand. The mark is read and not stored, and the
 * header is read and never stored or logged. A test event is about no
 * visitor, so neither applies to it.
 *
 * The caps on names and keys (#180). A site's browser events may create at
 * most `max_event_names` distinct custom event names and `max_property_keys`
 * distinct property keys. At the cap, a custom event with a name the site
 * has not seen is dropped whole and counted as `event_name_cap`, and a key the
 * site has not seen is removed and the event is counted once as
 * `property_key_cap`. What the site's tracking plan declares is never
 * refused. The register is held in memory (`name-register.ts`), so this costs
 * no query, except the one read of a site's stored register on its first
 * event in this process.
 *
 * A property named `__proto__` (#176) is removed from every event, whatever
 * its value, and the event is stored with its other properties and counted
 * once as `property_key_reserved`. The schema leaves the key out of what it
 * gives back, so it is looked for in the body as parsed. It never reaches the
 * tracking plan or the register of keys.
 *
 * Traffic rules (#114). A browser event that a rule of its site matches, by a
 * user agent token, by the client address against a range, or by the marker
 * the site's own tag sends, is marked `internal`. It is never stored as an
 * event, makes no visitor and no session, and is counted under the rule's
 * name. This runs before the declared bots and the consent choices. The
 * client address is compared in memory and not kept, and the marker is read
 * and not stored. A test event is not judged.
 *
 * Declared bots (#57, #213). A rules match or an empty user agent
 * creates no visit. In Extended, count and drop finish before consent.
 * Count records a daily bot and path total. Drop records a refusal.
 * Keep enforces consent, GPC, plans and limits before counting and
 * submitting a sessionless crawler event. Test events skip classification.
 *
 * An event with `test` set (#38) is a synthetic one, such as `doctor` sends.
 * It passes the same checks and is answered the same way, and it ends after
 * them. It is not given to the buffer, makes no visitor or session and is in
 * no report. The time of the latest one is noted for its site, and that is
 * all that is kept of it.
 */

import {
	type AutomationFlag,
	type DropReason,
	eventSchema,
	holdsReservedPropertyKey,
	isStorableText,
	MAX_PAYLOAD_BYTES,
	MAX_SITE_KEY_LENGTH,
	parseIdentifyProof,
	privacyNameAllowed,
	privacyPathAllowed,
	privacyValueAllowed,
	schemaDropReason,
} from "@folkstats/core";
import { cleanEventAddress, type ExcludedCounter } from "./address.js";
import { classifyUserAgent } from "./bots/classify.js";
import type { BotCountSink } from "./bots/counter.js";
import type { BotRules } from "./bots/rules.js";
import {
	clientAddress,
	createTrustedProxies,
	type TrustedProxies,
} from "./client-address.js";
import { type DropSink, NO_DROPS } from "./drops.js";
import type { EventSink } from "./event-buffer.js";
import type {
	BrowserIdentifyDrop,
	Identifier,
	IdentifyOutcome,
} from "./identify.js";
import {
	BODY_TIME_LIMIT_MS,
	type IngestLimiter,
	type LimitKind,
} from "./ingest-limits.js";
import type { DeclaredNames, NameRegister } from "./name-register.js";
import { expirePresented, type Persistence } from "./persistence.js";
import { classifySource } from "./sources/classify.js";
import type { SourceRules } from "./sources/rules.js";
import type { SessionSource } from "./store/event-store.js";
import type { Site, SiteStore } from "./store/site-store.js";
import type { TrackingPlanStore } from "./store/tracking-plan-store.js";
import type { TestEventSink } from "./test-event-marks.js";
import type { TrafficCountSink } from "./traffic/counter.js";
import { publicRule } from "./traffic/match.js";
import { holdsReservedTraitKey, type TraitRecorder } from "./traits.js";
import type { PageOrigin, VisitorResolver } from "./visitors.js";

export const PAGEVIEW = "pageview";

const ACCEPTED_TYPES = new Set(["text/plain", "application/json"]);

/** The media type without its parameters, in lower case. */
function essence(contentType: string | undefined): string {
	return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/** Why a body was not read. */
export type BodyDrop = "body_too_large" | "body_too_slow" | "bad_content_type";

/**
 * The body as bytes, or why it was not read: over the cap, slower than the
 * time limit, or a content type that is not read. It stops reading at the
 * cap and at the time limit, so a large body is never held and a body that
 * stalls never holds its connection for long.
 */
export async function readCappedBody(
	request: Pick<Request, "headers" | "body">,
	max = MAX_PAYLOAD_BYTES,
	timeLimitMs = BODY_TIME_LIMIT_MS,
): Promise<Uint8Array | BodyDrop> {
	if (
		!ACCEPTED_TYPES.has(
			essence(request.headers.get("content-type") ?? undefined),
		)
	) {
		return "bad_content_type";
	}
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > max) return "body_too_large";
	if (request.body === null) return "bad_content_type";
	const reader = request.body.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	let slow = false;
	// The time runs from when the handler starts to read, after the headers.
	const timer = setTimeout(() => {
		slow = true;
		reader.cancel().catch(() => {});
	}, timeLimitMs);
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (slow) return "body_too_slow";
			if (done) break;
			size += value.byteLength;
			if (size > max) {
				await reader.cancel().catch(() => {});
				return "body_too_large";
			}
			parts.push(value);
		}
	} catch {
		// A body cut short by the sender is a body that did not arrive.
		return slow ? "body_too_slow" : "bad_content_type";
	} finally {
		clearTimeout(timer);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.byteLength;
	}
	return bytes;
}

/** What the server knows about a valid event once the body is checked. */
export interface PreparedEvent {
	persistence?: string;
	automation?: AutomationFlag[];
	siteKey: string;
	type: "pageview" | "event";
	/** Null for a page view. */
	name: string | null;
	/** The address as sent, not cleaned yet. Cleaning needs the site's settings. */
	url: string | null;
	/** As sent, or null for none. Cleaned, and only its host is ever used (#43). */
	referrer: string | null;
	/** True when the tracker said an ad click id was in the address. */
	clickId: boolean;
	/** The flat map, already checked against the caps. Empty for none. */
	properties: Record<string, string | number | boolean>;
	/**
	 * True when the body's properties held a reserved key (#176), which the
	 * schema left out of `properties`. Counted once the event is accepted.
	 */
	reservedKey?: boolean;
	/** The normal schema strips unknown top-level fields. Privacy refuses them. */
	extraFields?: boolean;
	/** True for a synthetic test event (#38). It is never stored as an event. */
	test?: boolean;
	/** True when the tracker's `reset()` marked the event (#79). Never stored. */
	reset?: boolean;
	/** True when the tracker said the page gave consent (#93). Never stored. */
	consent?: boolean;
	/** The marker of the site's own tag (#114), as sent. Compared and never stored. */
	marker?: string;
}

/** An identify from the browser (#83), once the body is checked. Never stored as an event. */
interface PreparedConsent {
	siteKey: string;
	type: "consent";
	persistence: string;
	consent: boolean;
}
export interface PreparedIdentify {
	reservedTrait?: boolean;
	persistence?: string;
	siteKey: string;
	type: "identify";
	userId: string;
	/** As sent, or undefined. Untrusted text, read only as a proof. */
	proof?: string;
	/** As sent, or undefined (#178). Untrusted, and judged only when the identify links. */
	traits?: Record<string, string | number | boolean>;
	/** The marker of the site's own tag (#114), as sent. Compared and never stored. */
	marker?: string;
	/** True when the tracker said the page gave consent (#93). Never stored. */
	consent?: boolean;
}

/** Why a body that was read is not an event, and the site key it named, if any. */
export interface Refused {
	reason: DropReason;
	/** The `site` of a JSON body the schema refused, when it can be a key. Untrusted. */
	siteKey: string | null;
}

/**
 * The `site` of a body the schema refused, when it has the shape a key can
 * have, so the refusal can be counted for that site. Nothing else of the
 * body is read.
 */
function claimedSiteKey(json: unknown): string | null {
	if (typeof json !== "object" || json === null || Array.isArray(json)) {
		return null;
	}
	const site = (json as { site?: unknown }).site;
	return typeof site === "string" &&
		site.length > 0 &&
		site.length <= MAX_SITE_KEY_LENGTH &&
		isStorableText(site)
		? site
		: null;
}

/** The event the bytes hold, or why they are not a valid one. Never throws. */
export function prepareEvent(
	bytes: Uint8Array,
): PreparedEvent | PreparedIdentify | PreparedConsent | Refused {
	let json: unknown;
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		json = JSON.parse(text);
	} catch {
		return { reason: "not_json", siteKey: null };
	}
	const parsed = eventSchema.safeParse(json);
	if (!parsed.success) {
		return {
			reason: schemaDropReason(parsed.error.issues),
			siteKey: claimedSiteKey(json),
		};
	}
	const event = parsed.data;
	if (event.type === "consent")
		return {
			siteKey: event.site,
			type: "consent",
			consent: event.consent,
			persistence: event.persistence,
		};
	if (event.type === "identify") {
		return {
			siteKey: event.site,
			...(event.persistence && { persistence: event.persistence }),
			type: "identify",
			userId: event.user_id,
			...(event.proof === undefined ? {} : { proof: event.proof }),
			...(event.traits === undefined
				? {}
				: { traits: event.traits, reservedTrait: holdsReservedTraitKey(json) }),
			consent: event.consent === true,
			...(event.marker === undefined ? {} : { marker: event.marker }),
		};
	}
	return {
		siteKey: event.site,
		...(event.persistence && { persistence: event.persistence }),
		type: event.type,
		name: event.type === "event" ? event.name : null,
		url: event.url ?? null,
		referrer:
			event.referrer === undefined || event.referrer === ""
				? null
				: event.referrer,
		clickId: event.click_id === true,
		properties: { ...(event.properties ?? {}) },
		reservedKey: holdsReservedPropertyKey(json),
		...(Object.keys(json as object).some((k) => !Object.hasOwn(event, k))
			? { extraFields: true }
			: {}),
		test: event.test === true,
		reset: event.reset === true,
		...(event.automation && { automation: event.automation }),
		consent: event.consent === true,
		...(event.marker === undefined ? {} : { marker: event.marker }),
	};
}

/**
 * The strict-mode drop point (#66), with the tracking plan of #192. In
 * strict mode the site's plan says, for one event, whether to drop it whole
 * or which properties to remove from it before it is stored, and the reasons
 * to count. `forSite` gives null for a site not in strict mode, which lets
 * everything through. The plan never holds anything a visitor sent.
 */
export type PlanVerdict =
	| {
			/** A custom event whose name the plan does not declare. */
			drop: "undeclared_event";
	  }
	| {
			drop: null;
			/** The keys to remove: undeclared, or declared with another type. */
			remove: readonly string[];
			/** Each reason once, for the event that lost those keys. */
			reasons: readonly ("undeclared_property" | "property_type")[];
	  };

export interface TrackingPlan {
	check(event: {
		type: "pageview" | "event";
		/** Null for a page view, which is always declared. */
		name: string | null;
		properties: Readonly<Record<string, string | number | boolean>>;
	}): PlanVerdict;
}

export interface TrackingPlans {
	/** The site's plan in strict mode, or null to let everything through. */
	forSite(siteId: string): TrackingPlan | null;
	/**
	 * The names and keys the site's tracking plan declares, in strict mode or
	 * not, which the caps on names and keys never refuse (#180). Null for a
	 * site with no plan.
	 */
	declared?(siteId: string): DeclaredNames | null;
	/**
	 * Reads the plan of one site again, after a route changed it or its
	 * `strict` setting, so the change reaches ingest at once in this process.
	 * Never throws. The plans in memory without one are fixed.
	 */
	reload?(siteId: string): Promise<boolean>;
}

/** The reason a browser identify that linked nothing is counted under. */
const IDENTIFY_DROPS: Partial<
	Record<IdentifyOutcome | BrowserIdentifyDrop, DropReason>
> = {
	unsigned: "identify_unsigned",
	bad_proof: "identify_bad_proof",
	expired: "identify_expired",
	ahead: "identify_ahead",
	no_secret: "identify_no_secret",
	no_session: "identify_no_session",
	session_ended: "identify_session_ended",
	session_not_stored: "identify_session_not_stored",
	shared_visitor: "identify_shared_visitor",
	invalid_user_id: "identify_invalid_user_id",
};

/**
 * True when a request carries Global Privacy Control (#93). The header is
 * read here and nowhere else, and is never kept. Only the value 1 is the
 * signal, as the specification defines it.
 */
function sentGpc(request: Request): boolean {
	return request.headers.get("sec-gpc") === "1";
}

/**
 * Why the site's consent choices (#93) refuse a browser event or identify,
 * or a page request a site's server reported (#89), or null. Global Privacy
 * Control first, because it is a refusal that a mark of consent does not
 * undo.
 */
function consentDrop(
	site: Site,
	gpc: boolean,
	consent: boolean | undefined,
): "gpc" | "consent_missing" | null {
	if (site.settings.respect_gpc && gpc) {
		return "gpc";
	}
	if (site.settings.require_consent === true && consent !== true) {
		return "consent_missing";
	}
	return null;
}

/**
 * The traffic rule of the site (#114) that a browser event, an identify or a
 * reported page request matches, or null. The user agent and the address are
 * the visitor's: the request's own for the browser, and what the site's
 * backend passed on for a reported page request. The address is compared in
 * memory and not kept.
 */
function trafficRuleOf(
	site: Site,
	userAgent: string | null,
	address: string,
	marker: string | undefined,
) {
	return publicRule(site.id, site.settings.traffic_rules, {
		userAgent,
		address,
		marker,
	});
}

/** True when a marker rule of the site holds the marker the event carries (#289). */
function holdsMarker(site: Site, marker: string | undefined): boolean {
	return (
		marker !== undefined &&
		site.settings.traffic_rules.some(
			(rule) => rule.action === "internal" && rule.marker === marker,
		)
	);
}

/**
 * Counts what a traffic rule matched under the rule's name. On a site that
 * requires consent, one without the mark of consent is also counted as
 * `consent_missing` (review of #114), the reason the `consent` check of
 * `doctor` reads. A tag without `data-require-consent` is then still seen
 * from the operator's own setup traffic, which a rule would otherwise hide
 * from the check. It is still not stored.
 */
function countInternal(
	site: Site,
	rule: string,
	consent: boolean | undefined,
	deps: Pick<IngestDeps, "trafficCounts" | "drops">,
): void {
	deps.trafficCounts?.note(site.id, rule);
	if (site.settings.require_consent === true && consent !== true) {
		(deps.drops ?? NO_DROPS).note(site.id, "consent_missing");
	}
}

/** True when the page's host is one of the site's, or there is no page. */
function onSiteHost(site: Site, hostname: string | null): boolean {
	return hostname === null || site.hostnames.includes(hostname);
}

export interface IngestDeps {
	userExcluded?: (site: string, user: string) => Promise<boolean>;
	persistence?: Persistence | undefined;
	respond?: (cookie: string) => void;
	/** Live declarations for Privacy, independent of the Extended strict cache. */
	privacyPlan?: Pick<TrackingPlanStore, "get"> | undefined;
	/** Where an accepted event goes. The write buffer in the server. */
	sink: EventSink;
	/** Counts the events dropped on an excluded path. */
	excluded?: ExcludedCounter;
	sites: SiteStore;
	/** Works out the visitor and the session of an accepted event. */
	visitors: VisitorResolver;
	/**
	 * Where the time of a test event goes (#38). A test event is checked like
	 * any other and then only noted here. Without one it is dropped.
	 */
	testMarks?: TestEventSink;
	/** The clock. A test sets it. */
	now?: () => Date;
	/** The rules that label a session's source. The default is `RULES`. A test sets it. */
	rules?: SourceRules;
	/**
	 * Where an identify goes (#83). Without one an identify is checked and
	 * dropped.
	 */
	identifier?: Pick<Identifier, "fromBrowser">;
	/**
	 * Where the traits of a browser identify go once it linked (#178).
	 * Without one they are dropped and not counted.
	 */
	traits?: TraitRecorder;
	/** Where every drop is counted, with its site or none and its reason (#66). */
	drops?: DropSink;
	/**
	 * The limits on rate (#66). The app makes one when it starts and passes it
	 * to every request. Without one nothing is limited on rate.
	 */
	limiter?: IngestLimiter;
	/** The proxies whose X-Forwarded-For names the client. Defaults to none. */
	trusted?: TrustedProxies;
	/** How long a body may take. Defaults to `BODY_TIME_LIMIT_MS`. */
	bodyTimeLimitMs?: number;
	/** The rules that name a declared bot (#57). The default is `BOT_RULES`. A test sets it. */
	botRules?: BotRules;
	/**
	 * Daily aggregate for count and keep. Without a counter, keep still
	 * writes the event and the counter's health is unavailable.
	 */
	botCounts?: BotCountSink;
	/**
	 * Where the events that a traffic rule marks `internal` are counted by
	 * rule (#114). Without one they are still never stored, and not counted.
	 */
	trafficCounts?: TrafficCountSink;
	/** The strict-mode plans (#192). Without them nothing is dropped as undeclared. */
	plans?: TrackingPlans;
	/**
	 * The register of names and keys, which decides the caps (#180). Without
	 * one nothing is capped.
	 */
	register?: NameRegister;
	/**
	 * Told when the read of a site's register failed. The event is counted as
	 * `register_unavailable` all the same. Gets the error only, to log its
	 * class and code.
	 */
	registerFailed?: (error: unknown) => void;
	/** Report only the error class and code. No site is known (#206). */
	siteLookupFailed?: (error: unknown) => void;
}

const NO_PROXIES = createTrustedProxies([]);

/**
 * Reads, checks and stores one event, and returns why it was dropped, or
 * null. Every drop is counted with its reason. A body that is not JSON, or
 * names no site, ends here with no lookup. Any other body costs one site
 * lookup, whether or not the key exists, so a known key and an unknown key do
 * the same work, unless its address's bucket is already empty. An unavailable lookup
 * is counted for the install. The caller still answers 202.
 *
 * The order is fixed (see "Ingest limits" in docs/architecture.md). Read the
 * body within its cap and its time, parse it, look at the address's bucket,
 * find the site and take a token of the address's bucket, count a body the
 * schema refused, then the checks that cost nothing (the site's state, the
 * page's host name, an excluded path, a traffic rule (#114, which ends there
 * for a match), a declared bot (#57, which ends there except in keep mode), the consent choices, the strict-mode plan, the cap on event names, and for an identify the consent choices and
 * its proof's shape), then take a token of the site's bucket, then
 * remove what the plan does not declare and then the keys past the cap on
 * keys, and count each, then admit the event's name and keys to the
 * register, then resolve the visitor and the session and hand the event to
 * the buffer in one step, so a session counts only what the buffer took
 * (#343). The caps look at the event as the plan leaves it.
 * `socketAddress` is the connection's peer. It is used for the limits and the
 * visitor, and is not kept here or put on the event.
 */
export async function ingest(
	request: Request,
	deps: IngestDeps,
	socketAddress?: string,
): Promise<DropReason | null> {
	const drops = deps.drops ?? NO_DROPS;
	const dropped = (siteId: string | null, reason: DropReason) => {
		drops.note(siteId, reason);
		return reason;
	};
	const bytes = await readCappedBody(
		request,
		MAX_PAYLOAD_BYTES,
		deps.bodyTimeLimitMs,
	);
	if (typeof bytes === "string") return dropped(null, bytes);
	const event = prepareEvent(bytes);
	const refused = "reason" in event ? event : null;
	// A body that names no site costs no lookup and has no address bucket.
	if (refused !== null && refused.siteKey === null) {
		return dropped(null, refused.reason);
	}
	const siteKey = event.siteKey as string;
	if (
		!("reason" in event) &&
		event.type === "consent" &&
		!event.consent &&
		deps.respond
	)
		expirePresented(siteKey, request.headers, deps.respond);
	const kind: LimitKind =
		"reason" in event || event.type !== "identify" ? "event" : "identify";
	// Used for the limits, and not kept.
	const address = clientAddress(
		socketAddress,
		request.headers.get("x-forwarded-for"),
		deps.trusted ?? NO_PROXIES,
	);
	const limiter = deps.limiter;
	// An address whose bucket is empty costs no lookup, valid body or not.
	const early = limiter?.peek(kind, siteKey, address) ?? null;
	if (early !== null) return dropped(early.siteId, early.reason);
	let site: Site | null;
	try {
		site = await deps.sites.findBySiteKey(siteKey);
	} catch (error) {
		deps.siteLookupFailed?.(error);
		return dropped(null, "site_lookup_failed");
	}
	const byAddress = limiter?.takeAddress(kind, siteKey, address, site) ?? null;
	if (byAddress !== null) return dropped(byAddress.siteId, byAddress.reason);
	if ("reason" in event) {
		// Counted for the site the body names, when it names one, so its owner
		// sees what their own tracker or backend sends wrong.
		return dropped(site?.id ?? null, event.reason);
	}
	if (site === null) return dropped(null, "unknown_site");
	if (event.type === "consent") {
		if (site.settings.analytics_mode !== "extended")
			return dropped(site.id, "invalid_event");
		if (event.consent && site.archivedAt !== null)
			return dropped(site.id, "archived_site");
		if (event.consent && site.settings.respect_gpc && sentGpc(request))
			return dropped(site.id, "gpc");
		const limited = limiter?.takeSite("event", site);
		if (limited) return dropped(site.id, limited);
		if (deps.respond)
			await deps.persistence?.control(
				site,
				request.headers,
				deps.now?.() ?? new Date(),
				event.persistence,
				event.consent,
				deps.respond,
			);
		return null;
	}
	if (site.archivedAt !== null) return dropped(site.id, "archived_site");
	if (event.type === "identify") {
		if (site.settings.analytics_mode !== "extended")
			return dropped(site.id, "invalid_event");
		// The traffic rules (#114, review), first. An identify from the site's
		// own traffic is counted under its rule and does nothing else, so a
		// marked build or the office can never link its own unmarked session,
		// or a colleague's behind the same address, to a test user.
		const rule = trafficRuleOf(
			site,
			request.headers.get("user-agent"),
			address,
			event.marker,
		);
		if (rule?.action === "internal") {
			countInternal(site, rule.name, event.consent, deps);
			return null;
		}
		// What is refused without the database spends nothing of the site's.
		const refusal = consentDrop(site, sentGpc(request), event.consent);
		if (refusal !== null) return dropped(site.id, refusal);
		if (event.proof === undefined || event.proof === "") {
			return dropped(site.id, "identify_unsigned");
		}
		if (parseIdentifyProof(event.proof) === null) {
			return dropped(site.id, "identify_bad_proof");
		}
		const limited = limiter?.takeSite("identify", site) ?? null;
		if (limited !== null) return dropped(site.id, limited);
		// Proven or not, the answer is the same 202. A refusal is counted by
		// its reason.
		const at = deps.now?.() ?? new Date();
		if (
			(await deps.persistence?.blocked(site, request.headers, at)) ||
			(await deps.userExcluded?.(site.id, event.userId))
		)
			return dropped(site.id, "actor_excluded");
		const persistent =
			event.persistence !== undefined &&
			site.settings.identity_mode === "persistent";
		const verified = persistent
			? await deps.persistence?.read(
					site,
					request.headers,
					at,
					event.consent === true,
				)
			: null;
		if (persistent && !verified) return dropped(site.id, "identify_no_session");
		const outcome = await deps.identifier?.fromBrowser({
			...(verified && { verified }),
			site,
			userId: event.userId,
			proof: event.proof,
			client: { socketAddress, headers: request.headers },
			at,
		});
		// The traits (#178), only for an identify that holds the session for
		// this user. They are the visitor's word, since the proof does not
		// cover them, and the store never lets them replace the backend's.
		if (
			(outcome === "linked" || outcome === "already_linked") &&
			event.traits !== undefined
		) {
			await deps.traits?.record({
				site,
				userId: event.userId,
				traits: event.traits,
				reservedTrait: event.reservedTrait === true,
				source: "browser",
				at,
			});
		}
		const reason = outcome === undefined ? undefined : IDENTIFY_DROPS[outcome];
		return reason === undefined ? null : dropped(site.id, reason);
	}
	const accepted = await acceptEvent(
		site,
		event,
		{
			origin: "browser",
			address,
			socketAddress,
			headers: request.headers,
			userAgent: request.headers.get("user-agent"),
			gpc: sentGpc(request),
		},
		deps,
	);
	return accepted === COUNTED_BOT || accepted === COUNTED_INTERNAL
		? null
		: accepted;
}

/**
 * What `acceptEvent` returns for a declared bot that was counted by name and
 * path on a site set to `count` (#57). It is not a drop and not stored.
 */
export const COUNTED_BOT = "counted_bot" as const;

/**
 * What `acceptEvent` returns for a page view or a custom event that a traffic
 * rule marked `internal` and counted under its name (#114). It is not a drop
 * and not stored.
 */
export const COUNTED_INTERNAL = "counted_internal" as const;

/**
 * Who sent an event that has reached the checks of its site, and how the
 * resolver reads them (#89).
 */
export interface EventSender {
	/** `browser` for `POST /api/event`, `request` for a page request a site's server reported. */
	origin: PageOrigin;
	/**
	 * The visitor's address the limits read, as the caller took its address
	 * token with it. Used to give the tokens back for a page counted already,
	 * and not kept.
	 */
	address: string;
	/** The socket's peer of the request. Not read when `client` is given. */
	socketAddress: string | undefined;
	/** The request's headers. Only what the resolver reads is read. Not read when `client` is given. */
	headers: Headers;
	/**
	 * The browser's address and user agent as a site's backend passed them
	 * on (#89). Hashed and dropped by the resolver, never kept.
	 */
	client?: { address: string; userAgent: string };
	/**
	 * The visitor's user agent, read only to name a declared bot (#57). The
	 * request's header, or what a site's backend passed on. Never kept.
	 */
	userAgent: string | null;
	/** True when the visitor's request carried `Sec-GPC: 1`. */
	gpc: boolean;
}

/**
 * The checks of a page view or a custom event once its site is known, the
 * visitor and the session, and the hand-over to the buffer. Both paths run
 * it: the browser's `POST /api/event` and the page requests a site's server
 * reports on `POST /v1/page-requests` (#89), so the cleaning and every check
 * are the same code. The caller has looked at the address's bucket of the
 * limits, and has found a site that is not archived. Returns why the event
 * was dropped, counted, `COUNTED_BOT` for a declared bot counted by name, or
 * null for an event the buffer took. `buffer_full` is an event the full
 * buffer refused, which the buffer counted itself (#320), and which its
 * session does not count (#343).
 */
export async function acceptEvent(
	site: Site,
	event: PreparedEvent,
	sender: EventSender,
	deps: IngestDeps,
): Promise<DropReason | typeof COUNTED_BOT | typeof COUNTED_INTERNAL | null> {
	const drops = deps.drops ?? NO_DROPS;
	const dropped = (siteId: string | null, reason: DropReason) => {
		drops.note(siteId, reason);
		return reason;
	};
	const limiter = deps.limiter;
	// The address is cleaned for this site. An event on a host that is not the
	// site's, or on an excluded path, ends here, before anything else is done
	// with it.
	const cleaned = cleanEventAddress(event, site.settings);
	if (cleaned === null) {
		// An excluded path. The host decides first.
		const host = cleanEventAddress(event, {
			excluded_paths: [],
			allowed_params: [],
		})?.address.hostname;
		if (!onSiteHost(site, host ?? null)) {
			return dropped(site.id, "hostname_not_allowed");
		}
		deps.excluded?.note();
		return dropped(site.id, "excluded_path");
	}
	if (!onSiteHost(site, cleaned.address.hostname)) {
		return dropped(site.id, "hostname_not_allowed");
	}
	// Enforce these limits before a path reaches even the declared-bot
	// counter or the in-memory page pairing.
	const classify = () =>
		classifySource(
			{
				referrerHost: cleaned.referrer?.hostname ?? null,
				params: cleaned.address.params,
				hasClickId: cleaned.address.hasClickId,
				ownHosts: site.hostnames,
			},
			deps.rules,
		);
	let privacyChannel: SessionSource["channel"] | undefined;
	const privacy = site.settings.analytics_mode !== "extended";
	if (privacy) {
		const path = cleaned.address.path;
		if (
			event.persistence !== undefined ||
			event.extraFields ||
			event.reservedKey ||
			(path !== null && !privacyPathAllowed(path))
		)
			return dropped(site.id, "invalid_event");
		if (event.test !== true) {
			const denial = consentDrop(site, sender.gpc, event.consent);
			if (denial) return dropped(site.id, denial);
		}
		// #447. A paid click, a recognized medium or an AI marker can
		// override a search referrer. Retain only the fixed channel.
		// Compute the display name independently after removing all params.
		if (
			cleaned.address.hasClickId ||
			Object.keys(cleaned.address.params).length
		) {
			const { channel } = classify();
			if (channel !== "referral") privacyChannel = channel;
		}
		cleaned.address.params = {};
		cleaned.address.hasClickId = false;
	}
	// The traffic rules (#114), before the declared bots and, in Extended,
	// the consent choices. Only internal stops here. A kind rule follows all ordinary
	// checks, including declared bots and consent. The client address is
	// compared here in memory and is never stored.
	// A test event is synthetic and not judged.
	let ruleKind: "bot" | "crawler" | undefined;
	if (event.test !== true) {
		const rule = trafficRuleOf(
			site,
			sender.userAgent,
			sender.address,
			event.marker,
		);
		// A page of a pair (#89) that the other arrival already settled: the
		// stored page of the server's report, or the page counted under a rule
		// already. Asked only of a site with rules, and only a page view of a
		// site that reports page requests keeps or reads a mark.
		if (rule !== null || site.settings.traffic_rules.length > 0) {
			const pairing = await deps.visitors.pairInternal({
				siteId: site.id,
				socketAddress: sender.socketAddress,
				headers: sender.headers,
				...(sender.client === undefined ? {} : { client: sender.client }),
				origin: sender.origin,
				type: event.type,
				url:
					cleaned.address.hostname === null
						? null
						: `http://${cleaned.address.hostname}${cleaned.address.path}`,
				at: deps.now?.() ?? new Date(),
				internal: rule?.action === "internal",
			});
			if (pairing !== "first") {
				// The second arrival of a page settled by the first. It has spent
				// the token of its address and none of the site's yet, so the
				// address's is given back and the page spends one of each at
				// most, as a pair of #89 does.
				limiter?.giveBack("event", event.siteKey, sender.address, site, false);
				// A marked page view of a page the server reported without the
				// marker and stored as a visit is counted apart (#289), so the
				// `marker_rules` check of `doctor` can see a backend that does not
				// pass the marker on. Only the reason differs.
				return dropped(
					site.id,
					pairing === "stored" &&
						sender.origin === "browser" &&
						holdsMarker(site, event.marker)
						? "duplicate_marked_page_view"
						: "duplicate_page_view",
				);
			}
		}
		if (rule?.action === "internal") {
			countInternal(site, rule.name, event.consent, deps);
			return COUNTED_INTERNAL;
		}
		ruleKind = rule?.action;
	}
	// Count and drop retain the early, aggregate-only behaviour of #57.
	// Keep needs consent, the plan, name limits and a site token before
	// either counting or persisting an isolated event (#213).
	// Doctor checks for a high share of missing user agents (#219).
	let declaredBot: string | undefined;
	if (event.test !== true) {
		const bot = classifyUserAgent(sender.userAgent, deps.botRules);
		if (bot !== null) {
			if (site.settings.declared_bots === "drop")
				return dropped(site.id, "declared_bot");
			if (site.settings.declared_bots !== "keep") {
				deps.botCounts?.note(site.id, bot.name, cleaned.address.path);
				return COUNTED_BOT;
			}
			declaredBot = bot.name;
		}
	}
	// The consent choices (#93). A test event is about no visitor.
	const refusal =
		privacy || event.test === true
			? null
			: consentDrop(site, sender.gpc, event.consent);
	if (refusal !== null) return dropped(site.id, refusal);
	// The tracking plan, in strict mode (#192). A test event is synthetic and
	// never stored, so the plan does not judge it, and `doctor`'s round trip
	// works on a site in strict mode.
	// A plan replacement on any process is visible at this read. Never
	// accept a cache miss, a stale plan, or Extended's non-strict fallback.
	// An unadorned page needs no declaration. Test events only mark health.
	if (
		privacy &&
		!event.test &&
		(event.name !== null || Object.keys(event.properties).length > 0)
	) {
		const plan = await deps.privacyPlan?.get(site.id);
		if (!plan) return dropped(site.id, "undeclared_event");
		let permitted = plan.page_properties;
		if (event.name !== null) {
			if (
				!privacyNameAllowed(event.name) ||
				!Object.hasOwn(plan.events, event.name)
			)
				return dropped(site.id, "undeclared_event");
			const declared = plan.events[event.name];
			if (!declared) return dropped(site.id, "undeclared_event");
			permitted = declared.properties;
		}
		for (const [key, value] of Object.entries(event.properties)) {
			if (
				!Object.hasOwn(permitted, key) ||
				permitted[key]?.type !== "string" ||
				(event.type === "pageview" && key !== "page_id")
			)
				return dropped(site.id, "undeclared_property");
			if (!privacyValueAllowed(key, value))
				return dropped(site.id, "property_type");
		}
	}
	const verdict =
		privacy || event.test === true
			? null
			: (deps.plans?.forSite(site.id)?.check({
					type: event.type,
					name: event.name,
					properties: event.properties,
				}) ?? null);
	if (verdict !== null && verdict.drop !== null) {
		return dropped(site.id, verdict.drop);
	}
	let properties = event.properties;
	if (verdict !== null && verdict.remove.length > 0) {
		// The event is stored without what the plan does not declare. Its
		// reasons are counted once it has spent its token, below.
		const removed = new Set(verdict.remove);
		properties = Object.fromEntries(
			Object.entries(properties).filter(([key]) => !removed.has(key)),
		);
	}
	// Do not admit crawler-supplied property keys to the register (#213).
	if (declaredBot !== undefined) properties = {};
	// The caps on names and keys (#180), from memory, on what the plan left.
	// A test event is never stored, so it is not judged and adds nothing. An
	// event with no name and no keys keeps everything whatever the register
	// holds, so it needs no register and is never lost when it cannot be read.
	const register =
		privacy ||
		event.test === true ||
		(event.name === null && Object.keys(properties).length === 0)
			? undefined
			: deps.register;
	if (register !== undefined) {
		const loading = register.ready(site.id);
		if (loading !== null) {
			try {
				await loading;
			} catch (error) {
				// Not let through unjudged, or a flood would pass the cap for as
				// long as the database is away. The read is tried again on the
				// next event of the site.
				deps.registerFailed?.(error);
				return dropped(site.id, "register_unavailable");
			}
		}
	}
	const cap =
		register?.check(
			site,
			{ type: event.type, name: event.name, properties },
			deps.plans?.declared?.(site.id) ?? null,
		) ?? null;
	if (cap !== null && cap.drop !== null) return dropped(site.id, cap.drop);
	// Only an event that passed every check above spends a token of its site.
	// Nothing is awaited from the check of the caps to the admission below, so
	// two events never both take the last place under a cap.
	const limited = limiter?.takeSite("event", site) ?? null;
	if (limited !== null) return dropped(site.id, limited);
	// Counted once for each reason. Only the reason is counted. A reserved key
	// (#176) is gone before the plan and the caps look, so it is counted here
	// alone. A test event is never stored, so it loses nothing.
	if (event.reservedKey === true && event.test !== true) {
		drops.note(site.id, "property_key_reserved");
	}
	for (const reason of verdict?.reasons ?? []) drops.note(site.id, reason);
	if (cap !== null && cap.remove.length > 0) {
		// The event is stored without the keys past the cap, and counted once.
		const removed = new Set(cap.remove);
		properties = Object.fromEntries(
			Object.entries(properties).filter(([key]) => !removed.has(key)),
		);
		drops.note(site.id, "property_key_cap");
	}
	register?.admit(site.id, event.name, Object.keys(properties));
	const receivedAt = deps.now?.() ?? new Date();
	if (event.test === true) {
		// A synthetic test event (#38). It has passed the checks above, which
		// are the ones a real event passes. It makes no visitor and no session,
		// is not written as an event and is in no report. Only its time is kept
		// for the site, apart from the real kinds.
		deps.testMarks?.add(site.id, receivedAt);
		return null;
	}
	// The event is handed to the buffer inside the resolver, in the step that
	// adds it to its session, so a session counts only what the buffer took
	// (#343). The buffer counts an event it has no room for itself, so a
	// refusal is returned here and not counted again (#320).
	if (
		sender.origin === "browser" &&
		(await deps.persistence?.blocked(site, sender.headers, receivedAt))
	)
		return dropped(site.id, "actor_excluded");
	if (declaredBot !== undefined) {
		// Count each admitted request, even if the buffer is full. No visit,
		// pairing, attribution, cookie, automation flags or raw user agent.
		deps.botCounts?.note(site.id, declaredBot, cleaned.address.path);
		return deps.sink.add({
			siteId: site.id,
			origin: sender.origin,
			type: event.type,
			name: event.name,
			receivedAt,
			properties: {},
			hostname: cleaned.address.hostname,
			path: cleaned.address.path,
			kind: "crawler",
			declaredBot,
		})
			? null
			: "buffer_full";
	}
	const candidate =
		event.persistence && sender.origin === "browser" && deps.respond
			? await deps.persistence?.prepare(
					site,
					sender.headers,
					receivedAt,
					event.persistence,
					event.consent === true,
					event.reset === true,
					deps.respond,
				)
			: null;
	const { visitorId, session, duplicate, replacesRequestAt, refused, stopped } =
		await deps.visitors.identify({
			...(candidate && { persistentId: candidate.visitorId }),
			siteId: site.id,
			socketAddress: sender.socketAddress,
			headers: sender.headers,
			...(sender.client === undefined ? {} : { client: sender.client }),
			origin: sender.origin,
			type: event.type,
			// The path the session keeps as its entry and exit page comes from the
			// cleaned address, so it has no path parameter and no query.
			url:
				cleaned.address.hostname === null
					? null
					: `http://${cleaned.address.hostname}${cleaned.address.path}`,
			at: receivedAt,
			reset: event.reset === true,
			stopBots: site.settings.bots === "stop",
			// Asked for only when this event starts a session, and never again for
			// that session.
			source: (): SessionSource => {
				const result = classify();
				// A referral fallback is the raw hostname. Only a fixed source rule
				// can otherwise produce a name when the parameter map is empty.
				return {
					...result,
					...(privacy
						? {
								channel: privacyChannel ?? result.channel,
								referrerHost: null,
								source: result.channel === "referral" ? null : result.source,
							}
						: {}),
					landingPage: cleaned.address.path,
				};
			},
			take: (identity) =>
				deps.sink.add({
					siteId: site.id,
					...(sender.origin === "request"
						? { origin: "request" as const }
						: event.automation && { automation: event.automation }),
					type: event.type,
					name: event.name,
					receivedAt,
					properties,
					...cleaned.address,
					visitorId: identity.visitorId,
					sessionId: identity.session.id,
					session: identity.session,
					scoring: site.settings.bot_thresholds,
					...(ruleKind ? { ruleKind } : {}),
				}),
		});
	if (stopped) return dropped(site.id, "scored_bot");
	if (refused) return "buffer_full";
	if (!duplicate) await candidate?.accept?.();
	if (duplicate) {
		// The same page view from the other origin, already counted in its
		// session (#89). The first of the two spent the page's tokens.
		limiter?.giveBack("event", event.siteKey, sender.address, site);
		// A server's report of a page the script sent is not stored. It passed
		// every check above, so it raises the time of the server's reports, in
		// order with the buffer's writes, and writes no row. A full buffer
		// refuses the entry without counting it, and the report is still
		// answered as the duplicate it was counted as (#282, #320).
		if (replacesRequestAt === null) {
			if (sender.origin === "request") {
				deps.sink.add({
					siteId: site.id,
					origin: "request",
					latestOnly: true,
					type: event.type,
					name: null,
					receivedAt,
					properties: {},
				});
			}
			return dropped(site.id, "duplicate_page_view");
		}
		// The script's page view that matched the server's report takes that
		// row's place and time. The session counted the page with the report,
		// so it does not change, and a refusal leaves the report's row as it is.
		const taken = deps.sink.add({
			siteId: site.id,
			replacesRequest: true,
			scoring: site.settings.bot_thresholds,
			...(ruleKind ? { ruleKind } : {}),
			...(event.automation && { automation: event.automation }),
			type: event.type,
			name: event.name,
			receivedAt: replacesRequestAt,
			properties,
			...cleaned.address,
			visitorId,
			sessionId: session.id,
			session,
		});
		return taken ? null : "buffer_full";
	}
	return null;
}
