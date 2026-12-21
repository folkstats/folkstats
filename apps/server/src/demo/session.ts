import type { Channel } from "../sources/channels.js";
import { classifySource } from "../sources/classify.js";
import type { NewEvent, SessionRecord } from "../store/event-store.js";
import {
	HOSTILE_CLASSES,
	type HostileClass,
	type HostileField,
	hostileValue,
} from "./hostile.js";
import type { DemoSite } from "./plan.js";
import type { Rng } from "./random.js";

/**
 * One browser session of the demo data (#19): its events, the session row
 * they share and the label the real classifier gives its source. Everything
 * is drawn from the stream it is given, and nothing is read from a clock.
 */

/** No session runs longer than this, so it stays inside the day it starts in. */
const MAX_SPAN_MS = 26 * 60_000;

type Properties = Record<string, string | number | boolean>;
type Step =
	| { kind: "pv"; path: string }
	| { kind: "ev"; name: string; properties: Properties };

/** What a planted session is for. */
export type Special =
	| { kind: "channel"; channel: Channel }
	| { kind: "hostile"; field: HostileField; cls: HostileClass };

const POSTS = [
	"why-we-built-this",
	"a-year-in-numbers",
	"launch-notes",
	"how-it-works",
	"faq-answered",
	"roadmap-update",
	"customer-story",
	"release-notes-1",
	"release-notes-2",
	"guide-getting-started",
	"migration-guide",
	"privacy-notes",
].map((slug) => `/blog/${slug}`);
const DOCS = [
	"/docs",
	"/docs/install",
	"/docs/config",
	"/docs/api",
	"/docs/faq",
];

/** How likely each landing page is, before the channel changes it. */
const ENTRY_BASE: [string, number][] = [
	["/", 40],
	["/pricing", 5],
	["/features", 6],
	["/blog", 4],
	["/about", 2],
	["/changelog", 2],
	["/docs", 5],
	["/docs/install", 3],
	...POSTS.map((path) => [path, 2.5] as [string, number]),
];

function entryTable(channel: Channel): [string, number][] {
	return ENTRY_BASE.map(([path, weight]) => {
		const post = path.startsWith("/blog/");
		let factor = 1;
		if (channel === "search" || channel === "social")
			factor = post ? 2 : path === "/" ? 0.5 : 1;
		if (channel === "referral") factor = post ? 1.5 : 1;
		if (channel === "direct") factor = path === "/" ? 1.8 : 1;
		if (channel === "paid")
			factor =
				path === "/pricing"
					? 4
					: path === "/features"
						? 3
						: path === "/"
							? 0.7
							: 0.3;
		if (channel === "email")
			factor = path === "/changelog" ? 4 : post ? 1.5 : 1;
		if (channel === "ai_assistant") factor = path.startsWith("/docs") ? 4 : 1;
		return [path, weight * factor];
	});
}

const ENTRY: Record<Channel, [string, number][]> = {
	direct: entryTable("direct"),
	search: entryTable("search"),
	social: entryTable("social"),
	ai_assistant: entryTable("ai_assistant"),
	email: entryTable("email"),
	paid: entryTable("paid"),
	referral: entryTable("referral"),
};

const NEXT: [string, number][] = [
	["/", 6],
	["/pricing", 5],
	["/features", 10],
	["/docs", 8],
	["/docs/install", 5],
	["/blog", 8],
	["/about", 3],
	["/contact", 2],
	["/changelog", 3],
	["/login", 2],
	...POSTS.map((path) => [path, 2] as [string, number]),
	...DOCS.slice(2).map((path) => [path, 2] as [string, number]),
];

/** The number of page views a session has. */
const VIEWS: [number, number][] = [
	[1, 46],
	[2, 20],
	[3, 13],
	[4, 8],
	[5, 5],
	[6, 3],
	[8, 2],
	[12, 1],
];

/** How much more or less each channel looks at the pricing page. */
const PRICING_BOOST: Record<Channel, number> = {
	direct: 1.1,
	search: 1,
	social: 0.6,
	ai_assistant: 1.2,
	email: 1.2,
	paid: 1.6,
	referral: 0.8,
};

const SEARCH_HOSTS: [string, number][] = [
	["www.google.com", 10],
	["www.google.de", 2],
	["www.google.co.uk", 2],
	["www.bing.com", 2],
	["duckduckgo.com", 1.5],
	["search.brave.com", 0.5],
	["www.ecosia.org", 0.4],
	["www.baidu.com", 0.3],
];
const SOCIAL_HOSTS = [
	"t.co",
	"www.facebook.com",
	"www.reddit.com",
	"www.linkedin.com",
	"bsky.app",
	"www.youtube.com",
	"lnkd.in",
];
const AI_HOSTS = [
	"chatgpt.com",
	"perplexity.ai",
	"claude.ai",
	"gemini.google.com",
	"copilot.microsoft.com",
];
const REFERRAL_HOSTS = [
	"news.example",
	"dev-weekly.example",
	"indie-letter.example",
	"blog.partner.example",
	"forum.example",
	"docs.partner.example",
];
const CAMPAIGNS = [
	"spring-sale",
	"weekly-digest",
	"launch-announcement",
	"winback",
	"black-friday",
];
const KEYWORDS = [
	"web analytics",
	"privacy analytics",
	"simple analytics tool",
	"self hosted analytics",
];

/** Where the visit came from, as the address and the browser would have given it. */
interface Origin {
	referrerHost: string | null;
	params: Record<string, string>;
	hasClickId: boolean;
}

/** The referrer and the parameters that lead the classifier to `channel`. */
function originFor(rng: Rng, channel: Channel): Origin {
	switch (channel) {
		case "direct":
			return { referrerHost: null, params: {}, hasClickId: false };
		case "search":
			return {
				referrerHost: rng.weighted(SEARCH_HOSTS),
				params: {},
				hasClickId: false,
			};
		case "social": {
			const referrerHost = rng.pick(SOCIAL_HOSTS);
			if (!rng.chance(0.25))
				return { referrerHost, params: {}, hasClickId: false };
			return {
				referrerHost,
				params: {
					utm_medium: "social",
					utm_source: rng.pick(["twitter", "linkedin", "reddit"]),
					utm_campaign: `launch-${rng.int(1, 4)}`,
				},
				hasClickId: false,
			};
		}
		case "ai_assistant":
			return rng.chance(0.3)
				? {
						referrerHost: null,
						params: { utm_source: "chatgpt.com" },
						hasClickId: false,
					}
				: { referrerHost: rng.pick(AI_HOSTS), params: {}, hasClickId: false };
		case "email":
			return rng.chance(0.2)
				? { referrerHost: "mail.google.com", params: {}, hasClickId: false }
				: {
						referrerHost: null,
						params: {
							utm_medium: "email",
							utm_source: "newsletter",
							utm_campaign: rng.pick(CAMPAIGNS),
							utm_content: rng.pick(["header-link", "button", "footer"]),
						},
						hasClickId: false,
					};
		case "paid":
			return rng.chance(0.5)
				? {
						referrerHost: "www.google.com",
						params: {
							utm_medium: "cpc",
							utm_source: "google",
							utm_campaign: rng.pick(CAMPAIGNS),
							utm_term: rng.pick(KEYWORDS),
							utm_content: rng.pick(["ad-a", "ad-b", "ad-c"]),
						},
						hasClickId: false,
					}
				: {
						referrerHost: rng.pick(["www.google.com", "www.facebook.com"]),
						params: {},
						hasClickId: true,
					};
		case "referral":
			return {
				referrerHost: rng.pick(REFERRAL_HOSTS),
				params: rng.chance(0.15) ? { ref: "partner" } : {},
				hasClickId: false,
			};
	}
}

const EXTRAS: [string, number, (rng: Rng) => Properties][] = [
	[
		"cta_click",
		0.1,
		(r) => ({
			button: r.pick(["hero", "nav", "footer", "pricing_card"]),
			position: r.int(1, 6),
		}),
	],
	[
		"download",
		0.05,
		(r) => ({
			file: r.pick(["whitepaper.pdf", "report-2026.pdf", "starter-kit.zip"]),
			size_kb: r.int(80, 5000),
		}),
	],
	[
		"search",
		0.04,
		(r) => ({
			query: r.pick(["pricing", "install", "api key", "export"]),
			results: r.int(0, 40),
		}),
	],
	[
		"newsletter_signup",
		0.04,
		(r) => ({ placement: r.pick(["footer", "popup", "blog"]) }),
	],
	[
		"outbound_click",
		0.04,
		(r) => ({ target: r.pick(["github", "docs-partner", "status-page"]) }),
	],
	[
		"video_play",
		0.03,
		(r) => ({ seconds_watched: r.int(3, 240), muted: r.chance(0.3) }),
	],
];

const PLANS = ["free", "pro", "team"];

function weightedChannel(site: DemoSite, rng: Rng): Channel {
	return rng.weighted(
		(Object.keys(site.channelWeights) as Channel[]).map(
			(c) => [c, site.channelWeights[c]] as const,
		),
	);
}

/** The steps of an ordinary session. */
function ordinarySteps(site: DemoSite, rng: Rng, channel: Channel): Step[] {
	const views = rng.weighted(VIEWS);
	const paths = [rng.weighted(ENTRY[channel])];
	while (paths.length < views) {
		const next = rng.weighted(NEXT);
		paths.push(next === paths[paths.length - 1] ? "/" : next);
	}
	// The funnel's second step. A session that wants pricing has one more page.
	if (
		rng.chance(site.pricingRate * PRICING_BOOST[channel]) &&
		!paths.includes("/pricing")
	) {
		if (paths.length === 1) paths.push("/pricing");
		else paths[rng.int(1, paths.length - 1)] = "/pricing";
	}
	const reached = paths.includes("/pricing");
	const started = reached && rng.chance(0.4);
	const completed = started && rng.chance(0.55);
	const plan = rng.pick(PLANS);

	const steps: Step[] = [];
	let signedUp = false;
	for (const path of paths) {
		steps.push({ kind: "pv", path });
		if (path === "/pricing" && started && !signedUp) {
			signedUp = true;
			steps.push({ kind: "pv", path: "/signup" });
			steps.push({ kind: "ev", name: "signup_started", properties: { plan } });
			if (completed) {
				steps.push({
					kind: "ev",
					name: "signup_completed",
					properties: { plan, method: rng.pick(["email", "github", "google"]) },
				});
				steps.push({ kind: "pv", path: "/welcome" });
			}
		}
	}
	for (const [name, probability, make] of EXTRAS) {
		if (rng.chance(probability)) {
			steps.splice(rng.int(1, steps.length), 0, {
				kind: "ev",
				name,
				properties: make(rng),
			});
		}
	}
	return steps;
}

/** The steps of a planted session, and the referrer it needs when it has to differ. */
function specialSteps(
	special: Special,
	rng: Rng,
): { steps: Step[]; referrerHost: string | null; origin?: Origin } {
	if (special.kind === "channel") return { steps: [], referrerHost: null };
	const value = hostileValue(special.field, special.cls);
	switch (special.field) {
		case "referrer_host":
			return {
				steps: [
					{ kind: "pv", path: "/" },
					{ kind: "pv", path: "/pricing" },
				],
				referrerHost: value,
			};
		case "path": {
			// Every other class is a single page, so the hostile path is also the exit page.
			const single = HOSTILE_CLASSES.indexOf(special.cls) % 2 === 0;
			return {
				steps: single
					? [{ kind: "pv", path: value }]
					: [
							{ kind: "pv", path: value },
							{ kind: "pv", path: "/pricing" },
						],
				referrerHost: null,
			};
		}
		case "event_name":
			return {
				steps: [
					{ kind: "pv", path: "/blog" },
					{ kind: "ev", name: value, properties: {} },
				],
				referrerHost: null,
			};
		case "utm_campaign":
			// A paid visit from a search, the way a campaign link brings one.
			return {
				steps: [
					{ kind: "pv", path: "/pricing" },
					{ kind: "pv", path: "/" },
				],
				referrerHost: null,
				origin: {
					referrerHost: "www.google.com",
					params: {
						utm_medium: "cpc",
						utm_source: "google",
						utm_campaign: value,
					},
					hasClickId: false,
				},
			};
		case "property_value":
			return {
				steps: [
					{ kind: "pv", path: "/" },
					{
						kind: "ev",
						name: "feedback_sent",
						properties: { message: value, rating: rng.int(1, 5) },
					},
				],
				referrerHost: null,
			};
	}
}

export interface BuildOptions {
	/** Start no later than this, so that the session ends before the day does. */
	dayEndMs: number;
	/** The channel to aim for. The label is still the classifier's. */
	channel?: Channel;
	special?: Special;
}

/** The events of one session, newest state of the session on each of them. */
export function buildSession(
	site: DemoSite,
	siteId: string,
	rng: Rng,
	startMs: number,
	visitorId: Buffer,
	options: BuildOptions,
): NewEvent[] {
	const { special } = options;
	const channel =
		special?.kind === "channel"
			? special.channel
			: (options.channel ?? weightedChannel(site, rng));
	let origin = originFor(
		rng,
		special?.kind === "hostile" && special.field === "referrer_host"
			? "referral"
			: channel,
	);
	let steps: Step[];
	if (special?.kind === "hostile") {
		const planted = specialSteps(special, rng);
		steps = planted.steps;
		if (planted.origin !== undefined) origin = planted.origin;
		else if (planted.referrerHost !== null) {
			origin = {
				referrerHost: planted.referrerHost,
				params: {},
				hasClickId: false,
			};
		}
	} else {
		steps = ordinarySteps(site, rng, channel);
	}

	// When each step happens, from the start. A session that would run too
	// long loses its last steps, which keeps the funnel's order.
	const offsets: number[] = [];
	let at = 0;
	for (let i = 0; i < steps.length; i++) {
		if (i > 0) {
			const step = steps[i] as Step;
			at +=
				step.kind === "pv"
					? rng.int(8, 150) * 1000 + rng.int(0, 999)
					: rng.int(1, 25) * 1000 + rng.int(0, 999);
			if (at > MAX_SPAN_MS) break;
		}
		offsets.push(at);
	}
	steps = steps.slice(0, offsets.length);
	const begin = Math.min(startMs, options.dayEndMs - at - 1);

	const roll = rng.next();
	const hostname =
		roll < 0.55
			? (site.hostnames[0] as string)
			: roll < 0.9
				? (site.hostnames[1] ?? (site.hostnames[0] as string))
				: (site.hostnames[2] ?? (site.hostnames[0] as string));

	const entry = (steps[0] as { path: string }).path;
	const session: SessionRecord = {
		id: rng.uuid(),
		siteId,
		visitorId,
		startedAt: new Date(begin),
		lastActivityAt: new Date(begin + at),
		entryPage: entry,
		exitPage: entry,
		pageviews: 0,
		events: steps.length,
		source: {
			...classifySource({
				referrerHost: origin.referrerHost,
				params: origin.params,
				hasClickId: origin.hasClickId,
				ownHosts: site.hostnames,
			}),
			landingPage: entry,
		},
	};

	const events: NewEvent[] = [];
	let page = entry;
	steps.forEach((step, i) => {
		if (step.kind === "pv") {
			page = step.path;
			session.pageviews++;
		}
		const landing = i === 0;
		events.push({
			siteId,
			type: step.kind === "pv" ? "pageview" : "event",
			name: step.kind === "ev" ? step.name : null,
			receivedAt: new Date(begin + (offsets[i] as number)),
			properties: step.kind === "ev" ? step.properties : {},
			hostname,
			path: page,
			params: landing ? origin.params : {},
			hasClickId: landing ? origin.hasClickId : false,
			visitorId,
			sessionId: session.id,
			session,
		});
	});
	session.exitPage = page;
	return events;
}
