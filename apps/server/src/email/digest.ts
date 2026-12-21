import { privacyFunnelAllowed } from "@folkstats/core";
import type pg from "pg";
import type { LocalDateRange } from "../query/definitions.js";
import { addDays, previousRange } from "../query/range.js";
import { isChannel } from "../sources/channels.js";
import { readDailySales } from "../store/daily-sales.js";
import type { EventStore } from "../store/event-store.js";
import type { FunnelStore } from "../store/pg-funnel-store.js";
import type { Site, SiteStore } from "../store/site-store.js";
import type { TrackingPlanStore } from "../store/tracking-plan-store.js";
import { isoMinorUnits } from "../stripe/money.js";
import { withEmailFooter } from "./footer.js";
import { highlights } from "./highlights.js";
import type { PgEmailOutbox } from "./outbox.js";
import type { PgEmailSetup } from "./setup.js";

export interface DigestReads {
	store: Pick<
		EventStore,
		| "timeSeriesMany"
		| "breakdown"
		| "revenueTotals"
		| "funnel"
		| "markerComparison"
	>;
	pool: pg.Pool;
	funnels: Pick<FunnelStore, "list">;
	plans: Pick<TrackingPlanStore, "get">;
}

// Noon UTC closes Sunday even at UTC-12. The two weeks are cut at
// calendar midnights in each site's own zone by the reporting queries.
export function digestSchedule(at: Date) {
	const day = new Date(at.getTime() - 12 * 3600_000);
	const weekday = day.getUTCDay() || 7;
	const endDate = addDays(day.toISOString().slice(0, 10), 1 - weekday);
	return { weekday, range: { startDate: addDays(endDate, -7), endDate } };
}
const dates = ({ startDate, endDate }: LocalDateRange) => ({
	from: startDate,
	to: addDays(endDate, -1),
});
function number(value: number | null | undefined) {
	if (typeof value !== "number" || !Number.isSafeInteger(value))
		throw Error("Unavailable report count.");
	return value;
}
type Money = Map<string, string>;
function amount(currency: string, minor: number) {
	const digits = isoMinorUnits(currency);
	if (digits === null || !/^[A-Z]{3}$/.test(currency))
		throw Error("Unknown currency.");
	const units = Math.abs(number(minor))
		.toString()
		.padStart(digits + 1, "0");
	return (
		(minor < 0 ? "-" : "") +
		(digits ? `${units.slice(0, -digits)}.${units.slice(-digits)}` : units)
	);
}
async function sales(
	deps: DigestReads,
	site: Site,
	range: LocalDateRange,
	at: Date,
) {
	const money: Money = new Map();
	if (site.settings.analytics_mode === "privacy") {
		const result = await readDailySales(deps.pool, site.id, dates(range), at);
		if ("error" in result || result.value.time_zone !== site.timeZone)
			throw Error("Daily sales unavailable.");
		for (const row of result.value.currencies)
			if (row.net_minor !== null)
				money.set(
					row.currency,
					`${amount(row.currency, row.net_minor)} (${row.reported_days} of 7 days)`,
				);
		return { money, customers: null, warning: false };
	}
	const result = await deps.store.revenueTotals({
		siteId: site.id,
		timeZone: site.timeZone,
		range,
		baseCurrency: site.baseCurrency,
		filters: [],
		touch: "first",
		livemode: true,
	});
	for (const row of result.figures.money)
		money.set(row.currency, amount(row.currency, row.net));
	return {
		money,
		customers: number(result.figures.newCustomers),
		warning: result.paymentWarnings.length > 0,
	};
}
async function channels(deps: DigestReads, site: Site, range: LocalDateRange) {
	const result = await deps.store.breakdown({
		siteId: site.id,
		timeZone: site.timeZone,
		range,
		metrics: ["sessions"],
		dimension: "channel",
		filters: [],
		propertyKey: null,
		kinds: ["person"],
		limit: 10,
		offset: 0,
		sortBy: "sessions",
		direction: "desc",
	});
	const rows = new Map<string, number>();
	for (const row of result.rows)
		if (isChannel(row.value)) rows.set(row.value, number(row.values.sessions));
	return rows;
}
async function conversions(
	deps: DigestReads,
	site: Site,
	week: LocalDateRange,
	previous: LocalDateRange,
) {
	const lines: string[] = [];
	const privacy = site.settings.analytics_mode === "privacy";
	const plan = await deps.plans.get(site.id);
	let after = "";
	for (;;) {
		const page = await deps.funnels.list(site.id, after, 50);
		for (const funnel of page) {
			after = funnel.slug;
			if (privacy && !privacyFunnelAllowed(funnel, plan)) continue;
			const last = funnel.steps.at(-1);
			const event = last && "event" in last ? last.event : null;
			// No labels, paths, rule values, arbitrary visitor strings or link-like text.
			// Even a declared name is data. Keep it on one short line in both formats.
			const goal =
				event &&
				Object.hasOwn(plan.events, event) &&
				/^[A-Za-z0-9_+()=</>-]{1,60}$/.test(event) &&
				!event.includes("//")
					? ` (${event})`
					: "";
			const rate = async (range: LocalDateRange) => {
				const { actors } = await deps.store.funnel({
					siteId: site.id,
					timeZone: site.timeZone,
					range,
					funnel,
					countingUnit: privacy ? "session" : "actor",
					filters: [],
					kinds: ["person"],
					dimension: null,
					limit: 1,
					offset: 0,
				});
				const first = number(actors[0]),
					done = number(actors.at(-1));
				if (!first) return "no entries";
				return `${done} of ${first} (${((100 * done) / first).toFixed(1)}%)`;
			};
			lines.push(
				`Funnel ${funnel.slug}${goal} · ${await rate(week)} vs ${await rate(previous)}`,
			);
		}
		if (page.length < 50) return lines;
	}
}

export async function readDigestSite(deps: DigestReads, site: Site, at: Date) {
	const { range } = digestSchedule(at);
	const previous = previousRange(range);
	const [now, before] = await deps.store.timeSeriesMany(
		[range, previous].map((period) => ({
			siteId: site.id,
			timeZone: site.timeZone,
			range: period,
			metrics: ["visitors", "sessions", "events"],
			interval: "all",
			filters: [],
			kinds: ["person"],
		})),
	);
	const recent = now?.points[0]?.values,
		old = before?.points[0]?.values;
	const sessions = number(recent?.sessions),
		visitors = number(recent?.visitors);
	const quiet = !sessions && !visitors && !number(recent?.events);
	const sources = await channels(deps, site, range),
		prior = await channels(deps, site, previous);
	const current = await sales(deps, site, range, at),
		past = await sales(deps, site, previous, at);
	const privacy = site.settings.analytics_mode === "privacy";
	const lines = [
		`Visitors ${visitors} vs ${number(old?.visitors)} · Sessions ${sessions} vs ${number(old?.sessions)}`,
	];
	if (quiet) lines.push("It was a quiet week. No visits were recorded.");
	if (sources.size)
		lines.push(
			"Top sources by channel, in sessions · " +
				[...sources]
					.slice(0, 3)
					.map(([name, value]) => `${name} ${value} vs ${prior.get(name) ?? 0}`)
					.join(" · "),
		);
	const missing = privacy ? "unreported" : "0";
	if (privacy && !current.money.size)
		lines.push("No daily sales reported this week.");
	for (const code of new Set([...current.money.keys(), ...past.money.keys()])) {
		lines.push(
			`${privacy ? "Reported daily sales, net" : "Net revenue"} ${code} ${current.money.get(code) ?? missing} vs ${past.money.get(code) ?? missing}`,
		);
	}
	if (!privacy)
		lines.push(`New customers ${current.customers} vs ${past.customers}`);
	if (current.warning || past.warning)
		lines.push("Check payment warnings before relying on these totals.");
	lines.push(...(await conversions(deps, site, range, previous)));
	const optional = await highlights(
		deps,
		site,
		dates(range),
		dates(previous),
		at,
	);
	return {
		grant: optional.grant,
		highlights: optional.lines,
		siteId: site.id,
		slug: site.slug,
		zone: site.timeZone,
		week: dates(range),
		previous: dates(previous),
		sessions,
		lines,
	};
}
export type DigestSite = Awaited<ReturnType<typeof readDigestSite>>;
const escapeHtml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function buildDigest(sites: DigestSite[], includeHighlights = true) {
	const ordered = sites.toSorted(
		(a, b) => b.sessions - a.sessions || a.slug.localeCompare(b.slug, "en"),
	);
	const first = ordered[0];
	if (!first) throw Error("No authorized sites.");
	const subject = `Weekly report · ${first.week.from} to ${first.week.to}`;
	const compare = `Compared with ${first.previous.from} to ${first.previous.to}. Dates use each site's time zone.`;
	const sections = [[subject, compare]];
	for (const site of ordered) {
		const heading = `${site.slug} · ${site.zone} · ${site.week.from} to ${site.week.to}`;
		const lines = [heading, ...site.lines];
		if (includeHighlights) lines.push(...site.highlights);
		sections.push(site === first ? lines : [lines.join(" · ")]);
	}
	return {
		subject,
		text: sections.map((lines) => lines.join("\n")).join("\n\n"),
		html: sections
			.map((lines) => `<p>${lines.map(escapeHtml).join("<br>")}</p>`)
			.join("\n"),
	};
}
interface DigestGrant {
	site: Site;
	recipients: { id: string; to: string }[];
	weekday: number;
	mode: "combined" | "per_site";
}
type Group = Pick<DigestGrant, "weekday" | "mode"> & {
	recipient: { id: string; to: string };
	sites: Site[];
};
function groups(grants: DigestGrant[]) {
	const batches = new Map<string, Group>();
	for (const { site, weekday, mode, recipients } of grants) {
		if (site.archivedAt) continue;
		for (const recipient of recipients) {
			const key = JSON.stringify([
				recipient.id,
				mode === "per_site" ? site.id : mode,
			]);
			const batch: Group = batches.get(key) ?? {
				recipient,
				weekday,
				mode,
				sites: [],
			};
			if (recipient.to !== batch.recipient.to)
				throw Error("Recipient changed. Try again.");
			batch.sites.push(site);
			batch.weekday = Math.max(weekday, batch.weekday);
			batches.set(key, batch);
		}
	}
	return batches.values();
}

export async function deliverDigests(
	deps: DigestReads,
	outbox: PgEmailOutbox,
	grants: DigestGrant[],
	at: Date,
	action: "preview" | "queue" | "scheduled",
) {
	const { range, weekday: today } = digestSchedule(at);
	const reports = new Map<string, DigestSite>();
	const messages = [];
	let submitted = 0,
		existing = 0;
	for (const { sites, recipient, weekday, mode } of groups(grants)) {
		if (action === "scheduled" && today !== weekday) continue;
		const first = sites[0];
		if (!first) continue;
		const destination = {
			siteId: first.id,
			kind: "digest" as const,
			logicalKey: range.startDate,
			to: recipient.to,
			...(mode === "combined"
				? { combinedSiteIds: sites.map((site) => site.id) }
				: {}),
		};
		if (action !== "preview" && (await outbox.hasEntry(destination))) {
			existing++;
			continue;
		}
		const included = [];
		for (const site of sites) {
			const report =
				reports.get(site.id) ?? (await readDigestSite(deps, site, at));
			reports.set(site.id, report);
			included.push(report);
		}
		const message = buildDigest(included);
		if (action === "preview")
			messages.push({
				recipient_id: recipient.id,
				weekday,
				mode,
				...withEmailFooter(message),
			});
		else {
			const guards: Record<string, string> = {};
			for (const report of included)
				if (Object.keys(report.grant).length)
					guards[report.siteId] = JSON.stringify(report.grant);
			const guarded = Object.keys(guards).length > 0;
			const base = guarded ? buildDigest(included, false) : null;
			await outbox.enqueue({
				...destination,
				...message,
				...(base
					? { guards, baseDigest: { text: base.text, html: base.html } }
					: {}),
			});
			submitted++;
		}
	}
	return { messages, submitted, existing };
}

export function createDigestRunner(
	deps: DigestReads & {
		sites: Pick<SiteStore, "list">;
		email: Pick<PgEmailSetup, "recipients" | "outbox">;
	},
) {
	return async (action: "preview" | "queue" | "scheduled", at: Date) => {
		const active = await deps.sites.list({
			sort: "slug",
			direction: "asc",
			includeArchived: false,
			limit: 2147483647,
		});
		const grants: DigestGrant[] = [];
		for (const site of active) {
			const settings = site.settings.email;
			if (!settings?.digest) continue;
			const recipients = await deps.email.recipients(site.id, "digest");
			if (recipients.length)
				grants.push({
					site,
					recipients,
					mode: settings.digest_mode,
					weekday: settings.digest_weekday,
				});
		}
		return deliverDigests(deps, deps.email.outbox, grants, at, action);
	};
}
export type RunDigest = ReturnType<typeof createDigestRunner>;
