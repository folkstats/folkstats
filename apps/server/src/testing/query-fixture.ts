import type {
	NewEvent,
	SessionRecord,
	SessionSource,
} from "../store/event-store.js";
import type { Site } from "../store/site-store.js";

/**
 * The fixture of the query API's tests, worked out by hand (#13). It makes
 * events and sessions and names no table, so the tests of the query routes
 * and the equivalence tests of the store (#158) can load the same rows.
 *
 * Site A is in Europe/Stockholm and site B in UTC. What each session is
 * worth in an answer is in the comment on it, and the answers are worked out
 * in `query/query.itest.ts`.
 */

export interface Ev {
	at: string;
	type: "pageview" | "event";
	name?: string;
	path: string | null;
	props?: Record<string, string>;
}

export interface Sess {
	n: number;
	site: "A" | "B";
	visitor: number;
	/** null is a session from before migration 0007, with no label. */
	source: SessionSource | null;
	events: Ev[];
}

interface Utm {
	utmSource: string | null;
	utmMedium: string | null;
	utmCampaign: string | null;
	utmTerm: string | null;
	utmContent: string | null;
}
const NO_UTM: Utm = {
	utmSource: null,
	utmMedium: null,
	utmCampaign: null,
	utmTerm: null,
	utmContent: null,
};
const src = (
	channel: SessionSource["channel"],
	source: string | null,
	referrerHost: string | null,
	landingPage: string,
	utm: Partial<Utm> = {},
): SessionSource => ({
	channel,
	source,
	referrerHost,
	...NO_UTM,
	...utm,
	landingPage,
	rulesVersion: 1,
});
const pv = (at: string, path: string): Ev => ({ at, type: "pageview", path });
const custom = (
	at: string,
	name: string,
	path: string | null,
	props: Record<string, string> = {},
): Ev => ({ at, type: "event", name, path, props });

/**
 * THE FIXTURE. One row per session, with its events. The comment on each
 * says what the session is worth in the answers below.
 */
export const SESSIONS: Sess[] = [
	// S1: v1, 3 page views, crosses local midnight (21:30Z is Oct 24 23:30
	// CEST, 22:40Z is Oct 25 00:40 CEST). Duration 21:30 to 22:40 = 4200 s.
	// Not a bounce. Pages 3.
	{
		n: 1,
		site: "A",
		visitor: 1,
		source: src("search", "Google", "www.google.com", "/"),
		events: [
			pv("2026-10-24T21:30:00Z", "/"),
			pv("2026-10-24T21:40:00Z", "/pricing"),
			pv("2026-10-24T22:40:00Z", "/docs"),
		],
	},
	// S2: v2, one page view at Oct 25 00:30 CEST. Bounce. 0 s. Pages 1.
	{
		n: 2,
		site: "A",
		visitor: 2,
		source: src("direct", null, null, "/"),
		events: [pv("2026-10-24T22:30:00Z", "/")],
	},
	// S3: v3, 2 page views and a signup (plan pro), Oct 25 11:00 CET. 300 s.
	// Not a bounce. Pages 2, events 3.
	{
		n: 3,
		site: "A",
		visitor: 3,
		source: src("social", "Reddit", "www.reddit.com", "/blog"),
		events: [
			pv("2026-10-25T10:00:00Z", "/blog"),
			pv("2026-10-25T10:02:00Z", "/pricing"),
			custom("2026-10-25T10:05:00Z", "signup", "/pricing", { plan: "pro" }),
		],
	},
	// S4: v4, one page view at Oct 25 23:30 CET (22:30Z), the last half hour of
	// the 25 hour day. Bounce. Paid, with the five campaign fields.
	{
		n: 4,
		site: "A",
		visitor: 4,
		source: src("paid", "Google", "www.google.com", "/", {
			utmSource: "google",
			utmMedium: "cpc",
			utmCampaign: "spring",
			utmTerm: "shoes",
			utmContent: "a",
		}),
		events: [pv("2026-10-25T22:30:00Z", "/")],
	},
	// S5: v5, a page view at Oct 26 00:30 CET (23:30Z, the same UTC day as S4)
	// and a signup (plan free) 15 minutes later. 900 s. Events 2, so no bounce.
	{
		n: 5,
		site: "A",
		visitor: 5,
		source: src("referral", "blog.example.net", "blog.example.net", "/"),
		events: [
			pv("2026-10-25T23:30:00Z", "/"),
			custom("2026-10-25T23:45:00Z", "signup", "/", { plan: "free" }),
		],
	},
	// S6: v6, Oct 26 10:00 CET. 2 page views and a download. 720 s. No bounce.
	{
		n: 6,
		site: "A",
		visitor: 6,
		source: src("search", "Bing", "www.bing.com", "/pricing"),
		events: [
			pv("2026-10-26T09:00:00Z", "/pricing"),
			pv("2026-10-26T09:10:00Z", "/signup"),
			custom("2026-10-26T09:12:00Z", "download", "/signup", {
				file: "guide.pdf",
			}),
		],
	},
	// S7: v7, Oct 22. 2 page views, 1800 s. No bounce. In the comparison of the
	// 24th to the 26th and in the seven day preset.
	{
		n: 7,
		site: "A",
		visitor: 7,
		source: src("search", "Google", "www.google.com", "/"),
		events: [
			pv("2026-10-22T10:00:00Z", "/"),
			pv("2026-10-22T10:30:00Z", "/pricing"),
		],
	},
	// S8: v8, Oct 23. One page view, bounce. A session from before
	// migration 0007, with no channel at all.
	{
		n: 8,
		site: "A",
		visitor: 8,
		source: null,
		events: [pv("2026-10-23T08:00:00Z", "/")],
	},
	// S9: v9, Oct 27 13:00 CET. One page view, bounce.
	{
		n: 9,
		site: "A",
		visitor: 9,
		source: src("direct", null, null, "/"),
		events: [pv("2026-10-27T12:00:00Z", "/")],
	},
	// S10: v10, Oct 20. The only thing in the seven days before the seven day
	// preset of Oct 28.
	{
		n: 10,
		site: "A",
		visitor: 10,
		source: src("direct", null, null, "/"),
		events: [pv("2026-10-20T10:00:00Z", "/")],
	},
	// The clocks go forward on Mar 29, a 23 hour day. Four sessions of one page
	// view each. v11 is Mar 28 23:30 CET (22:30Z), the last half hour of Mar 28.
	// v12 is Mar 29 00:30 CET (Mar 28 23:30Z). v13 is Mar 29 23:30 CEST
	// (21:30Z). v14 is Mar 30 00:30 CEST (Mar 29 22:30Z).
	{
		n: 11,
		site: "A",
		visitor: 11,
		source: src("direct", null, null, "/"),
		events: [pv("2026-03-28T22:30:00Z", "/")],
	},
	{
		n: 12,
		site: "A",
		visitor: 12,
		source: src("direct", null, null, "/"),
		events: [pv("2026-03-28T23:30:00Z", "/")],
	},
	{
		n: 13,
		site: "A",
		visitor: 13,
		source: src("direct", null, null, "/"),
		events: [pv("2026-03-29T21:30:00Z", "/")],
	},
	{
		n: 14,
		site: "A",
		visitor: 14,
		source: src("direct", null, null, "/"),
		events: [pv("2026-03-29T22:30:00Z", "/")],
	},
	// A path with the two characters that mean something in a LIKE pattern.
	{
		n: 15,
		site: "A",
		visitor: 15,
		source: src("direct", null, null, "/50%_off"),
		events: [pv("2026-03-10T12:00:00Z", "/50%_off")],
	},
	// Site B, in UTC. Shares values with A (the channel search, the source
	// Google, the campaign spring, the path /, the event name signup and the
	// property plan with the value pro) so a wall that leaks shows.
	{
		n: 21,
		site: "B",
		visitor: 21,
		source: src("search", "Google", "www.google.com", "/"),
		events: [
			pv("2026-10-24T12:00:00Z", "/"),
			pv("2026-10-24T12:05:00Z", "/pricing"),
		],
	},
	{
		n: 22,
		site: "B",
		visitor: 22,
		source: src("search", "Google", "www.google.com", "/"),
		events: [
			pv("2026-10-25T12:00:00Z", "/"),
			custom("2026-10-25T12:01:00Z", "signup", "/", { plan: "pro" }),
		],
	},
	{
		n: 23,
		site: "B",
		visitor: 23,
		source: src("direct", null, null, "/b-only"),
		events: [pv("2026-10-25T13:00:00Z", "/b-only")],
	},
	{
		n: 24,
		site: "B",
		visitor: 24,
		source: src("search", "Google", "www.google.com", "/", {
			utmCampaign: "spring",
		}),
		events: [
			pv("2026-10-26T08:00:00Z", "/"),
			pv("2026-10-26T08:01:00Z", "/"),
			pv("2026-10-26T08:02:00Z", "/"),
		],
	},
];

/**
 * A page view with no session and no visitor, as a row from before
 * migration 0005 looks. Site A, Oct 26 12:00 CET (10:00Z).
 */
export const LEGACY_AT = "2026-10-26T10:00:00Z";

const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export function eventsOf(site: Site, sess: Sess): NewEvent[] {
	const first = sess.events[0] as Ev;
	const last = sess.events[sess.events.length - 1] as Ev;
	const withAddress = sess.events.filter((e) => e.path !== null);
	const pageviews = sess.events.filter((e) => e.type === "pageview").length;
	const session: SessionRecord = {
		id: uuid(sess.n),
		siteId: site.id,
		visitorId: Buffer.alloc(16, sess.visitor),
		startedAt: new Date(first.at),
		lastActivityAt: new Date(last.at),
		entryPage: withAddress[0]?.path ?? null,
		exitPage: withAddress[withAddress.length - 1]?.path ?? null,
		pageviews,
		events: sess.events.length,
		...(sess.source === null ? {} : { source: sess.source }),
	};
	return sess.events.map((e) => ({
		siteId: site.id,
		type: e.type,
		name: e.name ?? null,
		receivedAt: new Date(e.at),
		properties: e.props ?? {},
		hostname: e.path === null ? null : "example.test",
		path: e.path,
		params: {},
		hasClickId: false,
		visitorId: session.visitorId,
		sessionId: session.id,
		session,
	}));
}
