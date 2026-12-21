import type { components } from "@folkstats/api-client";
import { answer } from "../client.js";
import {
	SITE_METADATA_KEY,
	stripeApi,
	type WebhookEndpoint,
} from "../stripe/api.js";
import { readStripeKey, type StripeMode } from "../stripe/keys.js";
import {
	ageText,
	blind,
	blindFrom,
	type CheckSpec,
	type DoctorContext,
	fail,
	inBatches,
	type Outcome,
	pass,
	type Site,
	skip,
	warn,
} from "./framework.js";

/**
 * The `stripe` check of `doctor` (#42), for each site and mode whose signing
 * secret the server holds. It reads two sources.
 *
 * - The server's own record, `GET /v1/sites/{id}/stripe`: whether the held
 *   secret opens, whether the endpoint's event types are the server's set,
 *   when the last delivery that was verified and handled was answered, and
 *   when a signature last matched no held secret. And the site's drops,
 *   `GET /v1/sites/{id}/drops`, for the count of `stripe_bad_signature`
 *   over the current UTC day and the one before, which is reported. These are
 *   what the server received, never what Stripe tried to send.
 * - Stripe, only where the mode's key is in the environment
 *   (METRICS_STRIPE_TEST_KEY, METRICS_STRIPE_LIVE_KEY): whether the endpoint
 *   still exists, is enabled, points at the server's webhook address,
 *   subscribes to the server's set and renders the server's major release.
 *   Stripe's API shows no delivery attempts (`docs/stripe-notes.md`), so the
 *   check never says what Stripe failed to deliver.
 *
 * Outcomes, the worst one wins.
 *   fail   what only Stripe or the operator can cause: the secret does not
 *          open, the event set is not the server's, the secret has no
 *          endpoint, or (with the key) the endpoint is gone, disabled, of
 *          another release, or points or subscribes elsewhere
 *   warn   a signature failed after the last verified delivery, or with
 *          none at all, which a rolled secret causes and so can anyone who
 *          knows the site's id
 *   blind  no delivery has been verified and handled since the secret was
 *          stored, or the key of the mode is not in the environment, so the
 *          endpoint at Stripe was not read
 *   pass   the endpoint was read at Stripe and is as it should be, and a
 *          delivery was verified and handled after the last failure
 */

type Connection = components["schemas"]["StripeConnection"];
type ModeState = components["schemas"]["StripeModeConnection"];

const MODES: readonly StripeMode[] = ["test", "live"];

const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length &&
	new Set(a).size === a.length &&
	a.every((type) => b.includes(type));

const utcDay = (time: number): string =>
	new Date(time).toISOString().slice(0, 10);

const connectFix = (site: Site, mode: StripeMode) =>
	`Run folkstats stripe connect ${site.slug} --mode ${mode} with the key of the mode in the environment.`;

/** The `stripe_bad_signature` counts of the site's drops over two UTC days, by day. */
async function badSignatures(
	context: DoctorContext,
	site: Site,
	now: number,
): Promise<{ from: string; to: string; days: Map<string, number> }> {
	const from = utcDay(now - 86_400_000);
	const to = utcDay(now);
	const found = await answer(
		context.api.GET("/v1/sites/{id}/drops", {
			params: { path: { id: site.id }, query: { from, to } },
		}),
	);
	const days = new Map<string, number>();
	const rows = (found as { days?: unknown }).days;
	if (!Array.isArray(rows)) throw new TypeError("shape");
	for (const row of rows) {
		const { day, reason, count } = row as Record<string, unknown>;
		if (typeof day !== "string" || typeof count !== "number") {
			throw new TypeError("shape");
		}
		if (reason === "stripe_bad_signature" && count > 0) {
			days.set(day, (days.get(day) ?? 0) + count);
		}
	}
	return { from, to, days };
}

interface Seen {
	problems: string[];
	warnings: string[];
	warningFix: string | null;
	unseen: string[];
	facts: string[];
	fix: string | null;
}

/** What Stripe says of the endpoint, with the mode's key, into `seen`. */
async function readAtStripe(
	context: DoctorContext,
	connection: Connection,
	state: ModeState,
	mode: StripeMode,
	seen: Seen,
	fix: string,
	recreateFix: string,
): Promise<WebhookEndpoint | null> {
	const read = readStripeKey(context.env, mode);
	if (read.kind === "missing") {
		seen.unseen.push(
			`The endpoint at Stripe was not read, because ${read.variable} is not in the environment.`,
		);
		return null;
	}
	if (read.kind === "refused") {
		seen.unseen.push(`The endpoint at Stripe was not read. ${read.reason}`);
		return null;
	}
	if (state.endpoint_id === null) {
		seen.problems.push(
			"The server holds a secret but no endpoint id, because it was stored before endpoints were recorded.",
		);
		seen.fix = `${fix} Add --confirm to replace the secret.`;
		return null;
	}
	const stripe = stripeApi({
		key: read.key,
		livemode: read.livemode,
		version: connection.api_version,
		base: context.stripe.base,
		fetch: context.stripe.fetch,
		timeoutMs: context.stripe.timeoutMs,
	});
	let endpoint: WebhookEndpoint | null;
	try {
		endpoint = await stripe.retrieve(state.endpoint_id);
	} catch (error) {
		const said = error instanceof Error ? error.message : "";
		seen.unseen.push(
			`The endpoint at Stripe could not be read. ${said}`.trim(),
		);
		return null;
	}
	if (endpoint === null) {
		seen.problems.push(
			`The endpoint ${state.endpoint_id} is not on the Stripe account of ${read.variable}. It was deleted, or the key is for another account, and no event reaches the server.`,
		);
		seen.fix = `${fix} If the key is for the right account, add --confirm to make a new endpoint.`;
		return null;
	}
	const named = endpoint.metadata[SITE_METADATA_KEY];
	if (
		endpoint.id !== state.endpoint_id ||
		(named && named.toLowerCase() !== connection.site_id.toLowerCase())
	) {
		seen.problems.push(
			"The endpoint id or its site metadata conflicts with the stored connection.",
		);
		seen.fix =
			"Check the endpoint id and site metadata in Stripe's Workbench before connecting.";
		return null;
	}
	if (endpoint.status !== "enabled") {
		seen.problems.push(
			`Stripe shows the endpoint ${endpoint.id} as ${endpoint.status}, so it delivers nothing. Stripe disables an endpoint after deliveries keep failing.`,
		);
		seen.fix =
			"Find out why deliveries failed in the endpoint's Event deliveries tab in Stripe's Workbench, fix it, and enable the endpoint there.";
	}
	if (
		connection.webhook_url !== null &&
		endpoint.url !== connection.webhook_url
	) {
		seen.problems.push(
			`The endpoint delivers to another address than the server's webhook address ${connection.webhook_url}.`,
		);
		seen.fix = fix;
	}
	const major = (version: string | null) =>
		version === null ? null : version.slice(version.indexOf(".") + 1);
	if (major(endpoint.apiVersion) !== major(connection.api_version)) {
		seen.problems.push(
			`The endpoint renders events in API version ${endpoint.apiVersion ?? "of the account"}, and the server reads ${connection.api_version}, so every delivery is refused. Stripe cannot change an endpoint's version.`,
		);
		seen.fix = recreateFix;
	}
	if (!sameSet(endpoint.enabledEvents, connection.event_types)) {
		seen.problems.push(
			"At Stripe the endpoint subscribes to other event types than the server's handlers, so an event of a type the server maps may never be sent.",
		);
		seen.fix = fix;
	}
	return endpoint;
}

async function modeOutcome(
	context: DoctorContext,
	site: Site,
	connection: Connection,
	mode: StripeMode,
	now: number,
): Promise<Outcome> {
	const state = connection.modes[mode];
	const fix = connectFix(site, mode);
	const seen: Seen = {
		problems: [],
		warnings: [],
		warningFix: null,
		unseen: [],
		facts: [],
		fix: null,
	};
	const label = `${mode === "live" ? "Live" : "Test"} mode.`;
	if (!state.secret_opens) {
		seen.problems.push(
			"The held signing secret does not open with the server's METRICS_ENCRYPTION_KEY, so every delivery is refused.",
		);
		seen.fix = `Put back the encryption key the secret was stored under, or run folkstats stripe connect ${site.slug} --mode ${mode} --recreate --confirm for a new endpoint and secret, with --confirm-address if the server's webhook address is not on the origin of METRICS_URL.`;
	}
	if (state.events_current !== true) {
		seen.problems.push(
			"The endpoint was connected with other event types than the server's handlers now take, so a type the server maps may never be sent.",
		);
		seen.fix ??= `${fix} It updates the endpoint's event types and keeps its secret.`;
	}
	await readAtStripe(
		context,
		connection,
		state,
		mode,
		seen,
		fix,
		`Run folkstats stripe connect ${site.slug} --mode ${mode} --recreate --confirm for a new endpoint and secret, with --confirm-address if the server's webhook address is not on the origin of METRICS_URL.`,
	);

	const lastAt =
		state.last_verified_at === null ? null : Date.parse(state.last_verified_at);
	if (site.archived_at !== null) {
		seen.problems.push(
			"The site is archived and refuses every Stripe delivery.",
		);
		seen.fix =
			"Restore the site if it should receive deliveries or disable the endpoint in Stripe's Workbench.";
	}
	if (connection.webhook_url === null) {
		seen.problems.push(
			"The server has no METRICS_PUBLIC_URL, so the endpoint address cannot be checked.",
		);
		seen.fix = "Set METRICS_PUBLIC_URL on the server and run doctor again.";
	}
	// A missing count cannot erase a known problem or be reported as zero.
	const bad = await badSignatures(context, site, now).catch(() => null);
	const total =
		bad === null ? null : [...bad.days.values()].reduce((n, c) => n + c, 0);
	// The two times the server keeps (review of #42). A signature that matched
	// no held secret after the last delivery that was verified and handled is
	// what a rolled or wrong secret looks like, and also what a stranger can
	// cause, which the fix says.
	const failedAt =
		state.last_failed_at === null ? null : Date.parse(state.last_failed_at);
	// A failure in the same millisecond as the last verified delivery cannot
	// be ordered by the two times, so it counts as after it.
	if (failedAt !== null && (lastAt === null || failedAt >= lastAt)) {
		// A warning, never a failure (review of #42). Anyone who knows the
		// site's id can post to its webhook address, and the check cannot tell
		// that from a secret that no longer matches.
		seen.warnings.push(
			`At ${state.last_failed_at} a delivery to the site's webhook address carried a signature that matched no held secret, ${lastAt === null ? "and no delivery has been verified since the secret was stored" : "after the last delivery that was verified and handled"}. Either the endpoint's secret no longer matches the one the server holds, as after it was rolled in Stripe's dashboard, or someone else posted to the address, which needs the site's id and not a secret.`,
		);
		seen.warningFix = `Send a test event to the endpoint from the Webhooks tab of Stripe's Workbench, or wait for the next real one. If it is verified, this clears. If it fails in the endpoint's Event deliveries, run folkstats stripe connect ${site.slug} --mode ${mode} --recreate --confirm for a new endpoint and secret, with --confirm-address if the server's webhook address is not on the origin of METRICS_URL, and resend the failed events from the dashboard.`;
	}
	if (lastAt === null) {
		seen.unseen.push(
			"No delivery has been verified and handled since the secret was stored, so whether Stripe reaches the server is not known. Stripe sends an event only when something happens in the account.",
		);
	} else {
		seen.facts.push(
			`The last delivery that was verified and handled was answered ${ageText(Math.max(0, Math.floor((now - lastAt) / 1000)))} ago.`,
		);
	}
	if (bad === null) {
		seen.unseen.push("The site's signature failure counts could not be read.");
	} else {
		seen.facts.push(
			`The server counted ${total} signature ${total === 1 ? "failure" : "failures"} for the site from ${bad.from} to ${bad.to} (UTC days), for both modes together.`,
		);
	}
	const data = {
		mode,
		endpoint_id: state.endpoint_id,
		last_verified_at: state.last_verified_at,
		last_failed_at: state.last_failed_at,
		bad_signatures: total,
		events_current: state.events_current,
	};
	const facts = [...seen.unseen, ...seen.facts].join(" ");
	if (seen.problems.length > 0) {
		return fail(
			`${label} ${seen.problems.join(" ")} ${facts}`,
			seen.fix ?? fix,
			site.slug,
			data,
		);
	}
	if (seen.warnings.length > 0) {
		return warn(
			`${label} ${seen.warnings.join(" ")} ${facts}`,
			seen.warningFix ?? fix,
			site.slug,
			data,
		);
	}
	if (seen.unseen.length > 0) {
		const out = blind(
			`${label} ${facts}`,
			bad === null
				? "Check access to the site's drops and run doctor again."
				: lastAt === null
					? "Make a test payment in Stripe's test mode, or send a test event to the endpoint from Stripe's Workbench, then run doctor again."
					: `Set ${mode === "live" ? "METRICS_STRIPE_LIVE_KEY" : "METRICS_STRIPE_TEST_KEY"} where doctor runs to read the endpoint at Stripe.`,
			site.slug,
		);
		return { ...out, data };
	}
	return pass(
		`${label} The endpoint ${state.endpoint_id} is enabled at Stripe, delivers to the server's webhook address and subscribes to the server's event types. ${facts} What Stripe tried and failed to deliver is not in its API, so it is not seen here.`,
		site.slug,
		data,
	);
}

async function siteOutcomes(
	context: DoctorContext,
	site: Site,
	now: number,
): Promise<Outcome[]> {
	if (site.settings.analytics_mode === "privacy")
		return [skip("Stripe is unavailable in Privacy mode.", site.slug)];
	let connection: Connection;
	try {
		connection = await context.stripeConnection(site);
	} catch (error) {
		return [blindFrom(error, site.slug)];
	}
	const out: Outcome[] = [];
	for (const mode of MODES) {
		if (!connection.modes[mode].secret_held) continue;
		try {
			out.push(await modeOutcome(context, site, connection, mode, now));
		} catch (error) {
			out.push(blindFrom(error, site.slug));
		}
	}
	return out;
}

export const stripeCheck: CheckSpec = {
	id: "stripe",
	summary:
		"Each site's Stripe endpoint exists, is enabled, takes the server's event types, and has delivered.",
	needs: ["server"],
	run: async (context) => {
		const sites = await context.sites();
		const now = Date.now();
		const outcomes = (
			await inBatches(sites, 4, (site) => siteOutcomes(context, site, now))
		).flat();
		if (outcomes.length === 0) {
			return [skip("No site holds a Stripe signing secret.")];
		}
		return outcomes;
	},
};
