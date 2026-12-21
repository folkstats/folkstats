import { checkSilence } from "../email/silence.js";
import type { LateResolution } from "../late-resolution.js";
import { BOOT_MONTHS_AHEAD } from "../partition-check.js";
import { tick } from "../search-console/worker.js";
import { IDEMPOTENCY_KEY_TTL_MS } from "../store/event-store.js";
import { monthBounds, monthsFrom } from "../store/partitions.js";
import type { JobDefinition } from "./definition.js";

/**
 * The schedules of the server (#63). A later feature adds its job here, with
 * a name, a sentence, an interval and a `run` function, and it shows in
 * `GET /v1/jobs` and in `doctor` with nothing else to change. A job must be
 * safe to run twice, also at the same time, and finish well within its lease
 * (the contract is in `definition.ts`).
 * The purge shares the partition maker's advisory lock and applies
 * each site's own window. The two hourly deletes can overlap safely.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/**
 * How long `partitions_ahead` waits for its lock on `events`. Every insert
 * into `events` queues behind the wait, so it is short. The job then fails
 * and is retried with backoff, which costs nothing.
 */
export const PARTITION_LOCK_TIMEOUT_MS = 2_000;

/**
 * How long each statement of `partitions_ahead` may run once it holds the
 * lock, the scan of the default partition included. Ingest waits on that
 * lock, so a slow scan fails the job, which is retried, and frees ingest.
 */
export const PARTITION_STATEMENT_TIMEOUT_MS = 10_000;

export interface MaintenanceDeps {
	store: {
		ensurePartitions(
			from: Date,
			to: Date,
			options?: { lockTimeoutMs?: number; statementTimeoutMs?: number },
		): Promise<string[]>;
		purge(at: Date): Promise<void>;
		deleteExpiredVisitors?(at: Date): Promise<void>;
		deleteSaltsBefore(day: string): Promise<number>;
		deleteServerEventKeysBefore(before: Date): Promise<number>;
	};
}

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

export function maintenanceJobs(deps: MaintenanceDeps): JobDefinition[] {
	const { store } = deps;
	return [
		{
			name: "partitions_ahead",
			summary:
				"Makes the monthly partitions of the events table for this month and the three after it, the months the boot check looks at.",
			everyMs: DAY,
			run: async ({ now }) => {
				const months = monthsFrom(now, BOOT_MONTHS_AHEAD);
				const last = months[months.length - 1] as Date;
				// Safe to repeat. It refuses, and makes nothing, when the default
				// partition holds rows of a month it would make, or when it cannot
				// have its lock within the timeout, and the job then fails where
				// the health route shows it.
				await store.ensurePartitions(now, monthBounds(last).to, {
					lockTimeoutMs: PARTITION_LOCK_TIMEOUT_MS,
					statementTimeoutMs: PARTITION_STATEMENT_TIMEOUT_MS,
				});
			},
		},
		{
			name: "old_salts",
			summary:
				"Deletes expired visitor credentials and the visitor salts of the days before yesterday, so an old visitor id can no longer be worked out from an address.",
			everyMs: HOUR,
			run: async ({ now }) => {
				await store.deleteSaltsBefore(dayOf(new Date(now.getTime() - DAY)));
				await store.deleteExpiredVisitors?.(now);
			},
		},
		{
			name: "old_server_event_keys",
			summary:
				"Deletes the idempotency keys of server events older than 48 hours.",
			everyMs: HOUR,
			run: async ({ now }) => {
				await store.deleteServerEventKeysBefore(
					new Date(now.getTime() - IDEMPOTENCY_KEY_TTL_MS),
				);
			},
		},
		{
			name: "purge",
			summary:
				"Removes expired native events, sessions and actor links under each site's retention policy while preserving accounting records.",
			everyMs: DAY,
			run: ({ now }) => store.purge(now),
		},
	];
}

/**
 * How long a Stripe subscription's link may wait for its first invoice
 * (review of #264), 21 days. Stripe makes the first invoice with the
 * subscription, a zero one during a trial too, so a card payment's invoice
 * comes within minutes. A bank debit or a voucher "can take 2-14 days to
 * confirm" (https://docs.stripe.com/payment-links/url-parameters, checked
 * 2026-12-10), and in live mode Stripe retries a failed delivery for up to
 * three days (https://docs.stripe.com/webhooks, checked 2026-12-10, see
 * `docs/stripe-notes.md`), so a first invoice can arrive up to 17 days
 * after its checkout, for example while the server was down. Four days of
 * margin make 21. A link past it belongs to an invoice that never came, and
 * holds an account id and a visitor id the tool would never use.
 */
export const STRIPE_LINK_MAX_AGE_MS = 21 * DAY;

/**
 * How long a site keeps the payment intent of a one-off payment it counted
 * as another site's or as untagged (#265), 400 days, so a refund of it on a
 * shared account is counted and never waits. Stripe's refund pages name no
 * limit on how late a refund can be made
 * (https://docs.stripe.com/refunds, read 2026-12-11). **Assumption.** A
 * refund more than a year after its payment is rare. One that comes later
 * waits as a held refund with the reason `no_payment`, where an operator
 * sees it, and is never stored against the wrong site.
 */
export const STRIPE_OTHER_PAYMENT_MAX_AGE_MS = 400 * DAY;

export interface StripeLinkJobDeps {
	links: {
		deleteSubscriptionCheckoutsBefore(before: Date): Promise<number>;
		deleteOtherPaymentsBefore(before: Date): Promise<number>;
	};
}

/**
 * The expiry of Stripe subscription links (review of #264). A delete of old
 * rows, so two runs at once do no harm. A link that its first payment used,
 * or that an invoice counted for another site or product, is deleted at
 * once by the webhook, and this catches the rest.
 */
export function stripeLinkJobs(deps: StripeLinkJobDeps): JobDefinition[] {
	return [
		{
			name: "old_stripe_links",
			summary:
				"Deletes what a Stripe subscription's checkout said when its first invoice has not come within 21 days, and the payments counted as another site's after 400 days.",
			everyMs: HOUR,
			run: async ({ now }) => {
				await deps.links.deleteSubscriptionCheckoutsBefore(
					new Date(now.getTime() - STRIPE_LINK_MAX_AGE_MS),
				);
				await deps.links.deleteOtherPaymentsBefore(
					new Date(now.getTime() - STRIPE_OTHER_PAYMENT_MAX_AGE_MS),
				);
			},
		},
	];
}

/**
 * The scheduled pass of late resolution (#24), hourly. Each run resolves
 * again, site by site, the rows not attributed that the site received
 * inside its settle window, and the rows of any age that have no state, in
 * batches of 200 rows with a transaction each. A run stops after 10,000 rows
 * and the next one goes on from there, so it finishes well within its lease.
 *
 * Safe to run twice, also at the same time. Each batch locks its rows with
 * `skip locked`, so two runs never resolve one row together and never wait
 * on each other's rows, and a row is written only when its result changes,
 * so a second run over the same rows writes nothing. A batch waits at most 2
 * seconds for a customer's lock and 10 seconds for a statement, and then
 * fails, and the job is retried.
 */
export function lateResolutionJob(
	pass: Pick<LateResolution, "settle">,
): JobDefinition {
	return {
		name: "late_resolution",
		summary:
			"Resolves again the money that is not attributed and that each site received inside its settle window, and gives a state to money stored before states existed.",
		everyMs: HOUR,
		run: async ({ now }) => {
			await pass.settle({ now });
		},
	};
}

export function searchJob(
	ctx: import("../store/pg-search-console.js").Context,
): JobDefinition {
	return {
		name: "search_sync",
		summary:
			"Refreshes bounded Search Console data, one authorized Pacific day per turn.",
		everyMs: 30000,
		run: async () => tick(ctx),
	};
}
export function digestJob(
	digest: import("../email/digest.js").RunDigest,
): JobDefinition {
	return {
		name: "weekly_digest",
		summary:
			"Queues weekly reports for recipients whose delivery day has started.",
		everyMs: 3600000,
		run: async ({ now }) => {
			await digest("scheduled", now);
		},
	};
}
export function emailJob(outbox: { run(): Promise<void> }): JobDefinition {
	return {
		name: "email_outbox",
		summary:
			"Checks delivery limits and attempts due email, with alerts first.",
		everyMs: 30000,
		run: () => outbox.run(),
	};
}
export function saleNotificationsJob(sales: {
	run(): Promise<void>;
}): JobDefinition {
	return {
		name: "sale_notifications",
		summary:
			"Prepares individual sale emails and summaries for approved recipients.",
		everyMs: 30000,
		run: () => sales.run(),
	};
}

export function silenceJob(
	pool: import("pg").Pool,
	email: import("../email/setup.js").PgEmailSetup,
): JobDefinition {
	return {
		name: "silence_alerts",
		summary: "Checks site activity and queues silence and recovery alerts.",
		everyMs: 5 * 60000,
		run: ({ now }) => checkSilence(pool, email, now),
	};
}
