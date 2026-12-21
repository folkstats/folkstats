import {
	emailStatusSchema,
	mailHealthSchema,
	NOTICE_TOPICS,
	overlapsSharedRange,
	silenceStatusSchema,
} from "@folkstats/core";
import { ApiError, answer } from "../client.js";
import { runnerProblem } from "../commands/jobs.js";
import { withVerification } from "./consent-verification.js";
import {
	ageText,
	blind,
	blindFrom,
	type CheckSpec,
	type DoctorContext,
	eachSite,
	fail,
	inBatches,
	type Outcome,
	pass,
	type Site,
	skip,
	warn,
} from "./framework.js";
import { polarCheck } from "./polar.js";
import { reconcileCheck } from "./reconcile.js";
import { searchCheck } from "./search-check.js";
import { stripeCheck } from "./stripe-check.js";
import { stripeSharedCheck } from "./stripe-shared.js";
import { syncCheck } from "./sync-check.js";

/**
 * The checks of `doctor` (#97), one table. A later issue adds its own check by
 * adding an entry here, and a test holds the ids to this list.
 *
 * Every check states four things before it is trusted (CLAUDE.md), and the
 * pull request of #97 and `docs/doctor.md` give them for each. In short, each
 * has a test that drives it to `fail` and one that drives it to `blind`, and
 * each says in its result what it did not look at.
 */

const list = (numbers: readonly number[]): string => {
	const shown = numbers.slice(0, 20).join(", ");
	return numbers.length > 20
		? `${shown} and ${numbers.length - 20} more`
		: shown;
};

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** 1. The server answers and its version is the CLI's. */
const serverCheck: CheckSpec = {
	id: "server",
	summary: "The server answers and its version matches the CLI's.",
	needs: [],
	run: async (context) => {
		const { data, error, response } = await context.publicApi.GET("/health");
		// A server that answers 503 is up but degraded, and still names its version.
		const body = response.status === 503 ? error : data;
		if (
			(response.status !== 200 && response.status !== 503) ||
			typeof body !== "object" ||
			body === null ||
			typeof (body as { version?: unknown }).version !== "string"
		) {
			throw new ApiError(response.status, null);
		}
		const health = body as {
			status: string;
			version: string;
			database: boolean;
			dashboard: boolean;
		};
		context.serverVersion = health.version;
		const problems: string[] = [];
		let fix = "";
		if (health.version !== context.cliVersion) {
			problems.push(
				`The server runs version ${health.version} and this CLI is version ${context.cliVersion}.`,
			);
			fix =
				"Install the CLI at the same version as the server, or update the server to this version.";
		}
		if (health.status !== "ok") {
			const down = [
				...(health.database ? [] : ["the database"]),
				...(health.dashboard ? [] : ["the dashboard"]),
			];
			problems.push(
				`The server answers but reports itself degraded, and ${down.join(" and ")} did not answer it.`,
			);
			fix = `${fix} Check that ${down.join(" and ")} is running.`.trim();
		}
		if (problems.length > 0) {
			return [fail(problems.join(" "), fix)];
		}
		return [
			pass(
				`The server answers and runs version ${health.version}, the same as this CLI.`,
			),
		];
	},
};

// Compare only stable major.minor.patch releases. No provider request or
// network discovery. The operator supplies a fresh, trusted reference.
function versionParts(value: string | undefined) {
	if (
		!value ||
		value.length > 50 ||
		!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value)
	)
		return null;
	const parts = value.split(".").map(Number);
	return parts.every(Number.isSafeInteger) ? parts : null;
}

const releaseCheck: CheckSpec = {
	id: "release",
	summary:
		"The running server matches the latest release supplied by the operator.",
	needs: ["server"],
	run: async ({ serverVersion, env }) => {
		const reference = env.METRICS_LATEST_RELEASE;
		const latest = versionParts(reference);
		const running = versionParts(serverVersion);
		if (!latest || !running)
			return [
				blind(
					"The release comparison needs two stable version numbers.",
					"Check the server version and set METRICS_LATEST_RELEASE to the latest verified release in major.minor.patch format. See docs/operations.md.",
				),
			];
		const difference =
			running.map((part, i) => part - (latest[i] ?? 0)).find((n) => n !== 0) ??
			0;
		const versions = `The server runs ${serverVersion}. The supplied release is ${reference}.`;
		if (difference < 0)
			return [
				fail(
					versions,
					"Review the release notes, back up and test the upgrade. See docs/operations.md.",
				),
			];
		if (difference > 0)
			return [
				warn(
					versions,
					"Check the release reference and whether this server runs a newer build.",
				),
			];
		return [pass(`The server matches the supplied release ${reference}.`)];
	},
};

/** 2. The database and its migrations are current. */
const migrationsCheck: CheckSpec = {
	id: "migrations",
	summary: "The database has applied the migrations the server carries.",
	needs: ["server"],
	run: async (context) => {
		let m: Awaited<ReturnType<typeof read>>;
		try {
			m = await read(context);
		} catch (error) {
			return [
				blindFrom(error, null, {
					forbidden:
						"Use a key with the read scope that reaches every site, because the migrations belong to the install.",
				}),
			];
		}
		if (m.missing.length === 0 && m.unknown.length === 0) {
			return [
				pass(
					`The database is at migration ${m.database_latest}, the same as the server.`,
					null,
					m,
				),
			];
		}
		const parts: string[] = [];
		const fixes: string[] = [];
		if (m.database_latest === null) {
			parts.push(
				"The database has applied none of the migrations the server carries.",
			);
		}
		if (m.missing.length > 0) {
			if (m.database_latest !== null) {
				parts.push(
					`The server carries ${plural(m.missing.length, "migration", "migrations")} ${list(m.missing)} that the database has not applied, and the database is at migration ${m.database_latest}.`,
				);
			}
			fixes.push(
				"Check the database and back it up. Stop all servers before upgrading. Let the Compose migrate service or node dist/migrate.js finish before starting the server.",
			);
		}
		if (m.unknown.length > 0) {
			parts.push(
				`The database holds ${plural(m.unknown.length, "migration", "migrations")} ${list(m.unknown)} that this server does not carry, so it was probably migrated by a newer version.`,
			);
			fixes.push(
				"Update Folkstats to the version that carries them, or restore a database from before they were applied.",
			);
		}
		return [fail(parts.join(" "), fixes.join(" "), null, m)];
	},
};

async function read(context: DoctorContext) {
	return await answer(context.api.GET("/v1/migrations"));
}

/** What a hostname row is called in a message. The name is the site's own. */
function hostText(row: {
	hostname: string;
	state: "fresh" | "stale" | "never";
	age_seconds: number | null;
}): string {
	if (row.state === "never" || row.age_seconds === null) {
		return `${row.hostname} has had no browser event, so its age is unknown`;
	}
	return `${row.hostname} had its last browser event ${ageText(row.age_seconds)} ago`;
}

/** 3. The last real browser event of each host name, and its age. */
async function hostnamesOf(
	context: DoctorContext,
	site: Site,
): Promise<Outcome> {
	try {
		const found = await answer(
			context.api.GET("/v1/sites/{id}/hostnames", {
				params: { path: { id: site.id } },
			}),
		);
		const rows = found.hostnames;
		const bad = rows.filter((row) => row.state !== "fresh");
		const data = {
			as_of: found.as_of,
			stale_after_minutes: found.stale_after_minutes,
			hostnames: rows,
		};
		if (rows.length === 0) {
			return skip("The site has no host name to look at.", site.slug);
		}
		if (bad.length === 0) {
			return pass(
				`Every host name has had a browser event within ${found.stale_after_minutes} minutes. ${rows.map(hostText).join("; ")}.`,
				site.slug,
				data,
			);
		}
		return fail(
			`${bad.length} of ${rows.length} host names have no recent browser event, and a host name counts as quiet after ${found.stale_after_minutes} minutes. ${rows.map(hostText).join("; ")}.`,
			"Check that the tracker script is on the pages of that host name, load one of them in a browser, and run doctor again. If the site is simply quiet, raise its stale_after_minutes setting.",
			site.slug,
			data,
		);
	} catch (error) {
		return blindFrom(error, site.slug);
	}
}

const hostnamesCheck: CheckSpec = {
	id: "hostnames",
	summary: "Each host name of each site has had a recent browser event.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		return await inBatches(sites, 4, (site) => hostnamesOf(context, site));
	},
};

/** The time of a site's latest test event, as the server says it. */
async function lastTestEventAt(
	context: DoctorContext,
	site: Site,
): Promise<string | null> {
	const live = await answer(
		context.api.GET("/v1/sites/{id}/query/live", {
			params: { path: { id: site.id } },
		}),
	);
	return live.freshness.last_test_event_at;
}

const later = (seen: string | null, before: string | null): boolean =>
	seen !== null && (before === null || Date.parse(seen) > Date.parse(before));

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** 4. A test event travels from ingest to a read. */
async function roundTripOf(
	context: DoctorContext,
	site: Site,
): Promise<Outcome> {
	if (site.archived_at !== null) {
		return skip("The site is archived and accepts no events.", site.slug);
	}
	try {
		// The time the server last noted a test event, before this one. Both
		// times are the server's, so a clock that differs here changes nothing.
		const before = await lastTestEventAt(context, site);
		const sent = await context.publicApi.POST("/api/event", {
			body: { site: site.site_key, type: "event", name: "doctor", test: true },
		});
		// The endpoint answers 202 whatever it did. Any other answer is not the
		// endpoint, and says nothing about ingest.
		if (sent.response.status !== 202) {
			throw new ApiError(sent.response.status, null);
		}
		const { waitMs, pollMs } = context.roundTrip;
		const deadline = Date.now() + waitMs;
		let seen: string | null = before;
		while (Date.now() < deadline) {
			await sleep(pollMs);
			seen = await lastTestEventAt(context, site);
			if (later(seen, before)) {
				return pass(
					"A test event was sent and the server noted it, so it carried it from ingest to a read. This proves ingest works. It does not prove the script is installed on the site, which the hostnames check shows.",
					site.slug,
					{ before, seen },
				);
			}
		}
		return fail(
			`The test event did not arrive within ${waitMs / 1000} seconds, so the server did not note it.`,
			"Check that the server's event endpoint answers at the address the script uses, that the site is not archived, and that the server's log shows no write error. A test event from someone else in the same moment would look the same as this one.",
			site.slug,
			{ before, seen },
		);
	} catch (error) {
		return blindFrom(error, site.slug);
	}
}

const testEventCheck: CheckSpec = {
	id: "test_event",
	summary: "A test event travels from ingest to a read and is noted.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to send to.")];
		return await Promise.all(sites.map((site) => roundTripOf(context, site)));
	},
};

/** What `doctor` cannot see, said in every pass of the consent check. */
const SNIPPET_UNSEEN =
	"This check cannot see the snippet on the site's pages, so it cannot tell whether the script tag carries data-require-consent or whether the site calls consent on every page load.";

/** The UTC day of a time, as `YYYY-MM-DD`. */
const utcDay = (time: number): string =>
	new Date(time).toISOString().slice(0, 10);

interface DayCount {
	day: string;
	reason: string;
	count: number;
}

interface DropRows {
	rows: DayCount[];
	/** Whether the server's drop counter is there and says its counts are complete. */
	counted: boolean;
}

/** The day rows and the counter of a drops answer, or null when it does not have the shape. */
function dayRowsOf(value: unknown): DropRows | null {
	if (typeof value !== "object" || value === null) return null;
	const { days, counter } = value as { days?: unknown; counter?: unknown };
	if (!Array.isArray(days)) return null;
	if (counter === undefined) return null;
	if (counter !== null) {
		if (typeof counter !== "object") return null;
		if (typeof (counter as { complete?: unknown }).complete !== "boolean") {
			return null;
		}
	}
	const rows: DayCount[] = [];
	for (const row of days) {
		if (typeof row !== "object" || row === null) return null;
		const { day, reason, count } = row as Record<string, unknown>;
		if (
			typeof day !== "string" ||
			typeof reason !== "string" ||
			typeof count !== "number" ||
			!Number.isFinite(count)
		) {
			return null;
		}
		rows.push({ day, reason, count });
	}
	return {
		rows,
		counted: counter !== null && (counter as { complete: boolean }).complete,
	};
}

/**
 * What the check sees of a site's own traffic (#114, review). An event or an
 * identify that a traffic rule marks internal, without the mark of consent,
 * is counted as consent_missing too, so the operator's own checks show here.
 */
const RULES_SEEN =
	"The site has traffic rules. A browser event or identify that a rule marks internal and that lacks the mark of consent is counted as consent_missing too, and is never stored, so the site's own checks from an office address, a marked page or a monitor show here as well.";

const CONSENT_FIX =
	"The likely cause is a script tag without data-require-consent, or a page that does not call the consent tool before the script sends. A page that still serves an older script, or a sender that posts to the event endpoint directly without the mark of consent, causes the same drop. Check the tag and the consent tool on the site's pages.";

/**
 * A site that requires consent (#200). Its drops of the current UTC day and the
 * one before are read, and `consent_missing` among them fails the check. A read
 * that gives no usable answer is blind, never a pass.
 */
async function consentDropsOf(
	context: DoctorContext,
	site: Site,
	data: Record<string, unknown>,
): Promise<Outcome> {
	const now = Date.now();
	const from = utcDay(now - 86_400_000);
	const to = utcDay(now);
	try {
		const found = await answer(
			context.api.GET("/v1/sites/{id}/drops", {
				params: { path: { id: site.id }, query: { from, to } },
			}),
		);
		const read = dayRowsOf(found);
		if (read === null) {
			throw new TypeError("shape");
		}
		const { rows, counted } = read;
		const missing = rows.filter(
			(row) => row.reason === "consent_missing" && row.count > 0,
		);
		const total = missing.reduce((n, row) => n + row.count, 0);
		const seen = { ...data, from, to, consent_missing: total };
		const ruled =
			(site.settings.traffic_rules?.length ?? 0) > 0 ? ` ${RULES_SEEN}` : "";
		if (total > 0) {
			const days = [...new Set(missing.map((row) => row.day))].sort();
			return fail(
				`The site requires consent, and the server dropped ${total} ${plural(total, "event", "events")} as consent_missing on ${days.join(" and ")}, from the tracker script and from page requests reported by the site's server. An event without the mark of consent is dropped, so these visitors were not counted.${counted ? "" : " The server's drop counter is missing or short, so there were more drops than this."}${ruled}`,
				CONSENT_FIX,
				site.slug,
				seen,
			);
		}
		if (!counted) {
			return blind(
				`The server counted no consent_missing drop from ${from} to ${to}, but its drop counter is missing or short, so the counts cannot be trusted and a drop may have gone uncounted.`,
				"Run folkstats sites drops for the site and read what the counter says, and look at the server's log for a failed write. Then run doctor again.",
				site.slug,
			);
		}
		return pass(
			`The site requires consent, so the server drops a browser event that does not carry the mark of consent. The server counted no consent_missing drop from ${from} to ${to} (UTC days). ${SNIPPET_UNSEEN} A page whose tag lacks data-require-consent and that sends nothing at all leaves no drop, so this check cannot see it either.${ruled}`,
			site.slug,
			seen,
		);
	} catch (error) {
		return blindFrom(error, site.slug);
	}
}

/** 5. A person decided whether the site requires consent (#93). */
async function consentOf(context: DoctorContext, site: Site): Promise<Outcome> {
	const data = {
		require_consent: site.settings.require_consent,
		respect_gpc: site.settings.respect_gpc,
	};
	if (site.settings.require_consent === null) {
		return fail(
			"Nobody has decided whether the site requires consent, so its require_consent setting is not set and the server takes events as it does when the setting is false.",
			`A person decides it. Then set privacy.require_consent in metrics.config.json and run folkstats apply, or run folkstats sites update ${site.slug} --require-consent true or false. With true, the script tag needs data-require-consent and the site's consent tool must call consent on every page load.`,
			site.slug,
			data,
		);
	}
	if (site.settings.require_consent) {
		return await consentDropsOf(context, site, data);
	}
	return pass(
		`A person decided that the site does not require consent. ${SNIPPET_UNSEEN}`,
		site.slug,
		data,
	);
}

const consentCheck: CheckSpec = {
	id: "consent",
	summary: "Each site has a consent choice that a person made.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		return await eachSite(sites, 4, async (site) =>
			withVerification(
				site,
				await consentOf(context, site),
				context.consentProbe,
			),
		);
	},
};

/** The four counts of the invariants route (#185), by their field names. */
const INVARIANTS = [
	"event_visitor_mismatch",
	"event_outside_session",
	"event_without_session",
	"session_without_events",
] as const;

type InvariantCounts = Record<(typeof INVARIANTS)[number] | "sessions", number>;

/** What each broken invariant is called in a message, with its count. */
const INVARIANT_WORDS: Record<
	(typeof INVARIANTS)[number],
	(n: number) => string
> = {
	event_visitor_mismatch: (n) =>
		`${n} ${plural(n, "event carries a visitor id other than its session's", "events carry a visitor id other than their session's")} (event_visitor_mismatch).`,
	event_outside_session: (n) =>
		`${n} ${plural(n, "event lies outside the time of its session", "events lie outside the time of their session")}, before its start or after its last activity (event_outside_session).`,
	event_without_session: (n) =>
		`${n} ${plural(n, "event names", "events name")} a session that the site has no row for (event_without_session).`,
	session_without_events: (n) =>
		`${n} ${plural(n, "session has", "sessions have")} no event (session_without_events).`,
};

const REPAIR =
	"The repair statement at the end of db/migrations/0011_report_indexes.sql widens each session row to the time of its events. It mends events outside their session and nothing else, and it reads every event of the install, so run it when the server is quiet.";

const LOOK_AT_ROWS =
	"No statement mends the other three, because the rows cannot say which side is wrong. Look at the rows, and at any restore, import or change by hand. Until they are mended, a report of visitors by a session dimension can answer differently than the same report counted over the events.";

/** The counts of an invariants answer, or null when it does not have the shape. */
function invariantCountsOf(value: unknown): InvariantCounts | null {
	if (typeof value !== "object" || value === null) return null;
	const out: Partial<InvariantCounts> = {};
	for (const field of ["sessions", ...INVARIANTS] as const) {
		const n = (value as Record<string, unknown>)[field];
		if (typeof n !== "number" || !Number.isInteger(n) || n < 0) return null;
		out[field] = n;
	}
	return out as InvariantCounts;
}

/**
 * 6. The rows of one site hold the four session invariants (#185). The
 * reports that count visitors from session rows are the same answer as the
 * events only while they hold. A site with no session has nothing to see and
 * is skipped, never passed. A read that gives no usable answer is blind.
 */
async function invariantsOf(
	context: DoctorContext,
	site: Site,
): Promise<Outcome> {
	try {
		const found = await answer(
			context.api.GET("/v1/sites/{id}/invariants", {
				params: { path: { id: site.id } },
			}),
		);
		const counts = invariantCountsOf(found);
		if (counts === null) {
			throw new TypeError("shape");
		}
		const data = { as_of: found.as_of, ...counts };
		const broken = INVARIANTS.filter((field) => counts[field] > 0);
		if (broken.length > 0) {
			const fixes = [
				REPAIR,
				...(broken.some((field) => field !== "event_outside_session")
					? [LOOK_AT_ROWS]
					: []),
			];
			return fail(
				`Read ${counts.sessions} ${plural(counts.sessions, "session", "sessions")} of the site and the events that name a session. ${broken.map((field) => INVARIANT_WORDS[field](counts[field])).join(" ")}`,
				fixes.join(" "),
				site.slug,
				data,
			);
		}
		if (counts.sessions === 0) {
			return skip(
				"The site has no session rows, so there is nothing to see. A session is made by a browser event, and server events name none.",
				site.slug,
			);
		}
		return pass(
			`Read ${counts.sessions} ${plural(counts.sessions, "session", "sessions")} of the site and the events that name a session. Every event carries its session's visitor id, lies within its session's time and has its session row, and every session has an event. Events that name no session, such as server events, are not read.`,
			site.slug,
			data,
		);
	} catch (error) {
		return blindFrom(error, site.slug);
	}
}

const invariantsCheck: CheckSpec = {
	id: "invariants",
	summary:
		"The sessions and events of each site hold the four invariants that the counts of visitors by session rows rely on.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		// One site at a time. Each read counts every event of a site that names a
		// session, so it holds one of the few query connections the server has.
		return await inBatches(sites, 1, (site) => invariantsOf(context, site));
	},
};

/** One row of the encryption key route (#186). */
interface SealedSite {
	site_id: string;
	slug: string;
	current_opens: boolean;
	previous_opens: boolean | null;
}

/**
 * The count and the rows of an encryption key answer, or null when it does
 * not have the shape. The count must be the number of values the rows say
 * were tried, so an answer that says less than it read is not trusted.
 */
function keyCheckOf(
	value: unknown,
): { sealed: number; sites: SealedSite[] } | null {
	if (typeof value !== "object" || value === null) return null;
	const { sealed, sites } = value as { sealed?: unknown; sites?: unknown };
	if (typeof sealed !== "number" || !Number.isInteger(sealed) || sealed < 0) {
		return null;
	}
	if (!Array.isArray(sites)) return null;
	const rows: SealedSite[] = [];
	for (const row of sites) {
		if (typeof row !== "object" || row === null) return null;
		const { site_id, slug, current_opens, previous_opens } = row as Record<
			string,
			unknown
		>;
		if (
			typeof site_id !== "string" ||
			typeof slug !== "string" ||
			typeof current_opens !== "boolean" ||
			(previous_opens !== null && typeof previous_opens !== "boolean")
		) {
			return null;
		}
		rows.push({ site_id, slug, current_opens, previous_opens });
	}
	const tried = rows.reduce(
		(n, row) => n + 1 + (row.previous_opens === null ? 0 : 1),
		0,
	);
	if (tried !== sealed) return null;
	return { sealed, sites: rows };
}

/** What a site whose secrets do not all open is called in a message. */
function unopenedText(row: SealedSite): string {
	const which = [
		...(row.current_opens ? [] : ["the current secret"]),
		...(row.previous_opens === false
			? [
					"the previous secret, which checks a proof for 24 hours after a rotation",
				]
			: []),
	];
	return `${row.slug} (${which.join(" and ")})`;
}

const KEY_FIX =
	"Restore the METRICS_ENCRYPTION_KEY these secrets were sealed with and restart the server. Or, if that key is lost, rotate the identify secret of each named site with folkstats sites identify-secret <site> --previous drop --confirm, or POST /v1/sites/{id}/identify-secret?previous=drop, and give the site's backend the new secret, because until then every proof its backend makes fails to check. Drop the previous secret, because a secret that no longer opens checks no proof anyway, and a kept one fails this check for 24 hours.";

/**
 * 7. The key in the environment opens every sealed identify secret (#186).
 * The server tries each one, current and previous, and answers a yes or no
 * for each. An install with no sealed value has nothing to see and is
 * skipped, never passed. A read that gives no usable answer is blind.
 */
const encryptionKeyCheck: CheckSpec = {
	id: "encryption_key",
	summary:
		"The encryption key in the server's environment opens every sealed identify secret.",
	needs: ["server"],
	run: async (context) => {
		let found: { sealed: number; sites: SealedSite[] };
		try {
			const read = keyCheckOf(
				await answer(context.api.GET("/v1/identify-secrets/check")),
			);
			if (read === null) {
				throw new TypeError("shape");
			}
			found = read;
		} catch (error) {
			return [
				blindFrom(error, null, {
					forbidden:
						"Use a key with the manage scope that reaches every site, because the check opens the identify secrets of every site.",
				}),
			];
		}
		const { sealed, sites } = found;
		if (sealed === 0) {
			return [
				skip(
					"No site holds an identify secret, so nothing is sealed and there is nothing to see. The check says nothing about the key until a site has one.",
				),
			];
		}
		const data = { sealed, sites };
		const bad = sites.filter(
			(row) => !row.current_opens || row.previous_opens === false,
		);
		if (bad.length > 0) {
			return [
				fail(
					`The key in METRICS_ENCRYPTION_KEY does not open the identify secret of ${bad.length} ${plural(bad.length, "site", "sites")}, ${bad.map(unopenedText).join(", ")}. They were sealed with another key, so a proof made with them fails to check.`,
					KEY_FIX,
					null,
					data,
				),
			];
		}
		return [
			pass(
				`The key in METRICS_ENCRYPTION_KEY opens ${sealed === 1 ? "the one sealed identify secret" : `all ${sealed} sealed identify secrets`} of ${sites.length} ${plural(sites.length, "site", "sites")}${sites.some((row) => row.previous_opens !== null) ? ", current and previous" : ""}. It cannot see whether a site's backend holds the same secret as the server.`,
				null,
				data,
			),
		];
	},
};

type JobHealth = Awaited<ReturnType<typeof readJobs>>["jobs"][number];

async function fetchJobs(context: DoctorContext) {
	return answer(context.api.GET("/v1/jobs"));
}
// Share the same database observation and any read refusal between both checks.
const snapshots = new WeakMap<DoctorContext, ReturnType<typeof fetchJobs>>();
function readJobs(context: DoctorContext) {
	const found = snapshots.get(context) ?? fetchJobs(context);
	snapshots.set(context, found);
	return found;
}

const silenceCheck: CheckSpec = {
	id: "silence",
	summary: "Compares the site's latest real event with both previous weeks.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (!sites.length) return [skip("There are no sites to check.")];
		return eachSite(sites, 4, async (site) => {
			if (site.archived_at) return skip("The site is archived.", site.slug);
			const data = silenceStatusSchema.safeParse(
				await answer(
					context.api.GET("/v1/sites/{id}/silence", {
						params: { path: { id: site.id } },
					}),
				),
			).data;
			if (!data)
				return blind("Silence evidence is unavailable.", null, site.slug);
			switch (data.state) {
				case "disabled":
					return skip("Silence alerts are off.", site.slug);
				case "not_enough_history":
					return blind(
						"There is not enough history for a reliable comparison.",
						"Check two complete prior weekly intervals and the site time zone.",
						site.slug,
					);
				case "quiet":
					return skip(
						"The prior weeks do not establish regular traffic in this interval.",
						site.slug,
					);
				case "silent":
					return fail(
						`No site activity was observed for at least ${data.window_minutes} minutes during expected traffic.`,
						"Check tracking, consent, the collection endpoint and job health.",
						site.slug,
						data,
					);
				case "active":
					return pass(
						"Site activity was seen. One active source can mask another source stopping.",
						site.slug,
						data,
					);
			}
		});
	},
};
const emailSenderCheck: CheckSpec = {
	id: "email_sender",
	summary: "Checks the installation sender, active mailbox and send budget.",
	needs: ["server"],
	run: async (context) => {
		try {
			const info = emailStatusSchema.safeParse(
				await answer(context.api.GET("/v1/email/status")),
			).data;
			if (!info) return [blind("No sender evidence is available.")];
			if (info.state === "unconfigured")
				return [skip("Email is off. No sender configured.")];
			const status = `Sender ${info.configured ? "configured" : "pending"}. Last accepted attempt ${info.last_send_at ?? "never"}. Last failed attempt ${info.last_failure_at ?? "never"}.`;
			if (info.state === "unavailable")
				return [
					blind(
						`${status} Cannot reach the email provider or verify its answer.`,
						"Retry when the provider is reachable.",
					),
				];
			if (info.state !== "ready")
				return [
					fail(
						`${status} The sender is not ready.`,
						"Check takeover, activation, mailbox access and remaining budget.",
						null,
						info,
					),
				];
			return [pass(`${status} This cannot confirm delivery.`, null, info)];
		} catch {
			return [
				blind(
					"Sender check unavailable.",
					"Check all-site read access and server availability.",
				),
			];
		}
	},
};
const emailOutboxCheck: CheckSpec = {
	id: "email_outbox",
	summary: "Checks outstanding email for holds, retries and uncertain sends.",
	needs: ["server"],
	run: async (context) => {
		let snapshot: Awaited<ReturnType<typeof readJobs>>;
		try {
			snapshot = await readJobs(context);
		} catch (error) {
			return [
				blindFrom(error, null, {
					forbidden: "The jobs route needs read access to every site.",
				}),
			];
		}
		const evidence = mailHealthSchema.safeParse(snapshot.email_outbox).data;
		if (!evidence)
			return [
				blind(
					"The server returned no outbox evidence.",
					"Update the server and check the jobs route.",
				),
			];
		const sites = await context.sites();
		if (!sites.length) return [skip("There are no sites to check.")];
		return sites.map((site) => {
			const rows = evidence.filter((row) => row.site_id === site.id);
			const held = rows.filter(
				(row) => !["pending", "sending"].includes(row.state),
			);
			if (held.length === 0)
				return pass(
					"No held mail was reported. This cannot verify delivery.",
					site.slug,
					rows,
				);
			const detail = held
				.map(
					(row) =>
						`${row.kind} ${row.state} for ${row.count} ${plural(row.count, "message", "messages")}, daily cap ${row.daily_cap ?? "unknown"}`,
				)
				.join(". ");
			return fail(
				`Mail needs attention. ${detail}.`,
				"Review the cap, remaining budget and provider history before attempting another send.",
				site.slug,
				rows,
			);
		});
	},
};

/** What is wrong with one job, in one clause, or null when it is ok. */
function jobProblem(job: JobHealth): string | null {
	if (job.state === "ok") return null;
	if (job.state === "never_ran") return `${job.name} has never run`;
	if (job.state === "failing") {
		const error =
			job.last_error_class === null ? "" : `, with ${job.last_error_class}`;
		return `${job.name} is failing, ${job.attempts} ${plural(job.attempts, "attempt", "attempts")} in a row${error}`;
	}
	return `${job.name} is overdue, its run was due at ${job.next_run_at ?? "an unknown time"} and has not finished`;
}

/** 8. Every background job ran, recently and without failing (#63). */
const jobsCheck: CheckSpec = {
	id: "jobs",
	summary: "Every background job has run, is not failing and is not overdue.",
	needs: ["server"],
	run: async (context) => {
		let found: Awaited<ReturnType<typeof readJobs>>;
		try {
			found = await readJobs(context);
		} catch (error) {
			return [
				blindFrom(error, null, {
					forbidden:
						"Use a key with the read scope that reaches every site, because the jobs belong to the install.",
				}),
			];
		}
		if (found.jobs.length === 0) {
			return [skip("The server declares no background job.")];
		}
		// A server from before the runner's heartbeat does not say whether any
		// runner is alive, and the job rows alone cannot tell.
		const runner = (found as { runner?: (typeof found)["runner"] }).runner;
		if (runner === undefined) {
			return [
				blind(
					"The server does not say whether any server runs the jobs, and the job rows alone can read ok while nothing runs.",
					"Update the server to the version of this CLI.",
				),
			];
		}
		const data = {
			as_of: found.as_of,
			this_server_runs_jobs: found.this_server_runs_jobs,
			runner,
			jobs: found.jobs,
		};
		// What is known about the server that answered, and nothing about any
		// other server but the runner's last tick.
		const here = found.this_server_runs_jobs
			? ""
			: ` The server that answered runs no jobs itself, because its METRICS_JOBS is off. A runner on this database last ticked at ${runner.last_seen_at ?? "no time"}.`;
		const stopped = runnerProblem(runner);
		const problems = [
			...(stopped === null ? [] : [stopped.replace(/\.$/, "")]),
			...found.jobs.flatMap((job) => {
				const problem = jobProblem(job);
				return problem === null ? [] : [problem];
			}),
		];
		if (problems.length === 0) {
			return [
				pass(
					`Every background job ran and is on time, and a runner ticked within ${Math.round(runner.stale_after_seconds / 60)} minutes. ${found.jobs.map((job) => `${job.name} last succeeded at ${job.last_success_at}`).join("; ")}.${here}`,
					null,
					data,
				),
			];
		}
		return [
			fail(
				`The background jobs are not healthy. ${problems.join("; ")}.${here}`,
				"Check that at least one server on this database runs with METRICS_JOBS on and is up, and read its log for job_failed and job_dead lines, which name the job and the class of its error. Run folkstats jobs to see every job.",
				null,
				data,
			),
		];
	},
};

/**
 * The thresholds of the traffic rules check (#273). Each is this project's
 * choice, not a measurement, and `docs/doctor.md` gives the reasons.
 *
 * - A rule, or the rules in force together, warns when its count is more
 *   than half of the events judged. "Most" of a site, and the share at which
 *   `folkstats traffic rules` prints its own warning. Judged on counts,
 *   `count * 2 > judged`, never on a rounded share.
 * - The two UTC days are judged from 50 events, the minimum the one-address
 *   warning of #37 takes, because under it one person trying the install is
 *   all of it.
 * - The current UTC day alone is judged from 20 events. It is there for the
 *   hour after a rule is added, when a rule that takes everything since is
 *   still a small share of two days. A day is shorter, so it needs fewer
 *   events, and 20 is more than one person loading a few pages sends.
 * - A rule on a private range while no proxy is trusted is cleared by its
 *   traffic only with enough events in both windows and the rule under half
 *   of each, `count * 2 < judged`. A rule that holds the address every
 *   request comes from takes all that earlier rules leave, so a rule under
 *   half shows other addresses reaching the site.
 */
export const MIN_JUDGED_TWO_DAYS = 50;
export const MIN_JUDGED_TODAY = 20;

/** One rule as the traffic rules route answers it, its value left out. */
interface RuleCount {
	name: string;
	matches_on: "address" | "user_agent" | "marker" | "unknown";
	count: number;
	/** The address or range, read only to judge it and never printed. */
	address: string | null;
}

interface TrafficRead {
	/** The UTC days the server counted, as it answers them. */
	from: string;
	to: string;
	rules: RuleCount[];
	total: number;
	stored_events: number;
	/** Those of `stored_events` that came from a browser (#273). */
	stored_browser_events: number;
	trusts_proxies: boolean;
	/** Whether the server's traffic counter is there and says its counts are complete. */
	counted: boolean;
}

const isCount = (n: unknown): n is number =>
	typeof n === "number" && Number.isInteger(n) && n >= 0;

/** The parts of a traffic rules answer the check reads, or null when it does not have the shape. */
function trafficOf(value: unknown): TrafficRead | null {
	if (typeof value !== "object" || value === null) return null;
	const {
		from,
		to,
		rules,
		total,
		stored_events,
		stored_browser_events,
		trusts_proxies,
		counter,
	} = value as Record<string, unknown>;
	if (typeof from !== "string" || typeof to !== "string") return null;
	if (!Array.isArray(rules)) return null;
	if (!isCount(total) || !isCount(stored_events)) return null;
	if (!isCount(stored_browser_events)) return null;
	if (typeof trusts_proxies !== "boolean") return null;
	if (counter === undefined) return null;
	if (counter !== null) {
		if (typeof counter !== "object") return null;
		if (typeof (counter as { complete?: unknown }).complete !== "boolean") {
			return null;
		}
	}
	const read: RuleCount[] = [];
	for (const row of rules) {
		if (typeof row !== "object" || row === null) return null;
		const { name, count, address, user_agent, marker, server_marker, action } =
			row as Record<string, unknown>;
		if (typeof name !== "string" || !isCount(count)) return null;
		if (
			typeof server_marker === "string" ||
			(action !== undefined && action !== "internal")
		)
			continue;
		const matches_on =
			typeof address === "string"
				? "address"
				: typeof user_agent === "string"
					? "user_agent"
					: typeof marker === "string"
						? "marker"
						: "unknown";
		read.push({
			name,
			matches_on,
			count,
			address: typeof address === "string" ? address : null,
		});
	}
	return {
		from,
		to,
		rules: read,
		total,
		stored_events,
		stored_browser_events,
		trusts_proxies,
		counted: counter !== null && (counter as { complete: boolean }).complete,
	};
}

/** A share as a percent with one decimal. */
const percentText = (count: number, of: number) =>
	`${((count / of) * 100).toFixed(1)}%`;

/** A share rounded to four places, as the route rounds it, or null with nothing to measure. Only for `data`. */
const shareOf = (count: number, of: number): number | null =>
	of === 0 ? null : Math.round((count / of) * 10_000) / 10_000;

/** More than half, on counts. */
const overHalf = (count: number, of: number) => count * 2 > of;

/** Names in a sentence, "a", "a and b", "a, b and c". */
const names = (list: readonly string[]): string =>
	list.length <= 1
		? (list[0] ?? "")
		: `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;

const SHORT_COUNTS =
	" The server's traffic counter is missing or short, so the rules counted more than this.";

/** One window of the check, read once. */
interface TrafficWindow {
	read: TrafficRead;
	/** What a message calls it. */
	label: string;
	judged: number;
	/** The counts of the rules in force, by name. */
	counts: Map<string, number>;
	inForce: number;
	enough: boolean;
	minimum: number;
}

function windowOf(
	read: TrafficRead,
	label: string,
	minimum: number,
): TrafficWindow {
	const judged = read.total + read.stored_events;
	return {
		read,
		label,
		judged,
		counts: new Map(read.rules.map((rule) => [rule.name, rule.count])),
		inForce: read.rules.reduce((n, rule) => n + rule.count, 0),
		enough: judged >= minimum,
		minimum,
	};
}

/** What the rules in force took over a window, as `data`. */
const windowData = (w: TrafficWindow) => ({
	from: w.read.from,
	to: w.read.to,
	total: w.read.total,
	stored_events: w.read.stored_events,
	stored_browser_events: w.read.stored_browser_events,
	judged: w.judged,
	share_in_force: shareOf(w.inForce, w.judged),
});

/** The warnings of one window, a sentence for each rule over half, or one for the rules together. */
function shareWarnings(w: TrafficWindow, rules: RuleCount[]): string[] {
	if (!w.enough) return [];
	const over = rules.filter((rule) =>
		overHalf(w.counts.get(rule.name) ?? 0, w.judged),
	);
	if (over.length > 0) {
		return over.map((rule) => {
			const count = w.counts.get(rule.name) ?? 0;
			return `The rule ${rule.name} took ${percentText(count, w.judged)} of the site's events ${w.label}, ${count} of ${w.judged}.`;
		});
	}
	if (overHalf(w.inForce, w.judged)) {
		return [
			`The site's traffic rules together took ${percentText(w.inForce, w.judged)} of the site's events ${w.label}, ${w.inForce} of ${w.judged}, though no one rule took more than half.`,
		];
	}
	return [];
}

/**
 * 9. A traffic rule that hides a site (#273). A rule's matches are not stored,
 * so a rule wider than meant takes visitors out of every report for good.
 *
 * - An address rule on a private or shared range while the server trusts no
 *   proxy fails, before any traffic, unless the traffic of both windows
 *   shows other addresses reaching the site.
 * - A rule, or the rules together, that took more than half of the site's
 *   events today or over the current UTC day and the one before warns,
 *   because it is sometimes intended, such as on a staging site (#290).
 *
 * It never fails a site for having rules. A site with none is skipped, and a
 * read that gives no usable answer is blind.
 */
async function trafficRulesOf(
	context: DoctorContext,
	site: Site,
): Promise<Outcome> {
	const listed = site.settings.traffic_rules;
	if (Array.isArray(listed) && listed.length === 0) {
		return skip(
			"The site has no traffic rules for internal browser events.",
			site.slug,
		);
	}
	const now = Date.now();
	const read = async (from: string, to: string) => {
		const found = trafficOf(
			await answer(
				context.api.GET("/v1/sites/{id}/traffic-rules", {
					params: { path: { id: site.id }, query: { from, to } },
				}),
			),
		);
		if (found === null) {
			throw new TypeError("shape");
		}
		return found;
	};
	let two: TrafficWindow;
	let today: TrafficWindow;
	try {
		const [twoRead, todayRead] = await Promise.all([
			read(utcDay(now - 86_400_000), utcDay(now)),
			read(utcDay(now), utcDay(now)),
		]);
		// The days as the server counted them, which are the days asked for.
		two = windowOf(
			twoRead,
			`from ${twoRead.from} to ${twoRead.to} (UTC days)`,
			MIN_JUDGED_TWO_DAYS,
		);
		today = windowOf(
			todayRead,
			`today (${todayRead.to}, a UTC day)`,
			MIN_JUDGED_TODAY,
		);
	} catch (error) {
		return blindFrom(error, site.slug);
	}
	// The rules in force at the later of the two reads are the ones judged.
	const rules = two.read.rules;
	if (rules.length === 0) {
		return skip(
			"The site has no traffic rules for internal browser events.",
			site.slug,
		);
	}
	// Each server process answers for itself, so two reads can differ. Either
	// one that trusts no proxy is enough to judge the ranges.
	const trusts = two.read.trusts_proxies && today.read.trusts_proxies;
	const counted = two.read.counted && today.read.counted;
	const shared = rules.filter(
		(rule) => rule.address !== null && overlapsSharedRange(rule.address),
	);
	/**
	 * The traffic of both windows shows other addresses reaching the site past
	 * this rule (#273, review and recheck). The rule is weighed against the
	 * stored events that came from a browser, the only events whose addresses
	 * got past it: a reported request carries the visitor's own address, and
	 * another rule's count or a retired name's is no address that got past
	 * this range. In each window the rule's own count and those browser events
	 * reach the window's minimum, and the rule's count is under them, which is
	 * `count * 2 < count + stored_browser_events`. And never while the rules
	 * in force together take half or more, because an earlier rule can take
	 * what this one leaves.
	 */
	const disproved = (rule: RuleCount) =>
		counted &&
		[two, today].every((w) => {
			const count = w.counts.get(rule.name) ?? 0;
			const browser = w.read.stored_browser_events;
			return (
				w.inForce * 2 < w.judged &&
				count + browser >= w.minimum &&
				count < browser
			);
		});
	const risky = trusts ? [] : shared.filter((rule) => !disproved(rule));
	const cleared = trusts ? [] : shared.filter(disproved);
	const data = {
		trusts_proxies: trusts,
		counter_complete: counted,
		today: windowData(today),
		two_days: windowData(two),
		rules: rules.map((rule) => ({
			name: rule.name,
			matches_on: rule.matches_on,
			count_today: today.counts.get(rule.name) ?? 0,
			count_two_days: two.counts.get(rule.name) ?? 0,
			share_today: shareOf(today.counts.get(rule.name) ?? 0, today.judged),
			share_two_days: shareOf(two.counts.get(rule.name) ?? 0, two.judged),
			...(rule.address === null
				? {}
				: { private_range: overlapsSharedRange(rule.address) }),
		})),
	};
	const warnings = [
		...shareWarnings(today, rules),
		...shareWarnings(two, rules),
	];
	const shareText =
		warnings.length === 0
			? ""
			: ` ${warnings.join(" ")} A rule that takes more than half of a site is almost always wider than meant, and what it matched is gone for good.`;
	const shareFix = `Run folkstats traffic rules ${site.slug} and check that each rule names only your own traffic, and narrow or remove the one that does not, in traffic.rules of metrics.config.json with folkstats apply. If the site really is mostly your own traffic, such as a staging site, this warning stays until its visitors outnumber it.`;
	const clearedText =
		cleared.length === 0
			? ""
			: ` ${cleared.length === 1 ? `The rule ${cleared[0]?.name} matches an address or range` : `The rules ${names(cleared.map((rule) => rule.name))} match addresses or ranges`} in a private, loopback or shared network and the server trusts no proxy, but the traffic shows other addresses reaching the site, because ${cleared.length === 1 ? "it took" : "each took"} less than half of the site's events both today and over the two days.`;
	const short = counted ? "" : SHORT_COUNTS;
	if (risky.length > 0) {
		const which = risky.map((rule) => rule.name);
		return fail(
			`${which.length === 1 ? `The rule ${which[0]} matches an address or range` : `The rules ${names(which)} match addresses or ranges`} in a private, loopback or shared network, and this server trusts no proxy, because METRICS_TRUSTED_PROXIES names none. Behind a reverse proxy or Docker's published port every request then arrives from the proxy's or the gateway's address, which is in such a network, so the rule can mark every visit of the site internal and the reports show no one. What a rule matches is gone for good. With more than one server process, each server process answers for itself whether it trusts a proxy, so this can change from one run to the next.${shareText}${clearedText}${short}`,
			`Name the proxy, or the Docker network's gateway, in METRICS_TRUSTED_PROXIES and restart the server, so a rule sees each visitor's own address. Or narrow the rule to your own public addresses. On a site reached directly on a private network, this clears once at least ${MIN_JUDGED_TODAY} events today and ${MIN_JUDGED_TWO_DAYS} over two days show the rule taking less than half.${warnings.length === 0 ? "" : ` ${shareFix}`}`,
			site.slug,
			data,
		);
	}
	if (warnings.length > 0) {
		return warn(
			`${shareText.trim()}${clearedText}${short}`,
			shareFix,
			site.slug,
			data,
		);
	}
	const ranges = trusts
		? "The server trusts a proxy, so an address rule sees each visitor's own address."
		: cleared.length > 0
			? clearedText.trim()
			: "The server trusts no proxy, and no address rule is in a private, loopback or shared network.";
	if (!counted) {
		return blind(
			`The server's traffic counter is missing or short, so the rules' counts are short and a share may read lower than it was. ${ranges}`,
			`Run folkstats traffic rules ${site.slug} and read what the counter says, and look at the server's log for a failed write. Then run doctor again.`,
			site.slug,
		);
	}
	if (!two.enough && !today.enough) {
		return skip(
			`The site's rules and its stored events came to ${two.judged} ${plural(two.judged, "event", "events")} ${two.label}, fewer than the ${MIN_JUDGED_TWO_DAYS} this check needs to judge a share by, and ${today.judged} today, fewer than the ${MIN_JUDGED_TODAY} it needs for one day, so there is nothing to judge. ${ranges}`,
			site.slug,
		);
	}
	const judgedBy = two.enough ? two : today;
	const largest = rules.reduce((top, rule) =>
		(judgedBy.counts.get(rule.name) ?? 0) > (judgedBy.counts.get(top.name) ?? 0)
			? rule
			: top,
	);
	return pass(
		`${rules.length} traffic ${plural(rules.length, "rule", "rules")}, and none took more than half of the site's ${two.judged} events ${two.label}, or of its ${today.judged} events today${today.enough ? "" : `, which are fewer than the ${MIN_JUDGED_TODAY} a day needs to be judged`}. The largest share ${judgedBy === two ? "over the two days" : "today"} was ${largest.name} with ${percentText(judgedBy.counts.get(largest.name) ?? 0, judgedBy.judged)}, and the rules together took ${percentText(judgedBy.inForce, judgedBy.judged)}. ${ranges} This check cannot see whom a rule matched, so a rule that takes a smaller share of real visitors passes.`,
		site.slug,
		data,
	);
}

/** #219. A proxy may erase User-Agent. Compare only matching sites and UTC
 * windows. Bots and retained events together approximate traffic reaching
 * classification. They cannot see all requests. See docs/doctor.md. */
const MIN_EMPTY_AGENTS = 5;
const validCount = (n: number) => Number.isSafeInteger(n) && n >= 0;

async function botsOf(context: DoctorContext, site: Site): Promise<Outcome> {
	const now = Date.now();
	const from = utcDay(now - 86_400_000),
		to = utcDay(now);
	const path = { id: site.id };
	const matches = (r: { site_id: string; from: string; to: string }) =>
		r.site_id === site.id && r.from === from && r.to === to;
	const report = await answer(
		context.api.GET("/v1/sites/{id}/bots", {
			params: { path, query: { from, to, limit: "1" } },
		}),
	);
	const { declared_bots: setting, total: counted, bots, counter } = report;
	if (
		!matches(report) ||
		!["count", "drop", "keep"].includes(setting) ||
		!validCount(counted) ||
		!Array.isArray(bots) ||
		!bots.every((row) => validCount(row.count)) ||
		bots.reduce((n, row) => n + row.count, 0) !== counted
	)
		return blind(
			"The declared bot totals or dates were invalid.",
			"Check the server version and run doctor again.",
			site.slug,
		);
	const empty = bots.reduce(
		(n, row) => n + (row.bot === "(empty user agent)" ? row.count : 0),
		0,
	);
	const data = { setting, from, to, counted, empty };
	const summary = `Declared bots set to ${setting}. Counted ${counted} events from ${from} to ${to} UTC, ${empty} without a User-Agent.`;
	if (counter?.complete !== true)
		return warn(
			`${summary} The bot counter is ${counter ? "incomplete" : "missing"}. Counts may be low.`,
			"Check the bot counter and write errors on the server. Run doctor again.",
			site.slug,
			data,
		);
	if (setting === "drop")
		return pass(
			`${summary} New bot events appear in drops only. Their headers cannot be checked.`,
			site.slug,
			data,
		);
	if (empty < MIN_EMPTY_AGENTS) return pass(summary, site.slug, data);
	let stored: number;
	let retained: number;
	try {
		const traffic = await answer(
			context.api.GET("/v1/sites/{id}/traffic-rules", {
				params: { path, query: { from, to } },
			}),
		);
		if (!matches(traffic) || !validCount(traffic.stored_events))
			throw new TypeError("shape");
		stored = traffic.stored_events;
		// A site may have changed settings within this window. These
		// crawler rows are in both counts regardless of today's setting.
		retained = traffic.stored_declared_bots;
		if (
			!validCount(retained) ||
			retained > stored ||
			retained > counted ||
			!Number.isSafeInteger(stored - retained + counted)
		)
			throw new TypeError("overlap");
	} catch {
		return warn(
			`${summary} The stored event count or its overlap with declared bots was unavailable or inconsistent.`,
			"Check read access and server version. Let writes finish and retry doctor.",
			site.slug,
			data,
		);
	}
	const observed = stored - retained + counted;
	const measured = { ...data, retained, observed };
	if (empty >= observed / 2)
		return warn(
			`${summary} At least half of ${observed} observed events had no User-Agent. A proxy or rewrite may be stripping the header.`,
			"Check the tracking endpoint and forward User-Agent unchanged.",
			site.slug,
			measured,
		);
	return pass(summary, site.slug, measured);
}

const declaredBotsCheck: CheckSpec = {
	id: "declared_bots",
	summary:
		"Show declared bot counts and check for stripped User-Agent headers.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (!sites.length) return [skip("There is no site to look at.")];
		return eachSite(sites, 4, (site) => botsOf(context, site));
	},
};

const trafficRulesCheck: CheckSpec = {
	id: "traffic_rules",
	summary:
		"No traffic rule of a site is on a private range while no proxy is trusted, and none took more than half of the site, which warns.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		return await eachSite(sites, 4, (site) => trafficRulesOf(context, site));
	},
};

/**
 * The fewest ids questions the server's own setup refused in the two UTC
 * days that warn (#268). A choice, not a measurement. A proxy that sends the
 * wrong host, or that the server does not trust, refuses every checkout's
 * question, so a shop with a handful of checkouts a day passes it within the
 * two days. Under it, a person's own test or a request written by hand
 * explains the count. One address can still reach it alone, within the burst
 * of 10 of the ids question's address bucket.
 */
export const IDS_REFUSED_WARN_AT = 5;

/** What a refused ids question costs, said in every warning of the ids check. */
const IDS_COST =
	"A page whose ids question is refused gets null from ids(), so a checkout made there carries no ids, and its money cannot be attributed through the session.";

/** What the ids check cannot see, said in every result that looked. */
const IDS_UNSEEN =
	"This check counts refusals only, because the server counts no question it answers, so it cannot tell a site whose ids work from one that asks none. It never sees a null for consent, Global Privacy Control, a traffic rule or a missing session, which are counted nowhere, and a page of the site whose host name is missing from its list is counted with the other origins.";

/** What the server itself refuses, and where the proxy settings are. Only what the server does. */
const IDS_FIX = (slug: string) =>
	`Look first at how the questions reach the server. A first-party proxy must be named in METRICS_TRUSTED_PROXIES, or the server sees a page's own fetch with no Origin and refuses it. A trusted proxy must send X-Forwarded-Host with a host on the site's list. The server must be reached by a name it takes, or it answers 403. The section "What ids() needs of the proxy" in packages/web/README.md has the settings for nginx and Caddy. Run folkstats sites drops ${slug} to see the days.`;

/** A sentence on the questions from other origins, counted and never judged. */
const otherOrigins = (n: number) =>
	n === 0
		? ""
		: ` ${n} ${plural(n, "ids question was", "ids questions were")} counted as other origins, ids_origin_refused, the reason a copied page, a translation proxy or a typed address makes. ${plural(n, "It is", "They are")} not judged.`;

/**
 * 10. The ids questions of a site refused by the server's own setup (#268).
 * The tracker's ids() asks GET /api/event, and the server counts a refusal
 * that only the operator's setup makes as ids_setup_refused, which is a Host
 * it does not take, a page's fetch through a first-party proxy it does not
 * trust, or a trusted proxy that forwards no host or the wrong one. A
 * refusal that a page elsewhere makes is ids_origin_refused, shown and never
 * judged, because one address can push it past any number at no cost. The
 * server counts no answered question, so the check cannot say what share
 * was refused, and it warns on a count.
 */
async function idsOf(context: DoctorContext, site: Site): Promise<Outcome> {
	if (site.settings.analytics_mode === "privacy")
		return skip("Checkout IDs are unavailable in Privacy mode.", site.slug);
	const now = Date.now();
	let read: DropRows;
	let from: string;
	let to: string;
	try {
		const raw = await answer(
			context.api.GET("/v1/sites/{id}/drops", {
				params: {
					path: { id: site.id },
					query: { from: utcDay(now - 86_400_000), to: utcDay(now) },
				},
			}),
		);
		const found = dayRowsOf(raw);
		// The days as the server counted them, which are the days asked for.
		const days = raw as { from?: unknown; to?: unknown };
		if (
			found === null ||
			typeof days.from !== "string" ||
			typeof days.to !== "string"
		) {
			throw new TypeError("shape");
		}
		read = found;
		from = days.from;
		to = days.to;
	} catch (error) {
		return blindFrom(error, site.slug);
	}
	const sum = (reason: string) =>
		read.rows
			.filter((row) => row.reason === reason && row.count > 0)
			.reduce((n, row) => n + row.count, 0);
	const setupRows = read.rows.filter(
		(row) => row.reason === "ids_setup_refused" && row.count > 0,
	);
	const total = sum("ids_setup_refused");
	const foreign = sum("ids_origin_refused");
	const data = {
		from,
		to,
		ids_setup_refused: total,
		ids_origin_refused: foreign,
		counter_complete: read.counted,
	};
	if (total >= IDS_REFUSED_WARN_AT) {
		const days = [...new Set(setupRows.map((row) => row.day))].sort();
		return warn(
			`The server's own setup refused ${total} ids questions of the site on ${days.join(" and ")} (UTC days), counted as ids_setup_refused. That is a Host the server does not take, a page's fetch with no Origin through a first-party proxy it does not trust, or a trusted proxy that sends no forwarded host or one the site does not list. ${IDS_COST} The server counts no answered question, so the check cannot say what share was refused, and a request written by hand adds to the count too.${read.counted ? "" : " The server's drop counter is missing or short, so there were more refusals than this."}${otherOrigins(foreign)}`,
			IDS_FIX(site.slug),
			site.slug,
			data,
		);
	}
	if (!read.counted) {
		return blind(
			`The server counted ${total} ids ${plural(total, "question", "questions")} its own setup refused from ${from} to ${to}, but its drop counter is missing or short, so the count cannot be trusted and a refusal may have gone uncounted.`,
			`Run folkstats sites drops ${site.slug} and read what the counter says, and look at the server's log for a failed write. Then run doctor again.`,
			site.slug,
		);
	}
	return pass(
		`${total === 0 ? "The server's own setup refused no ids question of the site" : `The server's own setup refused ${total} ids ${plural(total, "question", "questions")} of the site`} from ${from} to ${to} (UTC days)${total === 0 ? "" : `, fewer than the ${IDS_REFUSED_WARN_AT} this check warns at`}.${otherOrigins(foreign)} ${IDS_UNSEEN}`,
		site.slug,
		data,
	);
}

const idsCheck: CheckSpec = {
	id: "ids",
	summary:
		"The server's own setup does not refuse the ids questions of each site, which warns.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		return await eachSite(sites, 4, (site) => idsOf(context, site));
	},
};

/**
 * The fewest `duplicate_marked_page_view` drops in the two UTC days that warn
 * (#289). A choice, not a measurement. On a site whose backend passes the
 * marker on, the count stays at 0 unless someone sends the public marker by
 * hand, from the address and browser of a page they loaded within the
 * minute, so one is already the case it looks for. On a site whose backend
 * does not, every marked page that the server reports first adds one, so the
 * first marked page loaded after a marker rule is added shows here.
 */
export const MARKER_LOST_WARN_AT = 1;

/** The drop reason the marker rules check reads (#289). */
const MARKED_DUPLICATE = "duplicate_marked_page_view";

/** What the marker rules check cannot see, said in every result that looked. */
const MARKER_UNSEEN =
	"The server pairs a report and a page view of the same page only within a minute, for the same visitor id, in the memory of one server process, after that process has had a page request of the site. A pair that reaches two processes, or whose addresses differ, is not paired, so its page is both stored and counted under the rule, and this check cannot see it.";

const MARKER_FIX = (slug: string) =>
	`Pass the page's marker on with each page request the site's server reports, the same value as the data-marker of its tracker tag. That is the marker field of POST /v1/page-requests, the marker option of the Node SDK's pageRequest, or --marker of folkstats page-requests send. Then load a marked page and run doctor again. Run folkstats sites drops ${slug} to see the days. The count covers two UTC days, so this warning stays until two days after the last such page view.`;

/** The time a site's server last reported a page request, or undefined when the answer does not say. */
function lastReportOf(value: unknown): string | null | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const freshness = (value as { freshness?: unknown }).freshness;
	if (typeof freshness !== "object" || freshness === null) return undefined;
	const kinds = (freshness as { kinds?: unknown }).kinds;
	if (typeof kinds !== "object" || kinds === null) return undefined;
	const request = (kinds as { request?: unknown }).request;
	if (typeof request !== "object" || request === null) return undefined;
	const at = (request as { last_event_at?: unknown }).last_event_at;
	if (at === null) return null;
	if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
	return at;
}

/**
 * 11. A marker rule on a site that reports page requests (#289). A marker
 * rule matches the script's page view, and the report of the same page only
 * when the site's backend passes the marker on. The report usually arrives
 * first, and without the marker it is stored as a visit, and the marked page
 * view is its duplicate. Ingest counts exactly that drop as
 * `duplicate_marked_page_view`, and one or more in the current UTC day and
 * the one before warns. It pollutes the reports with the team's visits and
 * hides no visitor, and a stranger can make the count with the public marker,
 * so it warns and never fails.
 *
 * With none, the check passes only when the counter is complete, the site's
 * server reported a page request in the two days, and the marker rules
 * counted an event in them and a duplicate drop showed pairing ran. Without
 * that traffic it is `skip`, because there was nothing to lose.
 */
async function markerRulesOf(
	context: DoctorContext,
	site: Site,
): Promise<Outcome> {
	const listed = site.settings.traffic_rules;
	if (
		Array.isArray(listed) &&
		!listed.some(
			(rule) => rule.action === "internal" && typeof rule.marker === "string",
		)
	) {
		return skip(
			"The site has no marker rule for internal traffic to check.",
			site.slug,
		);
	}
	const now = Date.now();
	const query = { from: utcDay(now - 86_400_000), to: utcDay(now) };
	let traffic: TrafficRead;
	let drops: DropRows;
	let lastReport: string | null;
	let from: string;
	let to: string;
	try {
		const [rulesRaw, dropsRaw, liveRaw] = await Promise.all([
			answer(
				context.api.GET("/v1/sites/{id}/traffic-rules", {
					params: { path: { id: site.id }, query },
				}),
			),
			answer(
				context.api.GET("/v1/sites/{id}/drops", {
					params: { path: { id: site.id }, query },
				}),
			),
			answer(
				context.api.GET("/v1/sites/{id}/query/live", {
					params: { path: { id: site.id } },
				}),
			),
		]);
		const rules = trafficOf(rulesRaw);
		const found = dayRowsOf(dropsRaw);
		const last = lastReportOf(liveRaw);
		if (rules === null || found === null || last === undefined) {
			throw new TypeError("shape");
		}
		traffic = rules;
		drops = found;
		lastReport = last;
		// The days as the server counted the rules, which are the days asked
		// for, and the same as the drops'.
		from = rules.from;
		to = rules.to;
	} catch (error) {
		return blindFrom(error, site.slug);
	}
	const markerRules = traffic.rules.filter(
		(rule) => rule.matches_on === "marker",
	);
	if (markerRules.length === 0) {
		return skip(
			"The site has no marker rule for internal traffic to check.",
			site.slug,
		);
	}
	const lostRows = drops.rows.filter(
		(row) => row.reason === MARKED_DUPLICATE && row.count > 0,
	);
	const lost = lostRows.reduce((n, row) => n + row.count, 0);
	// A duplicate drop proves that pairing ran (#89). A browser page view
	// can also replace a stored report without either half being dropped.
	const duplicateDrops =
		lost +
		drops.rows
			.filter((row) => row.reason === "duplicate_page_view" && row.count > 0)
			.reduce((n, row) => n + row.count, 0);
	const marked = markerRules.reduce((n, rule) => n + rule.count, 0);
	const reported =
		lastReport !== null &&
		Date.parse(lastReport) >= Date.parse(`${from}T00:00:00Z`);
	const ruleWords = `${plural(markerRules.length, "marker rule", "marker rules")} ${names(markerRules.map((rule) => rule.name))}`;
	const data = {
		from,
		to,
		marker_rules: markerRules.map((rule) => ({
			name: rule.name,
			count: rule.count,
		})),
		duplicate_marked_page_view: lost,
		duplicate_drops: duplicateDrops,
		last_page_request_at: lastReport,
		drop_counter_complete: drops.counted,
		traffic_counter_complete: traffic.counted,
	};
	if (lost >= MARKER_LOST_WARN_AT) {
		const days = [...new Set(lostRows.map((row) => row.day))].sort();
		return warn(
			`${lost} page ${plural(lost, "view that carried the marker of a rule was", "views that carried the marker of a rule were")} dropped on ${days.join(" and ")} (UTC days) as the duplicate of a page the site's server reported without the marker, counted as ${MARKED_DUPLICATE}. Each such report came first and was stored as a visit, so those pages of the site's own traffic are in the reports, and the site's ${ruleWords} did not count them. A page view sent by hand with the public marker, from the address and browser of a page the sender loaded within the minute, adds to the count too. In the same days the ${ruleWords} counted ${marked} ${plural(marked, "event", "events")}, beside the ${lost} lost.${drops.counted ? "" : " The server's drop counter is missing or short, so there may have been more."}`,
			MARKER_FIX(site.slug),
			site.slug,
			data,
		);
	}
	// Before the counter, because with no stored report nothing could be lost
	// whatever the counter says, and the time comes from another table.
	if (!reported) {
		return skip(
			`The server noted no page request from the site's server from ${from} to ${to} (UTC days) that was stored, or dropped as the duplicate of a page the script stored, so no marked page view could be lost to a stored report and there is nothing to see. A report that a traffic rule matched is not noted, so a site that only its own team visits, whose server passes the marker on, reads the same.`,
			site.slug,
		);
	}
	if (!drops.counted) {
		return blind(
			`The server counted ${lost === 0 ? "no" : lost} ${MARKED_DUPLICATE} from ${from} to ${to}, but its drop counter is missing or short, so a marked page view lost to a reported page request may have gone uncounted.`,
			`Run folkstats sites drops ${site.slug} and read what the counter says, and look at the server's log for a failed write. Then run doctor again.`,
			site.slug,
		);
	}
	if (marked === 0) {
		if (!traffic.counted) {
			return blind(
				`The site's ${ruleWords} counted nothing from ${from} to ${to}, but the server's traffic counter is missing or short, so the site's own traffic may have arrived uncounted.`,
				`Run folkstats traffic rules ${site.slug} and read what the counter says, and look at the server's log for a failed write. Then run doctor again.`,
				site.slug,
			);
		}
		return skip(
			`No page view of the site's own traffic arrived with the marker from ${from} to ${to} (UTC days). The site's ${ruleWords} counted nothing, and no marked page view was lost to a reported page request, so there is nothing to judge. Load a marked page of the site and run doctor again to see whether its server passes the marker on.`,
			site.slug,
		);
	}
	if (duplicateDrops === 0) {
		return blind(
			`The server counted no duplicate page views from ${from} to ${to} (UTC days), though the site's ${ruleWords} counted ${marked} ${plural(marked, "event", "events")} and its server reported page requests. An ordinary browser page view that replaces a stored report without a drop leaves no evidence here. This check cannot tell whether a marked page was stored as a visit.`,
			"Pairing needs the site's server to pass on the address and the user agent of the browser's own request with each page request it reports, and the report and the page view to reach the same server process within a minute. Check what the backend passes, then load a marked page and run doctor again.",
			site.slug,
		);
	}
	return pass(
		`The site's ${ruleWords} counted ${marked} ${plural(marked, "event", "events")} from ${from} to ${to} (UTC days), its server reported page requests, the server counted ${duplicateDrops} ${plural(duplicateDrops, "duplicate page view", "duplicate page views")}, and no page view that carried the marker of a rule was lost to a page request reported without it. ${MARKER_UNSEEN}`,
		site.slug,
		data,
	);
}

const markerRulesCheck: CheckSpec = {
	id: "marker_rules",
	summary:
		"No page view with the marker of a rule is lost to a page request the site's server reported without it, which warns.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (sites.length === 0) return [skip("There is no site to look at.")];
		return await eachSite(sites, 4, (site) => markerRulesOf(context, site));
	},
};

/** #85. Read one process-wide status, never an address, hash or site count. */
const oneAddressCheck: CheckSpec = {
	id: "one_address",
	summary:
		"Warn when nearly all recent traffic reaches this server from one address.",
	needs: ["server"],
	run: async ({ api }) => {
		try {
			const observed = await answer(api.GET("/v1/doctor/one-address"));
			switch (observed?.status) {
				case "raised":
					return [
						warn(
							"At least 95% of recent observations across all sites on this server came from one address. A proxy may be hiding visitors. A shared network or a burst from one client can also cause this.",
							"Check that the proxy replaces X-Forwarded-For with the client address and only trusted peers can reach the server. Set METRICS_TRUSTED_PROXIES only for those peers, restart after changes and check again with varied traffic. See docs/operations.md.",
						),
					];
				case "clear":
					return [
						pass(
							"No single address reached 95% of recent observations across all sites on this server. This does not verify proxy configuration.",
						),
					];
				case "insufficient":
					return [
						blind(
							"This server has fewer than 50 address observations across all sites in the last ten minutes.",
							"Run doctor again after enough real traffic reaches this process.",
						),
					];
				default:
					return [
						blind(
							"This server could not report the one-address warning.",
							"Check that the server supports the address watch and run doctor again.",
						),
					];
			}
		} catch (error) {
			return [
				blindFrom(error, null, {
					forbidden:
						"Use a key with read access to every site. This check covers the whole install.",
				}),
			];
		}
	},
};

const reviewCheck: CheckSpec = {
	id: "privacy_review",
	summary: "Check whether the operator reviewed the current disclosure facts.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		if (!sites.length) return [skip("There is no site to look at.")];
		return eachSite(sites, 4, async (site) => {
			const fix =
				"Run folkstats privacy notice for this site. Review both live drafts, the open questions and your published text.";
			const notice = await answer(
				context.api.POST("/v1/sites/{id}/privacy-notice", {
					params: { path: { id: site.id } },
					body: {},
				}),
			);
			const review = notice.review;
			if (
				notice.version !== 1 ||
				notice.draft !== true ||
				!review ||
				!review.revision ||
				!/^[a-f0-9]{64}$/.test(review.revision) ||
				!Array.isArray(review.changes) ||
				!review.changes.every((change) =>
					Object.values<string>(NOTICE_TOPICS).includes(change),
				)
			)
				return blind("Unable to check the disclosure review.", fix, site.slug);
			const { state, changes, reviewed_at } = review;
			const data = { state, changes, reviewed_at };
			if (state === "never" && reviewed_at === null && !changes.length)
				return warn(
					"The live disclosure drafts have never been marked reviewed.",
					fix,
					site.slug,
					data,
				);
			if (
				typeof reviewed_at === "string" &&
				new Date(reviewed_at).toISOString() === reviewed_at
			) {
				if (state === "current" && !changes.length)
					return pass(
						`Reviewed against current facts on ${reviewed_at}. Published wording and open questions remain unchecked.`,
						site.slug,
						data,
					);
				if (state === "changed" && changes.length)
					return warn(
						`Disclosure facts changed since review on ${reviewed_at}. Check ${changes.join(", ")}.`,
						fix,
						site.slug,
						data,
					);
			}
			return blind("Unable to check the disclosure review.", fix, site.slug);
		});
	},
};
/** The checks, in the order they run. */
export const CHECKS: readonly CheckSpec[] = [
	serverCheck,
	releaseCheck,
	migrationsCheck,
	oneAddressCheck,
	hostnamesCheck,
	testEventCheck,
	consentCheck,
	reviewCheck,
	invariantsCheck,
	encryptionKeyCheck,
	jobsCheck,
	emailOutboxCheck,
	emailSenderCheck,
	silenceCheck,
	trafficRulesCheck,
	declaredBotsCheck,
	idsCheck,
	markerRulesCheck,
	syncCheck,
	searchCheck,
	stripeCheck,
	stripeSharedCheck,
	polarCheck,
	reconcileCheck,
];
