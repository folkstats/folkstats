import type { Identifier } from "./identify.js";
import type {
	NewRevenueEvent,
	RevenueStore,
	RevenueWrite,
} from "./store/revenue-store.js";
import type { Site } from "./store/site-store.js";

/**
 * The one write of money (#14, #18, #36). `POST /v1/revenue` and the Stripe
 * webhook both call it, so money from a site's backend and money from
 * Stripe are attributed and linked by the same rules and cannot drift
 * apart.
 *
 * 1. The row is recorded with the site's lookback window, which decides the
 *    last touch (#18).
 * 2. When the money names a user and its checkout ids named a stored
 *    session, that session is linked to the user (#18, rule 3, "Both").
 *    Live money only, and only a session that started inside the lookback
 *    window before the server received the money, whatever `occurred_at`
 *    says, so a backdated payment never links an old session. Test money
 *    leaves no identity state behind. Never for a conflict. A link lost to a
 *    failure after the write is made by the sender's retry, which links
 *    again and changes nothing else.
 */

export interface RevenueWriteDeps {
	polar?: import("./store/revenue-store.js").PolarProof;
	store: RevenueStore;
	/** Links the checkout session of a paid user (#18). */
	identifier: Pick<Identifier, "fromPayment">;
}

export async function writeRevenue(
	deps: RevenueWriteDeps,
	site: Site,
	event: NewRevenueEvent,
): Promise<RevenueWrite | { outcome: "disabled" }> {
	// The mode is fixed at creation. Replays and retries must take the
	// same guard before recording anything or resolving a session.
	if (site.settings.analytics_mode !== "extended")
		return { outcome: "disabled" };
	const lookbackDays = site.settings.attribution_lookback_days;
	const written = await deps.store.record(event, {
		lookbackDays,
		...(deps.polar ? { polar: deps.polar } : {}),
	});
	if (written.outcome === "conflict") return written;
	if (
		event.livemode &&
		event.userId !== null &&
		written.checkout !== null &&
		mayLink(written.checkout.startedAt, event.receivedAt, lookbackDays)
	) {
		await deps.identifier.fromPayment({
			session: {
				id: written.checkout.id,
				siteId: site.id,
				visitorId: written.checkout.visitorId,
				lastActivityAt: written.checkout.lastActivityAt,
			},
			userId: event.userId,
			at: event.receivedAt,
		});
	}
	return written;
}

/**
 * Whether a checkout session may be linked to the user of money received at
 * `receivedAt`. It must have started inside the site's lookback window
 * before that, measured on the server's own clock (#18).
 */
export function mayLink(
	startedAt: Date,
	receivedAt: Date,
	lookbackDays: number,
): boolean {
	const from = receivedAt.getTime() - lookbackDays * 86_400_000;
	return (
		startedAt.getTime() >= from && startedAt.getTime() <= receivedAt.getTime()
	);
}
