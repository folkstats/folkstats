import type { ApiClient, components } from "@folkstats/api-client";
import { ApiError, Failure, UnreachableError } from "../client.js";
import type { CommandContext } from "../command.js";

/**
 * The framework of `doctor` (#97). A check has an id, and each result it gives
 * has a status, a message and a fix hint. The message and the hint are fixed
 * text with numbers and names the server made. A check never prints text a
 * visitor wrote, and everything that came from the server is escaped where it
 * is printed, in `render.ts`.
 *
 * Five statuses.
 *   pass   the check looked and found nothing wrong
 *   warn   the check looked and found a state that is often a mistake and
 *          sometimes intended, which it cannot tell apart (#290)
 *   fail   the check looked and found something wrong
 *   blind  the check could not look, so it says nothing either way
 *   skip   the check did not run, because it needs a check that was blind or
 *          skipped, or has nothing to look at
 *
 * `blind` is never a `pass`. It is worded and printed apart from it, and a
 * check that throws is `blind`. Only `fail` makes `doctor` exit non-zero, so
 * a reader, a person or an agent, has to read `blind` as "not known".
 */

export const STATUSES = ["pass", "warn", "fail", "blind", "skip"] as const;
export type Status = (typeof STATUSES)[number];

export type Site = components["schemas"]["Site"];

/** What one check says about one subject. */
export interface Outcome {
	status: Status;
	/** The site's slug the outcome is about, or null for the install. */
	site: string | null;
	message: string;
	/** What to do about it, or null. */
	fix: string | null;
	/** More for `--json`, such as the rows a message summarises. */
	data?: unknown;
}

export interface CheckResult extends Outcome {
	id: string;
}

/** How the round trip waits for the server to note a test event. */
export interface RoundTripTiming {
	waitMs: number;
	pollMs: number;
}

export type StripeConnection = components["schemas"]["StripeConnection"];
export interface DoctorContext {
	provider: CommandContext["provider"];
	consentProbe?: unknown;
	/** The client with the key. */
	api: ApiClient;
	/** The client with the address and no key, for the routes that need none. */
	publicApi: ApiClient;
	/** The CLI's own version. */
	cliVersion: string;
	/** Captured once by the server check from the same public health response. */
	serverVersion?: string;
	roundTrip: RoundTripTiming;
	/**
	 * The sites to look at, read once. Without `--site` they are the sites
	 * that are not archived. With it, the one site named, archived or not.
	 */
	sites: () => Promise<Site[]>;
	/** Both Stripe checks use the same snapshot, including unsuccessful reads. */
	stripeConnection: (site: Site) => Promise<StripeConnection>;
	/** The environment, where the `stripe` check reads the Stripe keys (#42). */
	env: Readonly<Record<string, string | undefined>>;
	/** Where Stripe's API is and how it is called (#42). */
	stripe: {
		base: string | undefined;
		fetch: ((request: Request) => Promise<Response>) | undefined;
		timeoutMs: number;
	};
}

export interface CheckSpec {
	/** The check's id, as printed and as `needs` names it. */
	id: string;
	/** One plain sentence for the docs and the tests. */
	summary: string;
	/** Ids of checks that must have seen something for this one to run. */
	needs: readonly string[];
	run: (context: DoctorContext) => Promise<Outcome[]>;
}

export const pass = (
	message: string,
	site: string | null = null,
	data?: unknown,
): Outcome => ({
	status: "pass",
	site,
	message,
	fix: null,
	...(data === undefined ? {} : { data }),
});

export const fail = (
	message: string,
	fix: string,
	site: string | null = null,
	data?: unknown,
): Outcome => ({
	status: "fail",
	site,
	message,
	fix,
	...(data === undefined ? {} : { data }),
});

/**
 * A state that is often a mistake and sometimes intended, which the check
 * cannot tell apart from the intended case and which no setting lets the
 * operator declare (#290). It has a fix line, because it asks a person to
 * look and decide. It exits 0, as a pass does, and never blocks a check that
 * needs it, because the check looked.
 *
 * It refuses a message worded as a blind line and a fix with nothing in it
 * (review of #290), because a warning that reads like "could not see" or
 * prints an empty `Fix` would tell the reader the wrong thing. A refusal is a
 * mistake in the check, so it throws, and `runChecks` makes the check blind.
 */
export const warn = (
	message: string,
	fix: string,
	site: string | null = null,
	data?: unknown,
): Outcome => {
	if (message.trimStart().startsWith(BLIND_PREFIX)) {
		throw new TypeError("A warning is never worded as a blind line.");
	}
	if (fix.trim() === "") {
		throw new TypeError("A warning needs a fix that says what to look at.");
	}
	return {
		status: "warn",
		site,
		message,
		fix,
		...(data === undefined ? {} : { data }),
	};
};

/** The words every blind message starts with, so none can read as a pass. */
export const BLIND_PREFIX = "Could not see.";

export const blind = (
	message: string,
	fix: string | null = null,
	site: string | null = null,
): Outcome => ({
	status: "blind",
	site,
	message: `${BLIND_PREFIX} ${message}`,
	fix,
});

export const skip = (message: string, site: string | null = null): Outcome => ({
	status: "skip",
	site,
	message,
	fix: null,
});

/** The failure of a site that no id or slug names. It stops `doctor`, and is never blind. */
export class UnknownSite extends Failure {
	override name = "UnknownSite";
}

export interface BlindWords {
	/** What to say when the key may not read the route. */
	forbidden?: string;
}

/**
 * A call that did not give an answer, as a blind outcome. Only fixed text is
 * used, with the origin and the error code, which are the operator's own and
 * the server's fixed list. The message of an error is never read, because a
 * driver's message can quote an address.
 */
export function blindFrom(
	error: unknown,
	site: string | null = null,
	words: BlindWords = {},
): Outcome {
	if (error instanceof UnreachableError) {
		return blind(
			error.timedOut
				? `The server at ${error.origin} did not answer within ${error.seconds} seconds.`
				: `The server at ${error.origin} could not be reached, because the connection was refused or the name did not resolve.`,
			"Check the address in METRICS_URL and that the server is running.",
			site,
		);
	}
	if (error instanceof ApiError) {
		const code = error.body?.code;
		if (error.status === 401) {
			return blind(
				"The server refused the key.",
				"Check METRICS_API_KEY, and that the key was not revoked.",
				site,
			);
		}
		if (error.status === 403) {
			return blind(
				"This key may not read this.",
				words.forbidden ?? "Use a key with the read scope.",
				site,
			);
		}
		if (error.status === 504 || code === "query_timeout") {
			return blind(
				"The read ran past the server's time limit.",
				"Try again when the server is less busy.",
				site,
			);
		}
		if (error.status === 503 || code === "busy") {
			return blind(
				"The server was too busy to answer.",
				"Try again in a moment.",
				site,
			);
		}
		return blind(
			code === undefined
				? `The server answered with status ${error.status}.`
				: `The server answered with ${code}, status ${error.status}.`,
			"Look at the server's log for the request.",
			site,
		);
	}
	const kind = error instanceof Error ? error.name : typeof error;
	return blind(
		`The answer could not be read, or the check met an error (${kind}).`,
		"Check that the CLI and the server are the same version.",
		site,
	);
}

const blocks = (results: CheckResult[]) =>
	results.some((r) => r.status === "blind" || r.status === "skip");

/**
 * Runs the checks in the order of the table. A check whose needed check was
 * blind or skipped is skipped, with the reason. A check that throws is blind.
 * An `UnknownSite` is the one thing that stops the run, because it is the
 * caller's mistake and not something a check could not see.
 */
export async function runChecks(
	checks: readonly CheckSpec[],
	context: DoctorContext,
): Promise<CheckResult[]> {
	const done = new Map<string, CheckResult[]>();
	const all: CheckResult[] = [];
	for (const check of checks) {
		const blocker = check.needs.find((id) => blocks(done.get(id) ?? []));
		let outcomes: Outcome[];
		if (blocker !== undefined) {
			outcomes = [skip(`Not run, because the ${blocker} check could not see.`)];
		} else {
			try {
				outcomes = await check.run(context);
			} catch (error) {
				if (error instanceof UnknownSite) throw error;
				outcomes = [blindFrom(error)];
			}
		}
		const results = outcomes.map((outcome) => ({ id: check.id, ...outcome }));
		done.set(check.id, results);
		all.push(...results);
	}
	return all;
}

/** Whole seconds as words, the largest unit that is at least one. */
export function ageText(seconds: number): string {
	const unit = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
	if (seconds < 60) return unit(seconds, "second");
	if (seconds < 3_600) return unit(Math.floor(seconds / 60), "minute");
	if (seconds < 86_400) return unit(Math.floor(seconds / 3_600), "hour");
	return unit(Math.floor(seconds / 86_400), "day");
}

/**
 * Runs `work` for each site, a few at a time, in order, and gives a site
 * whose work throws a blind outcome of its own with the reason (#273,
 * review). Without it one site's throw rejects the batch, `runChecks` makes
 * the whole check one blind line with no site, and a fail on another site is
 * lost with its exit code.
 */
export async function eachSite(
	sites: readonly Site[],
	size: number,
	work: (site: Site) => Promise<Outcome>,
): Promise<Outcome[]> {
	return await inBatches(sites, size, async (site) => {
		try {
			return await work(site);
		} catch (error) {
			if (error instanceof UnknownSite) throw error;
			return blindFrom(error, site.slug);
		}
	});
}

/** Runs `work` over `items`, a few at a time, and keeps the order. */
export async function inBatches<T, R>(
	items: readonly T[],
	size: number,
	work: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(...(await Promise.all(items.slice(i, i + size).map(work))));
	}
	return out;
}
