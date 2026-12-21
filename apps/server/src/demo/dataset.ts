import type { NewEvent } from "../store/event-store.js";
import {
	DAY_MS,
	type DatasetOptions,
	type DemoSite,
	planSites,
	SILENT_DAYS,
	seedRng,
	WINDOW_DAYS,
	windowStart,
} from "./plan.js";
import type { Rng } from "./random.js";
import { buildSession } from "./session.js";

/**
 * The events of a demo dataset (#19), made one batch at a time. A batch never
 * splits a session, so a session and its events are always written together.
 * Nothing is kept between batches, so the memory a run needs does not grow
 * with its size.
 */

/** About this many events in a batch. A batch ends at the end of a session, so it can be a little more. */
export const DEFAULT_BATCH_SIZE = 2000;

/** How busy each day of the week is, Sunday first. */
const WEEKDAY = [0.55, 1.05, 1.15, 1.15, 1.1, 0.95, 0.6];

/** How busy each local hour is. */
const HOURS = [
	1, 1, 1, 1, 1, 2, 4, 8, 12, 15, 16, 16, 14, 15, 16, 15, 13, 10, 8, 7, 6, 5, 3,
	2,
];
const HOUR_CHOICES = HOURS.map((weight, hour) => [hour, weight] as const);

/** The chance that a visitor comes back later the same day for a second session. */
const SECOND_SESSION = 0.12;

const SERVER_EVENTS: [string, number][] = [
	["invoice_paid", 4],
	["subscription_renewed", 3],
	["export_completed", 2],
	["webhook_delivered", 2],
	["job_finished", 1],
];

/** The milliseconds after the start of a UTC day at which a session in this site's local time starts. */
function timeOfDay(rng: Rng, site: DemoSite): number {
	const localMinutes = rng.weighted(HOUR_CHOICES) * 60 + rng.int(0, 59);
	const utcMinutes =
		(((localMinutes - site.utcOffsetHours * 60) % 1440) + 1440) % 1440;
	return Math.floor(utcMinutes) * 60_000 + rng.int(0, 59_999);
}

/**
 * The events of one site, in batches. `siteId` is the site the rows are
 * written for, which is the site's own id unless seeding writes into an
 * existing site.
 */
export function* siteBatches(
	site: DemoSite,
	options: DatasetOptions,
	siteId: string = site.id,
	batchSize: number = DEFAULT_BATCH_SIZE,
): Generator<NewEvent[]> {
	if (site.kind === "empty") return;
	const rng = seedRng(options.seed).fork(`traffic:${site.index}`);
	const start = windowStart(options.endDate).getTime();
	// A site that went silent stops before the last two weeks.
	const days = site.kind === "silent" ? WINDOW_DAYS - SILENT_DAYS : WINDOW_DAYS;
	let batch: NewEvent[] = [];

	for (let day = 0; day < days; day++) {
		const dayStart = start + day * DAY_MS;
		const dayEndMs = dayStart + DAY_MS;
		const dayRng = rng.fork(`day:${day}`);
		const weekday = new Date(dayStart).getUTCDay();
		const growth = 1 + (site.trend - 1) * (day / (WINDOW_DAYS - 1));
		const sessions = dayRng.poisson(
			site.sessionsPerDay *
				(WEEKDAY[weekday] as number) *
				growth *
				options.scale,
		);

		for (let i = 0; i < sessions; i++) {
			const visitorId = dayRng.bytes(16);
			const first = buildSession(
				site,
				siteId,
				dayRng,
				dayStart + timeOfDay(dayRng, site),
				visitorId,
				{ dayEndMs },
			);
			batch.push(...first);
			if (dayRng.chance(SECOND_SESSION)) {
				// The same visitor, later the same day, after a gap longer than a session's.
				const last = (first[first.length - 1] as NewEvent).receivedAt.getTime();
				const again = last + dayRng.int(35, 300) * 60_000;
				if (again < dayEndMs - 30 * 60_000) {
					batch.push(
						...buildSession(site, siteId, dayRng, again, visitorId, {
							dayEndMs,
							channel: dayRng.chance(0.6) ? "direct" : undefined,
						}),
					);
				}
			}
			if (batch.length >= batchSize) {
				yield batch;
				batch = [];
			}
		}

		for (const [index, plant] of site.plants.entries()) {
			if (plant.day !== day) continue;
			const plantRng = rng.fork(`plant:${index}`);
			const startMs = dayStart + timeOfDay(plantRng, site);
			batch.push(
				...buildSession(site, siteId, plantRng, startMs, plantRng.bytes(16), {
					dayEndMs,
					...(plant.kind === "alive" ? {} : { special: plant }),
				}),
			);
		}

		// Server events (#73). They carry no address, no visitor and no
		// session, and name their actor in the user id. The seed writes them
		// through `insertServerEvents`, as `POST /v1/events` does.
		for (const actor of site.actors) {
			if (!dayRng.chance(0.28)) continue;
			batch.push({
				siteId,
				origin: "server",
				userId: actor,
				type: "event",
				name: dayRng.weighted(SERVER_EVENTS),
				receivedAt: new Date(dayStart + dayRng.int(0, DAY_MS - 1)),
				properties: {
					amount_units: dayRng.int(1, 9),
				},
				hostname: null,
				path: null,
				params: {},
				hasClickId: false,
				visitorId: null,
				sessionId: null,
				session: null,
			});
		}
		if (batch.length >= batchSize) {
			yield batch;
			batch = [];
		}
	}
	// #116. Separate deterministic streams keep the other visits and
	// links stable. These examples have no bearing on the human bench.
	if (site.actors.length) {
		const extra = rng.fork("traffic-kinds");
		for (const kind of ["agent", "bot", "crawler"] as const) {
			const dayEndMs = start + days * DAY_MS;
			const rows = buildSession(
				site,
				siteId,
				extra,
				dayEndMs - 12 * 3600000,
				extra.bytes(16),
				{ dayEndMs },
			);
			for (const row of rows)
				if (row.session) {
					row.session.kind = kind;
					if (kind === "bot") row.session.demoAutomation = true;
				}
			batch.push(...rows);
		}
	}
	if (batch.length > 0) yield batch;
}

/** Every site and all its events, for tests and small runs. It keeps everything in memory. */
export function* generateDataset(
	options: DatasetOptions,
): Generator<{ site: DemoSite; events: NewEvent[] }> {
	for (const site of planSites(options)) {
		const events: NewEvent[] = [];
		for (const batch of siteBatches(site, options)) events.push(...batch);
		yield { site, events };
	}
}

/** How many events a dataset has, without keeping any. */
export function countEvents(options: DatasetOptions): number {
	let count = 0;
	for (const site of planSites(options)) {
		for (const batch of siteBatches(site, options)) count += batch.length;
	}
	return count;
}
