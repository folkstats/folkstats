import {
	ACTOR_KINDS,
	ATTRIBUTION_STATES,
	type AttributionState,
} from "@folkstats/core";
import { CHANNELS, type Channel } from "../sources/channels.js";
import type { EventStore, NewServerEvent } from "../store/event-store.js";
import type { RevenueStore, RevenueWrite } from "../store/revenue-store.js";
import type {
	DemoDeletion,
	SeedSiteStore,
	SeedStore,
} from "../store/seed-store.js";
import type { Site, SiteStore } from "../store/site-store.js";
import { serverRule } from "../traffic/match.js";
import { DEFAULT_BATCH_SIZE, siteBatches } from "./dataset.js";
import { LinkPicker } from "./links.js";
import { MoneyPicker } from "./money.js";
import { type DemoSite, planSites, windowStart } from "./plan.js";

/**
 * Seeds and resets the demo data (#19). Everything goes through the two
 * stores. The clock is never read here, because the end of the window is an
 * argument, and nothing here prints a row.
 */

/** Why seeding was refused. Each reason names a site by the slug the seed gave it, and nothing a person wrote. */
export class SeedRefusedError extends Error {
	override name = "SeedRefusedError";
	constructor(readonly reasons: string[]) {
		super(
			`Seeding was refused. ${reasons.join(" ")} Nothing was written. Use --force only to write demo events into an existing site that is not a demo site, which a reset never removes.`,
		);
	}
}

export interface SeedOptions {
	sites: SiteStore & SeedSiteStore;
	store: EventStore & SeedStore;
	/**
	 * Where the demo money goes (#14). Left out, no revenue is written, which
	 * a test uses to show that the money changes no other row.
	 */
	revenue?: RevenueStore;
	seed: string;
	/** The first instant after the 90 days, at 00:00 UTC. */
	endDate: Date;
	scale: number;
	/** Write into an existing site that is not a demo site, instead of refusing. */
	force: boolean;
	batchSize?: number;
}

export interface SeedSummary {
	sites: number;
	emptySites: number;
	silentSites: number;
	/** Sites that were not demo sites and were written into because of `force`. */
	writtenIntoExisting: number;
	events: number;
	sessions: number;
	/** Revenue rows written (#14). None go into a site that is not a demo site. */
	revenueEvents: number;
	/**
	 * The rows written in each attribution state, as the revenue store's
	 * resolver gave it (#227). The seed decides none of them.
	 */
	revenueStates: Record<AttributionState, number>;
	/** Sessions linked to a user (#78). None in a site that is not a demo site. */
	links: number;
	/** Visitor ids marked as shared, because a link named a second user (#78). */
	sharedVisitors: number;
	byChannel: Record<Channel, number>;
	/** The months whose partition seeding made, as `YYYY-MM`. */
	partitionsMade: string[];
}

/** Where the events of one planned site go. */
interface Target {
	site: DemoSite;
	/** Null when the site is to be made. */
	existing: Site | null;
}

/**
 * The refusals, from what is already in the database. This is the guard that
 * keeps seeding off real data. A site that exists under the slug the seed
 * wants must be a demo site, and a demo site that is still there means the
 * seed was not reset. `--force` lets the commands write into a site that is
 * not a demo site, and never lets them take a host name from another site.
 */
export function refusals(
	targets: Target[],
	hostOwners: Map<string, Site | null>,
	withEvents: ReadonlySet<string>,
	force: boolean,
): string[] {
	const reasons: string[] = [];
	for (const { site, existing } of targets) {
		if (existing !== null) {
			if (existing.isDemo) {
				reasons.push(
					`The demo site ${site.slug} is already there. Run the reset first.`,
				);
			} else if (existing.settings.analytics_mode !== "extended") {
				reasons.push(
					"The demo needs Extended mode. It cannot write to a Privacy site, even with --force.",
				);
			} else if (!force) {
				reasons.push(
					withEvents.has(existing.id)
						? `The site ${site.slug} exists, is not a demo site and holds events.`
						: `The slug ${site.slug} belongs to a site that is not a demo site.`,
				);
			}
		}
		for (const hostname of site.hostnames) {
			const owner = hostOwners.get(hostname) ?? null;
			if (owner !== null && owner.id !== existing?.id) {
				reasons.push(
					`The host name ${hostname} belongs to another site. A host name is never taken from a site.`,
				);
			}
		}
	}
	return reasons;
}

function emptyChannels(): Record<Channel, number> {
	return Object.fromEntries(CHANNELS.map((c) => [c, 0])) as Record<
		Channel,
		number
	>;
}

export async function seedDemo(options: SeedOptions): Promise<SeedSummary> {
	const dataset = {
		seed: options.seed,
		endDate: options.endDate,
		scale: options.scale,
	};
	const planned = planSites(dataset);

	// Look first, write later. Every refusal comes before the first write.
	const targets: Target[] = [];
	const hostOwners = new Map<string, Site | null>();
	for (const site of planned) {
		targets.push({ site, existing: await options.sites.findBySlug(site.slug) });
		for (const hostname of site.hostnames) {
			hostOwners.set(hostname, await options.sites.findByHostname(hostname));
		}
	}
	const existingIds = targets.flatMap((t) =>
		t.existing ? [t.existing.id] : [],
	);
	const withEvents = new Set(await options.store.sitesWithEvents(existingIds));
	const reasons = refusals(targets, hostOwners, withEvents, options.force);
	if (reasons.length > 0) throw new SeedRefusedError(reasons);

	// A partition for every month the window touches, with the function a
	// later job will use to add months ahead. It can refuse, and nothing is
	// made then.
	const partitionsMade = await options.store.ensurePartitions(
		windowStart(options.endDate),
		options.endDate,
	);

	const summary: SeedSummary = {
		sites: planned.length,
		emptySites: planned.filter((s) => s.kind === "empty").length,
		silentSites: planned.filter((s) => s.kind === "silent").length,
		writtenIntoExisting: 0,
		events: 0,
		sessions: 0,
		revenueEvents: 0,
		revenueStates: Object.fromEntries(
			ATTRIBUTION_STATES.map((state) => [state, 0]),
		) as Record<AttributionState, number>,
		links: 0,
		sharedVisitors: 0,
		byChannel: emptyChannels(),
		partitionsMade,
	};

	for (const { site, existing } of targets) {
		// Add three non-person rows to a demo with server actors. Preserve
		// every default report and never change an existing site's settings.
		const rules =
			existing === null && site.actors.length
				? ACTOR_KINDS.map((action) => ({
						name: `demo-${action}`,
						server_marker: `demo-${action}`,
						action,
					}))
				: undefined;
		let planted = false;
		let siteId: string;
		if (existing === null) {
			siteId = (
				await options.sites.createDemo({
					...(rules ? { trafficRules: rules } : {}),
					id: site.id,
					slug: site.slug,
					name: site.name,
					siteKey: site.siteKey,
					hostnames: site.hostnames,
					timeZone: site.timeZone,
					baseCurrency: site.baseCurrency,
					createdAt: site.createdAt,
				})
			).id;
		} else {
			siteId = existing.id;
			summary.writtenIntoExisting++;
		}
		// One batch at a time. A batch holds whole sessions, so each session is
		// counted in the batch that writes it. Server events go through the
		// store's server path (#73), each with a key of its own, numbered in the
		// order the generator makes them, so one seed gives the same keys.
		let serverKey = 0;
		// Identified users (#78), linked through the store function an
		// identify takes (#79), once the batch that holds their sessions is
		// written. Never in a site that is not a demo site, even with --force,
		// for the same reason as the money below.
		const picker = existing === null ? new LinkPicker(site, dataset) : null;
		// The money (#14, #227) names users the seed linked and sessions no
		// one signed in to, so it is chosen while the batches are written and
		// written after the last. Never into a site that is not a
		// demo site, even with --force, because a reset would leave the made-up
		// money in it.
		const money =
			options.revenue !== undefined && existing === null
				? new MoneyPicker(site, dataset, siteId)
				: null;
		for (const batch of siteBatches(
			site,
			dataset,
			siteId,
			options.batchSize ?? DEFAULT_BATCH_SIZE,
		)) {
			const browser = batch.filter((event) => event.origin !== "server");
			const server: NewServerEvent[] = batch
				.filter((event) => event.origin === "server")
				.map(
					({
						origin: _origin,
						visitorId: _visitor,
						sessionId: _session,
						session: _row,
						userId,
						...rest
					}) => ({
						...rest,
						userId: userId ?? "",
						idempotencyKey: `demo:${++serverKey}`,
					}),
				);
			if (browser.length > 0) await options.store.insertBatch(browser);
			// The end of the window stands for the clock, which is never read
			// here. It is when the keys count as stored, and every event is
			// before it, in a month whose partition was made above.
			if (!planted && rules && server[0]) {
				const sample = server[0];
				for (const kind of ACTOR_KINDS) {
					const action = serverRule(rules, `demo-${kind}`)?.action;
					if (action !== kind) throw new Error("Missing demo server rule");
					if (kind === "person") sample.kind = action;
					else {
						server.push({
							...sample,
							kind: action,
							userId: `demo-${kind}`,
							idempotencyKey: `demo:${kind}`,
						});
						summary.events++;
					}
				}
				planted = true;
			}
			if (server.length > 0) {
				await options.store.insertServerEvents(server, options.endDate);
			}
			const links = picker?.takeBatch(batch) ?? [];
			for (const link of links) {
				const done = await options.store.linkSession({
					siteId,
					sessionId: link.sessionId,
					visitorId: link.visitorId,
					userId: link.userId,
					proof: "backend",
					at: link.at,
				});
				if (done.outcome === "linked") summary.links++;
				else if (done.outcome === "shared") {
					// The planted second user, on a session that keeps its link.
					if (done.linked) summary.links++;
					summary.sharedVisitors++;
				} else {
					// The plan never asks for anything else, so this is a broken plan.
					throw new Error(
						`A demo link was not made (${done.outcome}). The seed stopped there.`,
					);
				}
			}
			money?.takeBatch(batch, links);
			summary.events += batch.length;
			const seen = new Set<string>();
			for (const event of batch) {
				if (event.session && !seen.has(event.session.id)) {
					seen.add(event.session.id);
					const channel = event.session.source?.channel;
					if (channel !== undefined) summary.byChannel[channel]++;
				}
			}
			summary.sessions += seen.size;
		}
		// Purchases, renewals, a refund and a dispute (#14, #227), through the
		// store the route writes with, which resolves each row by its own
		// rules. A row names a user or a checkout session only, so no route
		// would link anything on the way, and none is linked here.
		if (options.revenue !== undefined && money !== null) {
			for (const row of money.rows()) {
				const written: RevenueWrite = await options.revenue.record(row);
				if (written.outcome !== "stored") continue;
				summary.revenueEvents++;
				const state = written.attribution?.state;
				if (state !== undefined) summary.revenueStates[state]++;
			}
		}
	}
	return summary;
}

/** Deletes every demo site and every row that belongs to one, in one transaction. */
export async function resetDemo(store: SeedStore): Promise<DemoDeletion> {
	return await store.deleteDemoSites();
}
