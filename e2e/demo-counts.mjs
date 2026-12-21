// What the demo generator says one demo site's numbers are, worked out without
// the query engine. The generator is the one the seeding used, with the same
// seed and end date, so its events are the events in the database. This module
// counts them itself, and it cuts a local day with the JavaScript time zone
// database where the query engine uses the database's. Two engines that agree
// are a better check than one that agrees with itself.
//
// The script runs inside the server container, where the built generator is.
// It reads no database.
import { runInServer, SEED, SEED_END } from "./stack.mjs";

const SCRIPT = (params) => `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const load = (name) => import(pathToFileURL(join(process.cwd(), "dist/demo", name)).href);
const { siteBatches } = await load("dataset.js");
const { planSites } = await load("plan.js");
const P = ${JSON.stringify(params)};
const options = { seed: P.seed, endDate: new Date(P.end + "T00:00:00Z"), scale: 1 };
const site = planSites(options).find((s) => s.slug === P.slug);
const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: site.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
});
const day = (date) => fmt.format(date);
const inRange = (date) => day(date) >= P.from && day(date) <= P.to;
const passes = (session) => {
  if (!P.filter) return true;
  if (!session || !session.source) return false;
  const value = { channel: session.source.channel, source: session.source.source,
    utm_campaign: session.source.utmCampaign, landing_page: session.source.landingPage,
    referrer_host: session.source.referrerHost }[P.filter.dimension];
  return value === P.filter.value;
};
const visitors = new Set();
let pageviews = 0;
const sessions = new Map();
for (const batch of siteBatches(site, options)) {
  for (const event of batch) {
    if (event.session?.kind && event.session.kind !== "person") continue;
    if (event.session) {
      const kept = sessions.get(event.session.id);
      if (!kept || event.session.lastActivityAt > kept.lastActivityAt) sessions.set(event.session.id, event.session);
    }
    if (!inRange(event.receivedAt) || !passes(event.session)) continue;
    if (event.visitorId) visitors.add(event.visitorId.toString("hex"));
    if (event.type === "pageview") pageviews++;
  }
}
let count = 0, bounces = 0, seconds = 0;
for (const s of sessions.values()) {
  if (!inRange(s.startedAt) || !passes(s)) continue;
  count++;
  if (s.pageviews === 1 && s.events === 1) bounces++;
  seconds += Math.max(0, Math.floor((s.lastActivityAt - s.startedAt) / 1000));
}
process.stdout.write(JSON.stringify({
  visitors: visitors.size, sessions: count, pageviews,
  bounce_rate: count === 0 ? null : bounces / count,
  avg_session_duration: count === 0 ? null : seconds / count,
}));
`;

/**
 * @param {{ slug: string, from: string, to: string, filter?: { dimension: "channel" | "source" | "utm_campaign" | "landing_page" | "referrer_host", value: string } }} query
 * `from` and `to` are local days of the site, both included.
 */
export function demoCounts({ slug, from, to, filter }) {
	return runInServer(
		SCRIPT({
			seed: SEED,
			end: SEED_END,
			slug,
			from,
			to,
			filter: filter ?? null,
		}),
	);
}

const LINKS_SCRIPT = (params) => `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const load = (name) => import(pathToFileURL(join(process.cwd(), "dist/demo", name)).href);
const { siteLinks } = await load("links.js");
const { planSites } = await load("plan.js");
const { HOSTILE_CLASSES, hostileUserId } = await load("hostile.js");
const P = ${JSON.stringify(params)};
const options = { seed: P.seed, endDate: new Date(P.end + "T00:00:00Z"), scale: 1 };
const site = planSites(options).find((s) => s.slug === P.slug);
const hostile = new Set(HOSTILE_CLASSES.map(hostileUserId));
const users = new Set();
const byVisitor = new Map();
for (const link of siteLinks(site, options)) {
  users.add(link.userId);
  const hex = link.visitorId.toString("hex");
  const set = byVisitor.get(hex) ?? new Set();
  set.add(link.userId);
  byVisitor.set(hex, set);
}
const shared = [...byVisitor].filter(([, set]) => set.size > 1).map(([hex]) => hex);
process.stdout.write(JSON.stringify({
  users: [...users].sort(),
  hostile: [...users].filter((user) => hostile.has(user)),
  shared: shared[0] ?? null,
}));
`;

/**
 * What the demo generator linked on one demo site (#78), worked out without
 * the database. `users` is every user id a link names, `hostile` those that
 * are hostile strings, and `shared` the visitor id, as 32 hex characters, that
 * two users were linked to, or null.
 *
 * @param {{ slug: string }} query
 * @returns {{ users: string[], hostile: string[], shared: string | null }}
 */
export function demoLinks({ slug }) {
	return runInServer(LINKS_SCRIPT({ seed: SEED, end: SEED_END, slug }));
}

const SITES_SCRIPT = (params) => `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const load = (name) => import(pathToFileURL(join(process.cwd(), "dist/demo", name)).href);
const { planSites } = await load("plan.js");
const P = ${JSON.stringify(params)};
const options = { seed: P.seed, endDate: new Date(P.end + "T00:00:00Z"), scale: 1 };
process.stdout.write(JSON.stringify(planSites(options)
  .filter((s) => s.identities !== null)
  .map((s) => ({ slug: s.slug, ...s.identities }))));
`;

/**
 * The demo sites whose sessions the generator links to users (#78), each with
 * whether it holds the shared visitor id and whether it holds the hostile
 * user ids. One script in the server, so a flow waits once.
 *
 * @returns {{ slug: string, shared: boolean, hostile: boolean }[]}
 */
export function demoLinkedSites() {
	return runInServer(SITES_SCRIPT({ seed: SEED, end: SEED_END }));
}
