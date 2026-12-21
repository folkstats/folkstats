import type {
	AttributionBasis,
	AttributionState,
	RevenueType,
} from "@folkstats/core";
import type { HoldReason } from "../refund-scale.js";
import type { Channel } from "../sources/channels.js";

/**
 * Every write and read of the revenue rows (#14, migration 0020) goes through
 * this interface. A row is one movement of money and is unique on its site,
 * provider, livemode, money object and kind of movement.
 */

export interface NewRevenueEvent {
	siteId: string;
	provider: string;
	providerObjectId: string;
	type: RevenueType;
	/** The payment a refund, a dispute or a reversal is about. Null otherwise. */
	paymentObjectId: string | null;
	occurredAt: Date;
	receivedAt: Date;
	amountMinor: number;
	/**
	 * The amount with its tax (#265). For a payment or a renewal the total the
	 * customer paid, which its scaled refunds are scaled by. For a refund, a
	 * dispute or a reversal the amount as the provider sent it. Left out or
	 * null when the sender did not say.
	 */
	amountWithTaxMinor?: number | null;
	/**
	 * True for a refund whose amount without tax is scaled from
	 * `amountWithTaxMinor` by its payment's figures (#265, D2 option B). Only
	 * the Stripe webhook sets it. `amountMinor` is then ignored, the row is
	 * held until the payment's figures are known, and its amount is worked
	 * out by `scaleRefunds` with the payment's other scaled refunds.
	 */
	scaled?: boolean;
	/** Internal to Stripe. Write a matching reversal in the same transaction (#338). */
	reverseRefund?: boolean;
	currency: string;
	settledAmountMinor: number | null;
	settledCurrency: string | null;
	livemode: boolean;
	customerRef: string | null;
	subscriptionRef: string | null;
	productRef: string | null;
	userId: string | null;
	/**
	 * The checkout's visitor id and session id as the sender named them
	 * (#18), checked against the stored sessions before they count. Left out
	 * or null when the sender named none.
	 */
	explicitIds?: ExplicitIds | null;
	/**
	 * Ids to hold aside and not resolve on (#277). Only the Stripe webhook
	 * sets them, on a subscription's first invoice that waits for its
	 * checkout. When they name a stored session of the site, as explicit ids
	 * are checked, the row holds that session in `held_session_id`, which no
	 * rule reads, until the checkout's fill or the end of the hold
	 * (`CHECKOUT_HOLD_MS`) moves it into `session_id`. Ignored on a repeat
	 * and when `explicitIds` named a session.
	 */
	heldIds?: ExplicitIds | null;
}

/**
 * How long a first invoice holds its own checkout session aside for a
 * checkout that may still come (#277), from when the server received it.
 * Stripe retries a failed delivery for up to three days in live mode
 * (`docs/stripe-notes.md`, read 2026-12-10), and one day is margin. Decided
 * on the agent's recommendation on 2026-12-11, the owner can overrule.
 */
export const CHECKOUT_HOLD_MS = 4 * 24 * 60 * 60_000;

/** One touch, with its labels copied from the session at that moment. */
export interface Touch {
	channel: Channel;
	/** Text a visitor's link or browser wrote. */
	source: string | null;
	campaign: string | null;
	landingPage: string | null;
	/** Null for a last touch that fell back to Direct with no session. */
	sessionId: string | null;
}

/** A checkout session the explicit ids named, as stored. */
export interface CheckoutSession {
	id: string;
	visitorId: Buffer;
	/** When the session started, for the window of a link (#18). */
	startedAt: Date;
	lastActivityAt: Date;
}

/** The ids of a checkout's session, as the server made them for the page. */
export interface ExplicitIds {
	/** 32 lower case hex characters. */
	visitorId: string;
	/** A UUID in lower case. */
	sessionId: string;
}

/**
 * What money was resolved to (#18). A row that is `attributed` is fixed. A
 * row in one of the three kinds of unexplained money is resolved again on a
 * link, on the scheduled pass and on the recompute (#24), and a row with no
 * basis also when a repeat brings an account, a customer or the ids.
 */
export interface Attribution {
	state: AttributionState;
	basis: AttributionBasis | null;
	firstTouch: Touch | null;
	lastTouch: Touch | null;
}

export interface RevenueRow
	extends Omit<NewRevenueEvent, "scaled" | "reverseRefund"> {
	id: string;
	/** Null when the sender did not say, and for rows stored before #265. */
	amountWithTaxMinor: number | null;
	/** True when `amountMinor` was scaled from the amount with tax (#265). */
	amountScaled: boolean;
	/** True when the scaled amount is an estimate, see `scaleRefunds`. */
	amountEstimated: boolean;
	/** The checkout session the explicit ids named, when they counted. */
	sessionId: string | null;
	/** Null for a row stored before attribution existed (#18). */
	attribution: Attribution | null;
	/**
	 * For a refund, a dispute or a reversal, whether its payment is stored, in
	 * the same site, provider and livemode. Worked out when the row is read, so
	 * it turns true as soon as the payment arrives. Null for a payment or a
	 * renewal.
	 */
	paymentKnown: boolean | null;
}

/**
 * What a write did. `stored` wrote the row. `duplicate` found the money
 * object holding everything the event says, and wrote nothing. `updated`
 * found it and filled fields it lacked (see `decideRepeat`). `conflict` found
 * it saying something else, and wrote nothing, so a sender's mistake is loud
 * and never counted twice.
 */
export type RevenueWriteOutcome =
	| "stored"
	| "duplicate"
	| "updated"
	| "conflict"
	| "held";

export interface RevenueWrite {
	outcome: RevenueWriteOutcome;
	/**
	 * As on a read row: null for a payment or a renewal. `held` is a scaled
	 * refund kept aside until its payment's figures are known (#265), and its
	 * payment may be stored all the same, with no figures or another
	 * currency.
	 */
	paymentKnown: boolean | null;
	/**
	 * The row's attribution after the write (#18). Null for a conflict, and
	 * for a duplicate of a row stored before attribution existed.
	 */
	attribution: Attribution | null;
	/**
	 * The checkout session the event's explicit ids named, when they counted,
	 * so the route can link it to the event's user. Null otherwise.
	 */
	checkout: CheckoutSession | null;
	/**
	 * Refunds held for their payment (#265) that left the wait in this write
	 * because a row of the same refund was stored through another door, such
	 * as `POST /v1/revenue`. That row carries the money. Counted by the caller
	 * as `revenue_held_refund_stored`, so the wait never ends in silence.
	 * Zero or left out otherwise.
	 */
	heldStored?: number;
}

export interface PolarProof {
	revision: string;
	scope: import("@folkstats/core").PolarSettings;
	tagged: boolean;
}
export interface RecordOptions {
	/** Verified adapter proof. Never supplied by a generic API request. */
	polar?: PolarProof;
	/** The site's lookback window of last touch in days. 30 when left out. */
	lookbackDays?: number;
}

export interface RevenueListOptions {
	/** True for live money, false for test money. Live when left out. */
	livemode?: boolean;
}

/** How many scaled refunds of a site and mode wait for one reason (#265). */
export interface HeldCount {
	reason: HoldReason;
	rows: number;
	/** When the server received the oldest of them, so a wait is seen to age. */
	oldestReceivedAt: Date;
}

export interface PaymentKey {
	siteId: string;
	provider: string;
	livemode: boolean;
	paymentObjectId: string;
}

export interface RevenueStore {
	configureObjections?(hash: import("./pg-objections.js").ActorHasher): void;
	/** A direct payment wins over a link. Null for several invoices (#336). */
	paymentTarget(key: PaymentKey): Promise<string | null>;
	/** Link an intent and reconsider scaled movements. Return the number
	 * that left the wait because their money was already stored. */
	linkPayment(
		key: PaymentKey & {
			invoice: string;
			receivedAt: Date;
			lookbackDays: number;
		},
	): Promise<number>;
	/**
	 * Writes one row, and the customer row it names, in one transaction, or
	 * fills a stored row of the same money object (see `decideRepeat`). A
	 * customer's `first_seen_at` becomes the earliest time of its money.
	 */
	record(
		event: NewRevenueEvent,
		options?: RecordOptions,
	): Promise<RevenueWrite>;
	/** The rows of one site in one mode, oldest first. Live money unless asked. */
	list(siteId: string, options?: RevenueListOptions): Promise<RevenueRow[]>;
	/**
	 * The stored first payment of a subscription (#264), the row of type
	 * `payment` with that `subscription_ref` in one site, provider and mode,
	 * or null. The Stripe webhook sends it again with what the subscription's
	 * checkout said, through `record`, so the repeat fills what it lacks.
	 */
	findSubscriptionPayment(
		siteId: string,
		provider: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<RevenueRow | null>;
	/**
	 * The scaled refunds of a site and mode that wait for their payment's
	 * figures (#265), by reason, a reason with none left out. The reason is
	 * worked out from the stored rows as it is read.
	 */
	countHeld(siteId: string, livemode: boolean): Promise<HeldCount[]>;
	/**
	 * Whether the payment or renewal of this id is stored for the site, in
	 * the provider and mode (#265). A payment the site stores is its own,
	 * whatever the Stripe webhook counted about it before.
	 */
	paymentStored(input: {
		siteId: string;
		provider: string;
		livemode: boolean;
		paymentObjectId: string;
	}): Promise<boolean>;
	/**
	 * Deletes the scaled refunds waiting for one payment, or for one refund of
	 * it when `providerObjectId` is given, and gives how many (#265). Only
	 * those of the `types` given when they are given, so a checkout counts a
	 * dropped dispute apart from a dropped refund (#337). A refund and
	 * its reversal count once here, as one snapshot produced both (#338). For a payment the
	 * site counted as another site's. Never touches a stored row.
	 */
	dropHeld(input: {
		siteId: string;
		provider: string;
		livemode: boolean;
		paymentObjectId: string;
		providerObjectId?: string;
		types?: readonly RevenueRow["type"][];
	}): Promise<number>;
}

/** What one late resolution looked at and changed (#24). Counts, never rows. */
export interface ResolveCounts {
	/** Rows that were not attributed and were resolved again. */
	examined: number;
	/** Of those, rows whose state, basis or touches changed. */
	changed: number;
}

/** Where a pass over one site stopped, to go on from in its next batch. */
export interface SettleCursor {
	receivedAt: Date;
	id: string;
}

/** How many rows of a site and mode one state holds (#24). */
export interface StateCount {
	state: AttributionState;
	rows: number;
}

/**
 * Late resolution (#24). Each call resolves again rows that are not
 * `attributed`, never a row that is, and writes a row only when its state,
 * basis or touches change. Rows are locked first, in id order, and then the
 * customer, as a write locks them, so no call waits for a revenue row while
 * it holds a customer.
 */
export interface LateResolutionStore {
	/**
	 * After a link of `sessionId` to `userId`, the site's rows that are not
	 * attributed and name the user or the session, the other rows of the
	 * customers they name and the refunds of their payments. One transaction.
	 * At most `LINK_ROW_LIMIT` rows.
	 */
	afterLink(input: {
		siteId: string;
		userId: string;
		sessionId: string;
		lookbackDays: number;
		at: Date;
	}): Promise<ResolveCounts>;
	/**
	 * One batch of the scheduled pass over one site, in its own transaction.
	 * `window` takes the rows received at or after `since`, `no_state` the
	 * rows of any age that have no state (stored before migration 0023), and
	 * `held` the rows whose hold of a checkout session ended, received
	 * `CHECKOUT_HOLD_MS` or more before `at` (#277). Rows another transaction
	 * holds are skipped. `next` is null when the batch was the last.
	 */
	settleBatch(input: {
		siteId: string;
		part: "window" | "no_state" | "held";
		since: Date;
		after: SettleCursor | null;
		batchSize: number;
		lookbackDays: number;
		at: Date;
	}): Promise<ResolveCounts & { next: SettleCursor | null }>;
	/**
	 * Every row of the site that is not attributed, live and test, in one
	 * transaction, which commits only when `apply` is true. So the counts of
	 * a run without it are the counts of a run with it, unless the rows
	 * change in between. Throws `RecomputeTooLong` past `deadlineMs`, and
	 * then nothing is written.
	 */
	recompute(input: {
		siteId: string;
		apply: boolean;
		lookbackDays: number;
		at: Date;
		deadlineMs: number;
	}): Promise<ResolveCounts>;
	/** The rows of each state, a row with no state counted as `unattributed`. */
	countStates(siteId: string, livemode: boolean): Promise<StateCount[]>;
}

/** A recompute that ran past its deadline. Nothing was written. */
export class RecomputeTooLong extends Error {
	override name = "RecomputeTooLong";
	constructor() {
		super("The recompute ran past its deadline and wrote nothing.");
	}
}

type Money = Pick<
	NewRevenueEvent,
	"type" | "amountMinor" | "currency" | "paymentObjectId"
> & { scaled?: boolean; amountScaled?: boolean };

/**
 * Whether two writes of one money object say the same about the money
 * itself. A scaled refund's own amount is worked out from its payment and
 * may move (#265), so for one the amount with tax is compared instead, by
 * `decideRepeat`, and a scaled refund never matches one that is not.
 */
export function sameMoney(a: Money, b: Money): boolean {
	const scaledA = a.scaled === true || a.amountScaled === true;
	const scaledB = b.scaled === true || b.amountScaled === true;
	return (
		scaledA === scaledB &&
		a.type === b.type &&
		(scaledA || a.amountMinor === b.amountMinor) &&
		a.currency === b.currency &&
		a.paymentObjectId === b.paymentObjectId
	);
}

/** The fields a repeat may fill when the stored row lacks them. */
export type RevenueFill = Partial<
	Pick<
		NewRevenueEvent,
		| "amountWithTaxMinor"
		| "settledAmountMinor"
		| "settledCurrency"
		| "customerRef"
		| "subscriptionRef"
		| "productRef"
		| "userId"
	> & { sessionId: string | null }
>;

/**
 * What a repeat is decided on: the event, with the checkout session its ids
 * named when they counted (#18).
 */
export type RepeatInput = NewRevenueEvent & {
	sessionId?: string | null;
	amountScaled?: boolean;
};

export type RepeatDecision =
	| { kind: "conflict" }
	| { kind: "duplicate" }
	| { kind: "updated"; fill: RevenueFill };

/**
 * What a repeat of a stored money object does (review of #14). A repeat may
 * add what the stored row lacks, and never changes what it holds.
 *
 * - The type, the amount, the currency and the payment must be the same, or it
 *   is a conflict. For a scaled refund (#265) the amount with tax is its
 *   amount, because the amount without tax is worked out from its payment.
 * - The amount with tax is filled when the row lacks it, which gives a
 *   payment stored without it its figures (#265). Another value is a
 *   conflict.
 * - The settled amount and currency are one pair. A stored pair is kept, and a
 *   repeat with another pair is a conflict. A row with no pair takes the
 *   repeat's.
 * - `user_id`, `customer_ref` and `subscription_ref` say who paid and for what.
 *   Each is filled when the row lacks it, and another value is a conflict.
 *   So is the checkout session the explicit ids named, when they count (#18).
 * - `product_ref` is filled when the row lacks it. Another value keeps the
 *   stored one and is no conflict, because an invoice can carry several
 *   prices and two events may name different ones.
 * - `occurred_at` is never changed. Two events about one object may carry
 *   different times, and the first one stored stays.
 */
export function decideRepeat(
	stored: RepeatInput,
	event: RepeatInput,
): RepeatDecision {
	if (!sameMoney(stored, event)) return { kind: "conflict" };
	// A different creation time would split a pair across reporting periods.
	if (
		event.reverseRefund &&
		stored.occurredAt.getTime() !== event.occurredAt.getTime()
	)
		return { kind: "conflict" };
	const fill: RevenueFill = {};
	const withTax = event.amountWithTaxMinor ?? null;
	const storedWithTax = stored.amountWithTaxMinor ?? null;
	if (withTax !== null) {
		if (storedWithTax === null) fill.amountWithTaxMinor = withTax;
		else if (storedWithTax !== withTax) return { kind: "conflict" };
	} else if (event.scaled === true) {
		// A scaled refund always carries its amount with tax.
		return { kind: "conflict" };
	}
	if (event.settledAmountMinor !== null && event.settledCurrency !== null) {
		if (stored.settledAmountMinor === null) {
			fill.settledAmountMinor = event.settledAmountMinor;
			fill.settledCurrency = event.settledCurrency;
		} else if (
			stored.settledAmountMinor !== event.settledAmountMinor ||
			stored.settledCurrency !== event.settledCurrency
		) {
			return { kind: "conflict" };
		}
	}
	for (const key of ["userId", "customerRef", "subscriptionRef"] as const) {
		const value = event[key];
		if (value === null) continue;
		if (stored[key] === null) fill[key] = value;
		else if (stored[key] !== value) return { kind: "conflict" };
	}
	// The checkout session (#18) says who paid, as the user id does.
	const session = event.sessionId ?? null;
	if (session !== null) {
		const held = stored.sessionId ?? null;
		if (held === null) fill.sessionId = session;
		else if (held !== session) return { kind: "conflict" };
	}
	if (event.productRef !== null && stored.productRef === null) {
		fill.productRef = event.productRef;
	}
	return Object.keys(fill).length === 0
		? { kind: "duplicate" }
		: { kind: "updated", fill };
}
