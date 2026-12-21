import { createHash } from "node:crypto";
import { emailSettingsSchema, type SilenceStatus } from "@folkstats/core";
import type pg from "pg";
import { PgEventStore } from "../store/pg-event-store.js";
import {
	clearEpisode,
	openEpisode,
	readEpisode,
	readSilenceSite,
	type SilenceSite,
	visitSilenceSites,
} from "../store/pg-silence.js";
import type { PgEmailSetup } from "./setup.js";
import { currentSilence, silenceDecision } from "./silence-state.js";

type Reader = pg.Pool | pg.PoolClient;
const defaults = emailSettingsSchema.parse({ recipients: [] });
const member = (site: string, id: string) =>
	createHash("sha256").update(`${site}|${id}`).digest("hex");

async function observe(
	db: Reader,
	id: string,
	site: SilenceSite,
	now: Date,
	window?: number,
) {
	const settings = emailSettingsSchema.safeParse(site.email).data ?? defaults;
	const minutes = window ?? settings.silence_window_minutes;
	const threshold = settings.silence_threshold;
	const facts: SilenceStatus = {
		as_of: now.toISOString(),
		state: "disabled",
		last_event_at: null,
		window_minutes: minutes,
		threshold,
	};
	if (site.archived_at || !settings.silence || !settings.recipients.length)
		return { facts, decision: "disabled" as const };
	const prior = await readEpisode(db, id);
	const episode =
		prior &&
		prior.time_zone === site.time_zone &&
		prior.window_minutes === minutes &&
		prior.threshold === threshold
			? prior
			: undefined;
	const {
		lastEventAt: last,
		history,
		expected,
	} = await PgEventStore.silenceEvidence(db, {
		siteId: id,
		zone: site.time_zone,
		now,
		minutes,
		threshold,
	});
	facts.last_event_at = last?.toISOString() ?? null;
	const observation = {
		expected,
		history: history && last !== null && last <= now,
		open: !!episode,
		returned: !!episode && !!last && last > episode.opened_at && last <= now,
		active: !!last && +now - +last < minutes * 60000,
	};
	facts.state = currentSilence(observation);
	return { facts, decision: silenceDecision(observation), episode };
}

export async function inspectSilence(
	pool: pg.Pool,
	id: string,
	now: Date,
	window?: number,
): Promise<SilenceStatus | null> {
	const site = await readSilenceSite(pool, id);
	if (!site || site.archived_at) return null;
	return (await observe(pool, id, site, now, window)).facts;
}

async function update(
	db: pg.PoolClient,
	email: PgEmailSetup,
	site: SilenceSite,
	id: string,
	now: Date,
) {
	const { decision, facts, episode } = await observe(db, id, site, now);
	if (!episode || decision === "recover") await clearEpisode(db, id);
	if (decision !== "open" && decision !== "recover") return;
	const recipients = await email.recipients(id, "silence", db);
	if (!recipients.length) return;
	if (decision === "open") {
		await openEpisode(db, id, {
			opened_at: now,
			time_zone: site.time_zone,
			window_minutes: facts.window_minutes,
			threshold: facts.threshold,
			recipient_hashes: recipients.map((r) => member(id, r.id)),
		});
	}
	const opened = episode?.opened_at ?? now;
	const recovery = decision === "recover";
	for (const r of recipients) {
		if (recovery && !episode?.recipient_hashes.includes(member(id, r.id)))
			continue;
		await email.outbox.enqueue(
			{
				siteId: id,
				to: r.to,
				kind: "silence",
				logicalKey: `silence:${opened.toISOString()}:${decision}`,
				subject: recovery
					? `Events resumed for ${site.slug}`
					: `No events for ${site.slug}`,
				text: recovery
					? `An event for ${site.slug} was recorded at ${facts.last_event_at}. The silence alert started at ${opened.toISOString()}.`
					: `At ${facts.as_of}, ${site.slug} had no events for at least ${facts.window_minutes} minutes. Both previous weeks had at least ${facts.threshold} events during these hours. Check the tracker and run doctor.`,
			},
			db,
		);
	}
}

export function checkSilence(pool: pg.Pool, email: PgEmailSetup, now: Date) {
	return visitSilenceSites(pool, (db, site, id) =>
		update(db, email, site, id, now),
	);
}
