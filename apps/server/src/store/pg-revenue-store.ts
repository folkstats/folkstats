import {
	ATTRIBUTION_STATES,
	type AttributionBasis,
	type AttributionState,
	DEFAULT_ATTRIBUTION_LOOKBACK_DAYS,
	revenueMovement,
} from "@folkstats/core";
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import type pg from "pg";
import {
	HOLD_REASONS,
	type HoldReason,
	holdReason,
	type ScaledType,
	scaleKey,
	scaleRefunds,
} from "../refund-scale.js";
import type { Channel } from "../sources/channels.js";
import {
	anySessionCounts,
	collectingSince,
	findCheckoutSession,
	findHeldSession,
	sessionFacts,
	touchesOf,
} from "./pg-attribution.js";
import { changeSessionKind } from "./pg-identity.js";
import { type ActorHasher, blocked, guardWrites } from "./pg-objections.js";
import {
	checkPolarParent,
	claimPolar,
	guardPolar,
	hasPolarReceipt,
	PolarRefusal,
} from "./pg-polar.js";
import {
	type Attribution,
	CHECKOUT_HOLD_MS,
	type CheckoutSession,
	decideRepeat,
	type HeldCount,
	type LateResolutionStore,
	type NewRevenueEvent,
	type PaymentKey,
	type PolarProof,
	RecomputeTooLong,
	type RecordOptions,
	type ResolveCounts,
	type RevenueListOptions,
	type RevenueRow,
	type RevenueStore,
	type RevenueWrite,
	type SettleCursor,
	type StateCount,
	type Touch,
} from "./revenue-store.js";

/**
 * The revenue rows in Postgres (#14, migration 0020). A row and the customer
 * it names are written in one transaction. The unique constraint
 * `revenue_events_money_object` is what keeps money from counting twice. The
 * insert skips a row it would break, and a repeat is decided by
 * `decideRepeat` against the stored row, which is locked while it is.
 *
 * Attribution (#18, migration 0023) is decided in the same transaction, so a
 * row and its customer never disagree. See `resolve` for the rules.
 *
 * Late resolution (#24, migration 0029) runs the same rules again on rows
 * that are not attributed, on a link, on the scheduled pass and on the
 * recompute. See `again`.
 *
 * A Stripe first invoice that waits for its checkout holds the session its
 * own ids name in `held_session_id` (#277, migration 0032), which no rule
 * reads. The checkout's fill or the pass's `held` part moves it into
 * `session_id`. See `write` and `endHolds`.
 *
 * A Stripe refund is scaled by its payment's figures (#265, migration
 * 0034, D2 option B). It waits in `revenue_held_refunds` until its payment
 * is stored with its total with tax in its currency, and the refunds of a
 * payment are worked out again together whenever one of them is stored. See
 * `holdIfWaiting`, `release` and `rescale`.
 */

/** The snapshot columns, as both tables hold them. */
interface SnapshotColumns {
	attribution_state: AttributionState | null;
	attribution_basis: AttributionBasis | null;
	first_channel: Channel | null;
	first_source: string | null;
	first_campaign: string | null;
	first_landing_page: string | null;
	first_session_id: string | null;
	last_channel: Channel | null;
	last_source: string | null;
	last_campaign: string | null;
	last_landing_page: string | null;
	last_session_id: string | null;
}

interface Row extends SnapshotColumns {
	actor_unlinked: boolean;
	linked_payment_ref: string | null;
	id: string;
	site_id: string;
	provider: string;
	provider_object_id: string;
	type: RevenueRow["type"];
	payment_object_id: string | null;
	occurred_at: Date;
	received_at: Date;
	amount_minor: string;
	amount_with_tax_minor: string | null;
	amount_scaled: boolean;
	amount_estimated: boolean;
	currency: string;
	settled_amount_minor: string | null;
	settled_currency: string | null;
	livemode: boolean;
	customer_ref: string | null;
	subscription_ref: string | null;
	product_ref: string | null;
	user_id: string | null;
	session_id: string | null;
	/** The session a first invoice holds aside (#277), read by no rule. */
	held_session_id: string | null;
	payment_known: boolean | null;
}

/** Whether the payment a row names is stored, in its site, provider and mode. */
const PAYMENT_KNOWN = sql`
	case when r.payment_object_id is null then null else exists (
		select 1 from revenue_events p
		where p.site_id = r.site_id
			and p.provider = r.provider
			and p.livemode = r.livemode
			and p.movement = 'payment'
			and p.provider_object_id = r.payment_object_id
	) end`;

const SNAPSHOT_COLUMNS = sql`attribution_state, attribution_basis,
	first_channel, first_source, first_campaign, first_landing_page, first_session_id,
	last_channel, last_source, last_campaign, last_landing_page, last_session_id`;

/** A bigint as Postgres returns it, which the schema holds to a safe integer. */
const whole = (value: string): number => Number(value);

function touchOf(
	channel: Channel | null,
	source: string | null,
	campaign: string | null,
	landingPage: string | null,
	sessionId: string | null,
): Touch | null {
	return channel === null
		? null
		: { channel, source, campaign, landingPage, sessionId };
}

/** The attribution the snapshot columns hold, or null when there is none. */
function attributionOf(row: SnapshotColumns): Attribution | null {
	if (row.attribution_state === null) return null;
	return {
		state: row.attribution_state,
		basis: row.attribution_basis,
		firstTouch: touchOf(
			row.first_channel,
			row.first_source,
			row.first_campaign,
			row.first_landing_page,
			row.first_session_id,
		),
		lastTouch: touchOf(
			row.last_channel,
			row.last_source,
			row.last_campaign,
			row.last_landing_page,
			row.last_session_id,
		),
	};
}

/** The `set` list that writes an attribution, with the time it was taken. */
function snapshotSet(attribution: Attribution, at: Date) {
	const first = attribution.firstTouch;
	const last = attribution.lastTouch;
	return sql`attribution_state = ${attribution.state},
		attribution_basis = ${attribution.basis},
		attributed_at = ${at},
		first_channel = ${first?.channel ?? null},
		first_source = ${first?.source ?? null},
		first_campaign = ${first?.campaign ?? null},
		first_landing_page = ${first?.landingPage ?? null},
		first_session_id = ${first?.sessionId ?? null}::uuid,
		last_channel = ${last?.channel ?? null},
		last_source = ${last?.source ?? null},
		last_campaign = ${last?.campaign ?? null},
		last_landing_page = ${last?.landingPage ?? null},
		last_session_id = ${last?.sessionId ?? null}::uuid`;
}

/** A copy of another row's snapshot, under the basis that says where from. */
function inherited(from: Attribution, basis: AttributionBasis): Attribution {
	return { ...from, basis };
}

const sameTouch = (a: Touch | null, b: Touch | null): boolean =>
	a === null || b === null
		? a === b
		: a.channel === b.channel &&
			a.source === b.source &&
			a.campaign === b.campaign &&
			a.landingPage === b.landingPage &&
			a.sessionId === b.sessionId;

/** Whether a second resolve gave the stored state, basis and touches back. */
function sameAttribution(a: Attribution, b: Attribution): boolean {
	return (
		a.state === b.state &&
		a.basis === b.basis &&
		sameTouch(a.firstTouch, b.firstTouch) &&
		sameTouch(a.lastTouch, b.lastTouch)
	);
}

/** A stored row as late resolution reads and locks it. */
type HeldRow = Omit<Row, "payment_known">;

/**
 * The order rows of one late resolution are resolved in, so what a row
 * copies is resolved before it. Payments and renewals that name a user or a
 * checkout session first, since only they can give a customer its snapshot.
 * Then the other payments and renewals, which copy from the customer. Then
 * refunds, disputes and reversals, which copy from the payment. Each by when
 * the money moved, so a customer's earliest money goes first.
 */
function phaseOf(row: HeldRow): number {
	if (row.payment_object_id !== null) return 2;
	return row.user_id === null && row.session_id === null ? 1 : 0;
}

function dependencyOrder(a: HeldRow, b: HeldRow): number {
	return (
		phaseOf(a) - phaseOf(b) ||
		a.occurred_at.getTime() - b.occurred_at.getTime() ||
		(a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
	);
}

/** The most sweeps of one late resolution over its rows. */
const MAX_SWEEPS = 3;

/** A held row as `decide` reads it, with `at` as the time a snapshot is taken. */
function resolvableOf(held: HeldRow, at: Date): Resolvable {
	return {
		id: held.id,
		providerObjectId: held.provider_object_id,
		siteId: held.site_id,
		provider: held.provider,
		livemode: held.livemode,
		type: held.type,
		paymentObjectId: held.payment_object_id,
		occurredAt: held.occurred_at,
		// The time the new snapshot is taken, which `offer` and the write
		// record. The row's own `received_at` is not changed.
		receivedAt: at,
		customerRef: held.customer_ref,
		userId: held.user_id,
		sessionId: held.session_id,
	};
}

/** Thrown inside a recompute that does not apply, to roll it back with its counts. */
class DryRun extends Error {
	constructor(readonly counts: ResolveCounts) {
		super("A recompute without confirm writes nothing.");
	}
}

/** The most rows one link resolves again. The pass takes the rest. */
export const LINK_ROW_LIMIT = 500;
/** How long late resolution waits for a customer's or a row's lock. */
const LATE_LOCK_TIMEOUT_MS = 2_000;
/** How long one statement of late resolution may run. */
const LATE_STATEMENT_TIMEOUT_MS = 10_000;
/**
 * The whole of a link's late resolution, so an identify waits for it at most
 * this long, its wait for a connection aside.
 */
export const LINK_DEADLINE_MS = 3_000;
/** The whole of one batch of the pass. */
export const BATCH_DEADLINE_MS = 30_000;

/** Postgres stopped a statement, or ended a transaction, at its time limit. */
const TIME_LIMIT_CODES = new Set(["57014", "25P04"]);
/** Postgres stopped a wait for a lock at its time limit. */
const LOCK_TIMEOUT = "55P03";

/**
 * Bounds one transaction of late resolution by a deadline. The transaction
 * may not run past it (`transaction_timeout`, which ends it between two
 * statements too), no statement may run past it or past 10 seconds, and no
 * wait for a lock past it or past 2 seconds. So the call ends by its deadline
 * whatever it waits for, and nothing it wrote stays.
 */
async function bound(trx: Trx, deadlineMs: number): Promise<number> {
	const lockMs = Math.min(LATE_LOCK_TIMEOUT_MS, deadlineMs);
	await sql`select
		set_config('lock_timeout', ${String(lockMs)}::text, true),
		set_config('statement_timeout', ${String(Math.min(LATE_STATEMENT_TIMEOUT_MS, deadlineMs))}::text, true),
		set_config('transaction_timeout', ${String(deadlineMs)}::text, true)`.execute(
		trx,
	);
	return lockMs;
}

/**
 * Whether a failure was the deadline of `bound`: a time limit of Postgres,
 * a wait for a lock that the deadline had cut short, or any failure once the
 * deadline passed, as a transaction the server ended fails its next statement
 * with a plain error that has no code.
 */
function pastDeadline(
	error: unknown,
	elapsedMs: number,
	deadlineMs: number,
	lockMs: number,
): boolean {
	if (elapsedMs >= deadlineMs) return true;
	const code = (error as { code?: unknown } | null)?.code;
	if (typeof code !== "string") return false;
	if (TIME_LIMIT_CODES.has(code)) return true;
	return code === LOCK_TIMEOUT && lockMs < LATE_LOCK_TIMEOUT_MS;
}

function fromRow(row: Row): RevenueRow {
	return {
		id: row.id,
		siteId: row.site_id,
		provider: row.provider,
		providerObjectId: row.provider_object_id,
		type: row.type,
		paymentObjectId: row.payment_object_id,
		occurredAt: row.occurred_at,
		receivedAt: row.received_at,
		amountMinor: whole(row.amount_minor),
		amountWithTaxMinor:
			row.amount_with_tax_minor === null
				? null
				: whole(row.amount_with_tax_minor),
		amountScaled: row.amount_scaled,
		amountEstimated: row.amount_estimated,
		currency: row.currency,
		settledAmountMinor:
			row.settled_amount_minor === null
				? null
				: whole(row.settled_amount_minor),
		settledCurrency: row.settled_currency,
		livemode: row.livemode,
		customerRef: row.customer_ref,
		subscriptionRef: row.subscription_ref,
		productRef: row.product_ref,
		userId: row.user_id,
		sessionId: row.session_id,
		attribution: attributionOf(row),
		paymentKnown: row.payment_known,
	};
}

/** A first post found the object stored by another at the same moment. */
class Raced extends Error {
	constructor() {
		super("Another write stored the money object first.");
	}
}

/** Thrown inside the transaction to roll it back, with what to answer. */
class WroteNothing extends Error {
	constructor(readonly result: RevenueWrite) {
		super("The revenue event was not stored.");
	}
}

type Trx = Transaction<Record<string, never>>;

/** A row of `revenue_held_refunds` (#265). */
interface HeldRefundRow {
	site_id: string;
	provider: string;
	livemode: boolean;
	provider_object_id: string;
	type: RevenueRow["type"];
	payment_object_id: string;
	occurred_at: Date;
	received_at: Date;
	amount_with_tax_minor: string;
	currency: string;
}

/** The payment a scaled refund names, as `holdReason` and `rescale` read it. */
interface PaymentFiguresRow {
	amount_minor: string;
	amount_with_tax_minor: string | null;
	currency: string;
}

/**
 * Takes a lock on one payment for the rest of the transaction (#265). The
 * write of a payment and the write of a refund that names it take it first,
 * before any row, so a refund and its payment at once are decided one after
 * the other and never both miss each other. Either the refund sees the
 * payment, or the payment releases the refund. Two keys that share a hash only wait for
 * each other.
 */
async function lockPayment(
	trx: Trx,
	key: {
		siteId: string;
		provider: string;
		livemode: boolean;
		paymentObjectId: string;
	},
): Promise<void> {
	const text = JSON.stringify([
		key.siteId,
		key.provider,
		key.livemode,
		key.paymentObjectId,
	]);
	await sql`select pg_advisory_xact_lock(hashtextextended(${text}, 265))`.execute(
		trx,
	);
}

/** A manual resolution can name an invoice while Stripe retries the same
 * movement under an ambiguous intent. Payment locks alone cannot order
 * them. Lock its object after the payments and before the movement rows.
 * A dispute and its reversal share this lock, as do the refunds of #338. */
async function lockMovement(
	trx: Trx,
	key: Pick<PaymentKey, "siteId" | "provider" | "livemode">,
	id: string,
): Promise<void> {
	const text = JSON.stringify([key.siteId, key.provider, key.livemode, id]);
	await sql`select pg_advisory_xact_lock(hashtextextended(${text}, 338))`.execute(
		trx,
	);
}

/** Limit the lookup to the payment and its intents using the two
 * payment indexes. A second link or a direct payment can disqualify an
 * intent, so check the same target as the incoming refund. */
function heldFor(key: PaymentKey) {
	return sql`h.payment_object_id in (
        select ${key.paymentObjectId}::text
        union all
        select payment_ref from revenue_payment_links
        where site_id=${key.siteId} and provider=${key.provider}
          and livemode=${key.livemode} and invoice_ref=${key.paymentObjectId}
    ) and revenue_payment_target(h.site_id,h.provider,h.livemode,h.payment_object_id)=${key.paymentObjectId}`;
}

/**
 * The payment locks keep new holds out. Manual resolutions naming a
 * different invoice can still remove holds. Lock each movement in a
 * fixed order before touching customers or rows, then release only the
 * survivors. An incoming direct payment will also take precedence over
 * a link, including any movements that used the link already.
 */
async function lockWaiting(
	trx: Trx,
	key: PaymentKey,
	previousInvoice?: string,
): Promise<boolean> {
	const candidates = await sql<{ id: string }>`
		select distinct provider_object_id collate "C" as id
		from revenue_held_refunds h
		where site_id=${key.siteId} and provider=${key.provider}
			and livemode=${key.livemode}
			and (payment_object_id=${key.paymentObjectId} or ${heldFor(key)})
		${
			previousInvoice === undefined
				? sql``
				: sql`
			union
			select provider_object_id collate "C" as id from revenue_events
			where site_id=${key.siteId} and provider=${key.provider}
				and livemode=${key.livemode} and payment_object_id=${previousInvoice}
				and amount_scaled and linked_payment_ref=${key.paymentObjectId}
		`
		}
		order by id`.execute(trx);
	for (const { id } of candidates.rows) await lockMovement(trx, key, id);
	return candidates.rows.length > 0;
}

/** What `resolve` reads of a row. */
type Resolvable = Pick<
	RevenueRow,
	| "id"
	| "providerObjectId"
	| "siteId"
	| "provider"
	| "livemode"
	| "type"
	| "paymentObjectId"
	| "occurredAt"
	| "receivedAt"
	| "customerRef"
	| "userId"
	| "sessionId"
>;

/** Only live money counts. A checkout under a hold is not a session
 * until it is released. These are stored IDs, never unchecked input. */
function paidSessions(row: Resolvable, attribution: Attribution | null) {
	if (!row.livemode || row.paymentObjectId !== null) return [];
	return [
		row.sessionId,
		attribution?.firstTouch?.sessionId,
		attribution?.lastTouch?.sessionId,
	].filter((id): id is string => !!id);
}

/** Last, after all money and customer locks, in the same UUID order as
 * session upserts. A late payment wins even after scoring has closed. */
async function protectPaid(trx: Trx, site: string, ids: string[]) {
	for (const id of [...new Set(ids)].sort())
		await changeSessionKind(trx, site, id, "person");
}

export class PgRevenueStore implements RevenueStore, LateResolutionStore {
	private hash?: ActorHasher;
	configureObjections(hash: ActorHasher) {
		this.hash = hash;
	}
	private readonly db: Kysely<Record<string, never>>;

	constructor(pool: pg.Pool) {
		// The pool belongs to the caller. Kysely is not destroyed here.
		this.db = new Kysely<Record<string, never>>({
			dialect: new PostgresDialect({ pool }),
		});
	}

	async record(
		event: NewRevenueEvent,
		options: RecordOptions = {},
	): Promise<RevenueWrite> {
		const lookbackDays =
			options.lookbackDays ?? DEFAULT_ATTRIBUTION_LOOKBACK_DAYS;
		// A first post that loses a race with another first post of the same
		// object is rolled back and tried again, and then reads as a repeat.
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.write(event, lookbackDays, options.polar);
			} catch (error) {
				if (error instanceof WroteNothing) return error.result;
				if (error instanceof Raced && attempt < 3) continue;
				throw error;
			}
		}
	}

	async paymentTarget(key: PaymentKey): Promise<string | null> {
		return this.target(this.db, key);
	}

	private async target(
		db: Trx | Kysely<Record<string, never>>,
		key: PaymentKey,
	): Promise<string | null> {
		const { rows } = await sql<{
			target: string | null;
		}>`select revenue_payment_target(
        ${key.siteId},${key.provider},${key.livemode},${key.paymentObjectId}
    ) as target`.execute(db);
		return rows[0]?.target ?? null;
	}

	/** The refund, the link and a direct payment all lock the intent first.
	 * Only one existing invoice can have received its refunds. Lock that
	 * invoice before changing the target, so even an invoice arriving now
	 * finishes its release before we reconsider those rows (#336). */
	async linkPayment(
		key: PaymentKey & {
			invoice: string;
			receivedAt: Date;
			lookbackDays: number;
		},
	) {
		return this.db.transaction().execute(async (trx) => {
			await lockPayment(trx, key);
			const before = await this.target(trx, key);

			const invoice =
				before === null || before === key.paymentObjectId
					? key.invoice
					: before;
			await lockPayment(trx, { ...key, paymentObjectId: invoice });
			const added = await sql`insert into revenue_payment_links
            (site_id,provider,livemode,payment_ref,invoice_ref,received_at)
            values (${key.siteId},${key.provider},${key.livemode},${key.paymentObjectId},${key.invoice},${key.receivedAt})
            on conflict do nothing`.execute(trx);
			if (!added.numAffectedRows || before === null) return 0;
			const target = await this.target(trx, key);
			if (target === null) {
				// A manual resolution can name the second invoice, so it
				// shares neither payment lock with this rehold. Serialize
				// by movement before either half leaves revenue_events.
				await lockWaiting(trx, key, invoice);
				await this.rehold(trx, key, invoice);
			} else if (
				target === key.invoice &&
				(await lockWaiting(trx, { ...key, paymentObjectId: target }))
			) {
				const released = await this.release(trx, {
					...key,
					providerObjectId: target,
				});
				for (const row of released.stored)
					await this.resolve(trx, row, key.lookbackDays);
				return released.left;
			}
			return 0;
		});
	}

	/** A second link makes the choice ambiguous. A late one-off payment
	 * supersedes a link too. Move only scaled rows that took this exact
	 * link, preserving their original amount and identity, never manual rows. */
	private async rehold(trx: Trx, key: PaymentKey, invoice: string) {
		const moved = await sql`with removed as (
        delete from revenue_events
        where site_id=${key.siteId} and provider=${key.provider} and livemode=${key.livemode}
          and payment_object_id=${invoice} and amount_scaled and linked_payment_ref=${key.paymentObjectId}
        returning *
    ) insert into revenue_held_refunds
        (site_id,provider,livemode,provider_object_id,type,payment_object_id,occurred_at,received_at,amount_with_tax_minor,currency)
        select site_id,provider,livemode,provider_object_id,type,linked_payment_ref,occurred_at,received_at,amount_with_tax_minor,currency from removed`.execute(
			trx,
		);
		if (moved.numAffectedRows)
			await this.rescale(trx, { ...key, paymentObjectId: invoice });
	}

	/**
	 * One transaction. The row that holds the money object is read and locked
	 * first, so concurrent repeats of one object are decided one at a time. A
	 * duplicate or a conflict rolls the transaction back, so nothing an event
	 * that was not stored says reaches a row, the customer's included.
	 */
	private async write(
		event: NewRevenueEvent,
		lookbackDays: number,
		polar?: PolarProof,
	): Promise<RevenueWrite> {
		return await this.db.transaction().execute(async (trx) => {
			if (polar) await guardPolar(trx, event, polar);
			let target = event.paymentObjectId;
			let waiting = false;
			// A payment and the scaled refunds that name it lock the payment
			// first (#265), before any row.
			const paymentKey =
				event.paymentObjectId ??
				(revenueMovement(event.type) === "payment"
					? event.providerObjectId
					: null);
			if (paymentKey !== null) {
				const key = { ...event, paymentObjectId: paymentKey };
				await lockPayment(trx, key);
				if (event.scaled || revenueMovement(event.type) === "payment") {
					const linked = await this.target(trx, key);
					if (linked !== null && linked !== paymentKey) {
						await lockPayment(trx, { ...key, paymentObjectId: linked });
					}
					if (event.scaled) target = linked;
					else {
						const previous =
							linked !== null && linked !== paymentKey ? linked : undefined;
						waiting = await lockWaiting(trx, key, previous);
						if (previous !== undefined) await this.rehold(trx, key, previous);
					}
				}
			}
			if (event.paymentObjectId !== null)
				await lockMovement(trx, event, event.providerObjectId);
			// A manual movement cannot replace half of a waiting pair (#338).
			if (event.type === "refund" || event.type === "refund_reversed") {
				if (!event.scaled) {
					const pair = await sql`select 1 from revenue_held_refunds
						where site_id = ${event.siteId} and provider = ${event.provider}
							and livemode = ${event.livemode} and provider_object_id = ${event.providerObjectId}
							and type = 'refund_reversed'`.execute(trx);
					if (pair.rows.length > 0)
						throw new WroteNothing({
							outcome: "conflict",
							paymentKnown: await this.known(trx, event),
							attribution: null,
							checkout: null,
						});
				}
			}
			if (polar && event.type === "refund")
				await checkPolarParent(trx, event, polar);
			const result = await this.writeMovement(
				trx,
				event,
				lookbackDays,
				target,
				waiting,
				!!polar,
			);
			if (polar) await claimPolar(trx, event, polar);
			if (!event.reverseRefund) return result;
			// A duplicate refund may still need its reversal. Either conflict
			// rolls back the whole pair, including any rescaling or hold.
			return this.writeMovement(
				trx,
				{ ...event, type: "refund_reversed" },
				lookbackDays,
				target,
				waiting,
			);
		});
	}

	private async writeMovement(
		trx: Trx,
		event: NewRevenueEvent,
		lookbackDays: number,
		target: string | null,
		waiting: boolean,
		signedPolar = false,
	): Promise<RevenueWrite> {
		let objection = false;
		if (this.hash && (event.userId || event.explicitIds || event.heldIds)) {
			await guardWrites(trx);
			const ids = event.explicitIds ?? event.heldIds;
			objection =
				(
					await blocked(trx, this.hash, [
						{
							siteId: event.siteId,
							userId: event.userId,
							sessionId: ids?.sessionId ?? null,
							visitorId: ids ? Buffer.from(ids.visitorId, "hex") : null,
						},
					])
				).size > 0;
			if (objection)
				event = { ...event, userId: null, explicitIds: null, heldIds: null };
		}
		const input = event;
		const held = (
			await sql<Row>`
					select r.*, ${PAYMENT_KNOWN} as payment_known
					from revenue_events r
					where r.site_id = ${event.siteId}
						and r.provider = ${event.provider}
						and r.livemode = ${event.livemode}
						and r.provider_object_id = ${event.providerObjectId}
						and r.movement = ${revenueMovement(event.type)}
					for update of r`.execute(trx)
		).rows[0];
		// Retention deliberately removed the actor. Repeats can still
		// correct accounting fields but may neither supply ids nor link a
		// checkout to a returning user in the caller.
		if (held?.actor_unlinked)
			event = { ...event, userId: null, explicitIds: null, heldIds: null };
		// The explicit ids count only when they name a stored session of the
		// site under that visitor id that is not marked as shared (#18).
		const ids = event.explicitIds ?? null;
		const checkout: CheckoutSession | null =
			ids === null ? null : await findCheckoutSession(trx, event.siteId, ids);
		const sessionId = checkout?.id ?? null;
		if (held === undefined && event.scaled === true) {
			const waits = await this.holdIfWaiting(trx, event, target);
			if (waits !== null) return waits;
			event = { ...input, paymentObjectId: target };
		}
		if (held === undefined) {
			// Ids held aside (#277) are checked as explicit ids are, and the
			// session they name is stored where no rule reads it. Never
			// beside a checkout session that counts.
			const heldIds = sessionId === null ? (event.heldIds ?? null) : null;
			const holding =
				heldIds === null
					? null
					: await findCheckoutSession(trx, event.siteId, heldIds);
			await this.touchCustomer(trx, event, event.customerRef, event.occurredAt);
			const inserted = await sql<{ id: string }>`
					insert into revenue_events (
						site_id, provider, provider_object_id, type, payment_object_id,
						occurred_at, received_at, amount_minor, amount_with_tax_minor,
						amount_scaled, currency,
						settled_amount_minor, settled_currency, livemode,
						customer_ref, subscription_ref, product_ref, user_id, session_id,
						actor_unlinked,held_session_id,linked_payment_ref,sale_grant
					) values (
						${event.siteId}, ${event.provider}, ${event.providerObjectId},
						${event.type}, ${event.paymentObjectId}, ${event.occurredAt},
						${event.receivedAt}, ${event.amountMinor},
						${event.amountWithTaxMinor ?? null}::bigint,
						${event.scaled === true}, ${event.currency},
						${event.settledAmountMinor}, ${event.settledCurrency},
						${event.livemode}, ${event.customerRef}, ${event.subscriptionRef},
						${event.productRef}, ${event.userId}, ${sessionId}::uuid,
						${objection},${holding?.id ?? null}::uuid,${input.paymentObjectId === event.paymentObjectId ? null : input.paymentObjectId},
 (select sale_grant from sites where id=${event.siteId}::uuid and sale_grant is not null
   and ${event.type}::text in ('payment','renewal') and ${event.amountMinor}::bigint > 0
   and (${event.livemode}::boolean or settings#>'{email,sales_test}'='true'::jsonb)
   and (${event.type}::text='payment' or settings#>>'{email,sales}'='every'))
					)
					on conflict on constraint revenue_events_money_object do nothing
					returning id`.execute(trx);
			const id = inserted.rows[0]?.id;
			if (id === undefined) throw new Raced();
			// A scaled refund's amount is worked out with its payment's other
			// refunds (#265). A payment releases the refunds that waited for it.
			if (event.scaled === true && event.paymentObjectId !== null) {
				await this.rescale(trx, {
					...event,
					paymentObjectId: event.paymentObjectId,
				});
			}
			const released = waiting
				? await this.release(trx, event)
				: { stored: [], left: 0 };
			// A refund stored through another door under the id of one held
			// for its payment carries the money, so the held one leaves the
			// wait, and the write says so to be counted (review of #265).
			const left =
				event.scaled !== true && event.paymentObjectId !== null
					? await this.leaveWait(trx, event)
					: 0;
			const attribution = objection
				? null
				: await this.resolve(trx, { ...event, id, sessionId }, lookbackDays);
			for (const refund of released.stored) {
				await this.resolve(trx, refund, lookbackDays);
			}
			const paymentKnown = await this.known(trx, event);
			await protectPaid(
				trx,
				event.siteId,
				paidSessions({ ...event, id, sessionId }, attribution),
			);
			return {
				outcome: "stored",
				paymentKnown,
				attribution,
				checkout,
				heldStored: released.left + left,
			};
		}
		const stored = fromRow(held);
		// Generic invoices can contain several products. A signed Polar
		// order identifies just one. Do not certify a contradictory row.
		if (
			signedPolar &&
			((stored.productRef !== null &&
				event.productRef !== null &&
				stored.productRef !== event.productRef) ||
				(stored.subscriptionRef !== null &&
					stored.subscriptionRef !== event.subscriptionRef))
		)
			throw new PolarRefusal("unsupported");
		if (
			event.provider === "polar" &&
			((event.subscriptionRef !== null && stored.subscriptionRef === null) ||
				(stored.productRef !== null &&
					event.productRef !== null &&
					stored.productRef !== event.productRef)) &&
			(await hasPolarReceipt(trx, event))
		)
			throw new WroteNothing({
				outcome: "conflict",
				paymentKnown: stored.paymentKnown,
				attribution: null,
				checkout: null,
			});
		// Compare retries with the original intent even if several
		// different intents paid this same invoice.
		const decision = decideRepeat(
			{
				...stored,
				paymentObjectId: held.linked_payment_ref ?? stored.paymentObjectId,
			},
			{ ...event, sessionId },
		);
		if (
			// Even a duplicate can supply the first verified Polar receipt.
			((event.reverseRefund && event.type === "refund") || signedPolar) &&
			decision.kind === "duplicate"
		) {
			return {
				outcome: "duplicate",
				paymentKnown: stored.paymentKnown,
				attribution: stored.attribution,
				checkout: null,
			};
		}
		if (decision.kind !== "updated") {
			throw new WroteNothing({
				outcome: decision.kind,
				paymentKnown: stored.paymentKnown,
				attribution: decision.kind === "conflict" ? null : stored.attribution,
				checkout: decision.kind === "conflict" ? null : checkout,
			});
		}
		const { fill } = decision;
		// A repeat that brings the account or a checkout session that
		// counts is the checkout a held session waited for (#277). The held
		// session goes before the repeat's own, as the invoice's own ids go
		// before its checkout's link in the other order, and the hold ends.
		const heldSession = held.held_session_id;
		const endsHold =
			heldSession !== null &&
			(fill.userId !== undefined || fill.sessionId !== undefined);
		// The held session is checked again as it ends the hold. One whose
		// visitor was marked shared since, or that is gone, is dropped and
		// the row takes no session, as the invoice's own ids would have
		// named none had the checkout come first.
		const heldCheckout = endsHold
			? await findHeldSession(trx, event.siteId, heldSession)
			: null;
		const sessionFill = endsHold
			? (heldCheckout?.id ?? null)
			: (fill.sessionId ?? null);
		// A customer the repeat names is written as a first post writes it,
		// with the time of the stored row, which a repeat never changes.
		await this.touchCustomer(
			trx,
			event,
			fill.customerRef ?? null,
			stored.occurredAt,
		);
		// The row is locked and the fill holds only what it lacks. The
		// coalesce keeps a held value all the same.
		await sql`
				update revenue_events set
					amount_with_tax_minor = coalesce(amount_with_tax_minor, ${fill.amountWithTaxMinor ?? null}::bigint),
					settled_amount_minor = coalesce(settled_amount_minor, ${fill.settledAmountMinor ?? null}::bigint),
					settled_currency = coalesce(settled_currency, ${fill.settledCurrency ?? null}::text),
					customer_ref = coalesce(customer_ref, ${fill.customerRef ?? null}::text),
					subscription_ref = coalesce(subscription_ref, ${fill.subscriptionRef ?? null}::text),
					product_ref = coalesce(product_ref, ${fill.productRef ?? null}::text),
					user_id = coalesce(user_id, ${fill.userId ?? null}::text),
					session_id = coalesce(session_id, ${sessionFill}::uuid),
					held_session_id = case when ${endsHold} then null else held_session_id end
				where id = ${stored.id}`.execute(trx);
		// A payment that gets its figures releases the refunds that waited
		// for them (#265).
		const released =
			waiting && fill.amountWithTaxMinor !== undefined
				? await this.release(trx, event)
				: { stored: [], left: 0 };
		const merged: Resolvable = {
			...stored,
			customerRef: stored.customerRef ?? fill.customerRef ?? null,
			userId: stored.userId ?? fill.userId ?? null,
			sessionId: stored.sessionId ?? sessionFill,
			receivedAt: event.receivedAt,
		};
		const fixed =
			stored.attribution !== null && stored.attribution.basis !== null;
		// Only a repeat that says who paid resolves a row with no basis. One
		// that adds a settled amount, a subscription or a product does not.
		const saysWho =
			fill.userId !== undefined ||
			fill.customerRef !== undefined ||
			fill.sessionId !== undefined;
		let attribution = stored.attribution;
		if (!held.actor_unlinked && !fixed && saysWho) {
			attribution = await this.resolve(trx, merged, lookbackDays);
		} else if (
			!held.actor_unlinked &&
			fixed &&
			fill.customerRef !== undefined &&
			stored.attribution !== null
		) {
			// A customer named by a repeat on a resolved row gets the row's
			// snapshot when it has none, or one from later money.
			await this.offer(trx, merged, stored.attribution);
		}
		for (const refund of released.stored) {
			await this.resolve(trx, refund, lookbackDays);
		}
		await protectPaid(trx, event.siteId, paidSessions(merged, attribution));
		return {
			outcome: "updated",
			paymentKnown: stored.paymentKnown,
			attribution,
			heldStored: released.left,
			// A fill that ended a hold names the held session as its checkout
			// session, the one the row now holds, so the account is linked to
			// it and never to a session only the checkout's own ids named.
			// In the other order the invoice's own ids name it, and nothing
			// links the checkout's (#277).
			checkout: endsHold ? heldCheckout : checkout,
		};
	}

	/**
	 * A scaled refund with no stored row (#265). It waits in
	 * `revenue_held_refunds` when it already waits there, or when its payment
	 * is not stored with its total with tax in its currency, and the write
	 * answers `held` and commits. A repeat of a waiting refund that says
	 * another amount, currency or payment is a conflict. Null when it can be
	 * stored now. The payment's lock is held.
	 */
	private async holdIfWaiting(
		trx: Trx,
		event: NewRevenueEvent,
		target: string | null,
	): Promise<RevenueWrite | null> {
		const payment = event.paymentObjectId;
		const withTax = event.amountWithTaxMinor ?? null;
		if (payment === null || withTax === null) {
			throw new Error(
				"A scaled refund names its payment and its amount with tax.",
			);
		}
		const waiting = (
			await sql<HeldRefundRow>`
				select * from revenue_held_refunds
				where site_id = ${event.siteId} and provider = ${event.provider}
					and livemode = ${event.livemode}
					and provider_object_id = ${event.providerObjectId}
					and type = ${event.type}
				for update`.execute(trx)
		).rows[0];
		const known =
			target !== null &&
			(await this.known(trx, { ...event, paymentObjectId: target }));
		if (waiting !== undefined) {
			const same =
				whole(waiting.amount_with_tax_minor) === withTax &&
				waiting.currency === event.currency &&
				(!event.reverseRefund ||
					waiting.occurred_at.getTime() === event.occurredAt.getTime()) &&
				waiting.payment_object_id === payment;
			if (!same) {
				throw new WroteNothing({
					outcome: "conflict",
					paymentKnown: known,
					attribution: null,
					checkout: null,
				});
			}
			return {
				outcome: "held",
				paymentKnown: known,
				attribution: null,
				checkout: null,
			};
		}
		const figures =
			target === null
				? null
				: await this.figures(trx, {
						...event,
						paymentObjectId: target,
					});
		const reason = holdReason(figures, {
			amountWithTaxMinor: withTax,
			currency: event.currency,
		});
		if (reason === null) return null;
		await sql`
			insert into revenue_held_refunds (
				site_id, provider, livemode, provider_object_id, type,
				payment_object_id, occurred_at, received_at, amount_with_tax_minor,
				currency
			) values (
				${event.siteId}, ${event.provider}, ${event.livemode},
				${event.providerObjectId}, ${event.type}, ${payment},
				${event.occurredAt}, ${event.receivedAt}, ${withTax}, ${event.currency}
			)
			on conflict do nothing`.execute(trx);
		return {
			outcome: "held",
			paymentKnown: known,
			attribution: null,
			checkout: null,
		};
	}

	/** The figures of the payment a refund names, or null when it is not stored. */
	private async figures(
		trx: Trx | Kysely<Record<string, never>>,
		key: {
			siteId: string;
			provider: string;
			livemode: boolean;
			paymentObjectId: string;
		},
	) {
		const row = (
			await sql<PaymentFiguresRow>`
				select amount_minor, amount_with_tax_minor, currency
				from revenue_events
				where site_id = ${key.siteId} and provider = ${key.provider}
					and livemode = ${key.livemode} and movement = 'payment'
					and provider_object_id = ${key.paymentObjectId}`.execute(trx)
		).rows[0];
		return row === undefined
			? null
			: {
					amountMinor: whole(row.amount_minor),
					amountWithTaxMinor:
						row.amount_with_tax_minor === null
							? null
							: whole(row.amount_with_tax_minor),
					currency: row.currency,
				};
	}

	/**
	 * Works out again the amounts of every scaled refund, dispute and
	 * reinstatement of one payment, by `scaleRefunds`, and writes the rows
	 * that change, in id order, as late resolution locks rows (#265, #337).
	 * One of them may move by one minor unit when a row whose own time is
	 * earlier arrives later. The payment's lock is held.
	 */
	private async rescale(
		trx: Trx,
		key: {
			siteId: string;
			provider: string;
			livemode: boolean;
			paymentObjectId: string;
		},
	): Promise<void> {
		const figures = await this.figures(trx, key);
		if (figures === null || figures.amountWithTaxMinor === null) return;
		const { rows } = await sql<{
			id: string;
			provider_object_id: string;
			type: ScaledType;
			occurred_at: Date;
			amount_minor: string;
			amount_with_tax_minor: string;
			amount_estimated: boolean;
		}>`
			select id, provider_object_id, type, occurred_at, amount_minor,
				amount_with_tax_minor, amount_estimated
			from revenue_events
			where site_id = ${key.siteId} and provider = ${key.provider}
				and livemode = ${key.livemode}
				and payment_object_id = ${key.paymentObjectId}
				and amount_scaled
			order by id
			for update`.execute(trx);
		const scaled = scaleRefunds(
			{
				amountMinor: figures.amountMinor,
				amountWithTaxMinor: figures.amountWithTaxMinor,
			},
			rows.map((row) => ({
				providerObjectId: row.provider_object_id,
				type: row.type,
				occurredAt: row.occurred_at,
				amountWithTaxMinor: whole(row.amount_with_tax_minor),
			})),
		);
		for (const row of rows) {
			const next = scaled.get(
				scaleKey({ providerObjectId: row.provider_object_id, type: row.type }),
			);
			if (
				next === undefined ||
				(next.amountMinor === whole(row.amount_minor) &&
					next.estimated === row.amount_estimated)
			) {
				continue;
			}
			await sql`update revenue_events set
				amount_minor = ${next.amountMinor},
				amount_estimated = ${next.estimated}
				where id = ${row.id}`.execute(trx);
		}
	}

	/**
	 * Stores the refunds that waited for a payment whose figures are now
	 * stored (#265), works out their amounts, and resolves them, which copies
	 * the payment's attribution. A refund in another currency, or one that
	 * cannot be scaled, keeps waiting. A refund stored meanwhile through
	 * another door only leaves the wait, and `left` counts it. The payment's
	 * lock is held.
	 *
	 * A released refund is stored with its payment's time received, not the
	 * time it was first held (review of #265). The hourly pass's window reads
	 * `received_at`, so a refund that waited longer than the settle window
	 * would fall outside it while its payment is inside, and keep an
	 * unexplained copy when the pass attributes the payment. How long a refund
	 * waited is shown by `GET /v1/sites/{id}/revenue/states` while it waits.
	 */
	private async release(
		trx: Trx,
		payment: Pick<
			NewRevenueEvent,
			"siteId" | "provider" | "livemode" | "providerObjectId" | "receivedAt"
		>,
	): Promise<{ stored: Resolvable[]; left: number }> {
		const key = { ...payment, paymentObjectId: payment.providerObjectId };
		const { rows } = await sql<HeldRefundRow>`
			select * from revenue_held_refunds h
			where site_id = ${key.siteId} and provider = ${key.provider}
				and livemode = ${key.livemode}
				and ${heldFor(key)}
			order by provider_object_id, type
			for update`.execute(trx);
		if (rows.length === 0) return { stored: [], left: 0 };
		const figures = await this.figures(trx, key);
		const stored: Resolvable[] = [];
		let left = 0;
		for (const row of rows) {
			const withTax = whole(row.amount_with_tax_minor);
			if (
				holdReason(figures, {
					amountWithTaxMinor: withTax,
					currency: row.currency,
				}) !== null
			) {
				continue;
			}
			const inserted = await sql<{ id: string }>`
				insert into revenue_events (
					site_id, provider, provider_object_id, type, payment_object_id,
					occurred_at, received_at, amount_minor, amount_with_tax_minor,
					amount_scaled, currency, livemode,linked_payment_ref
				) values (
					${row.site_id}, ${row.provider}, ${row.provider_object_id},
					${row.type}, ${key.paymentObjectId}, ${row.occurred_at},
					${payment.receivedAt}, ${withTax}, ${withTax}, true,
					${row.currency}, ${row.livemode},${row.payment_object_id === key.paymentObjectId ? null : row.payment_object_id}
				)
				on conflict on constraint revenue_events_money_object do nothing
				returning id`.execute(trx);
			await sql`delete from revenue_held_refunds
				where site_id = ${row.site_id} and provider = ${row.provider}
					and livemode = ${row.livemode}
					and provider_object_id = ${row.provider_object_id}
					and type = ${row.type}`.execute(trx);
			const id = inserted.rows[0]?.id;
			if (id === undefined) {
				left += 1;
				continue;
			}
			stored.push({
				id,
				providerObjectId: row.provider_object_id,
				siteId: row.site_id,
				provider: row.provider,
				livemode: row.livemode,
				type: row.type,
				paymentObjectId: key.paymentObjectId,
				occurredAt: row.occurred_at,
				receivedAt: payment.receivedAt,
				customerRef: null,
				userId: null,
				sessionId: null,
			});
		}
		await this.rescale(trx, key);
		// The caller resolves them once the payment is resolved, so each
		// copies the payment's snapshot.
		return { stored, left };
	}

	/**
	 * Ends the wait of a held refund whose own id was just stored through
	 * another door, such as `POST /v1/revenue` (review of #265), and gives how
	 * many it ended. The stored row carries the money. The payment's lock is
	 * held.
	 */
	private async leaveWait(trx: Trx, event: NewRevenueEvent): Promise<number> {
		const gone = await sql`delete from revenue_held_refunds
			where site_id = ${event.siteId} and provider = ${event.provider}
				and livemode = ${event.livemode}
				and provider_object_id = ${event.providerObjectId}
				and type = ${event.type}`.execute(trx);
		return Number(gone.numAffectedRows ?? 0n);
	}

	async countHeld(siteId: string, livemode: boolean): Promise<HeldCount[]> {
		// The reason is worked out as `holdReason` works it out. A held
		// refund whose payment can scale it is released in the transaction
		// that gives the payment its figures, so every held row is one of
		// the four.
		const { rows } = await sql<{
			reason: HoldReason;
			rows: number;
			oldest: Date;
		}>`
			select case
					when target.id is null then 'several_payments'
					when p.id is null then 'no_payment'
					when p.currency <> h.currency then 'currency_differs'
					else 'no_figures'
				end as reason,
				count(*)::int as rows,
				min(h.received_at) as oldest
			from revenue_held_refunds h
			cross join lateral (select revenue_payment_target(
				h.site_id,h.provider,h.livemode,h.payment_object_id
			) as id) target
			left join revenue_events p
				on p.site_id = h.site_id and p.provider = h.provider
				and p.livemode = h.livemode and p.movement = 'payment'
				and p.provider_object_id = target.id
			where h.site_id = ${siteId} and h.livemode = ${livemode}
			group by 1`.execute(this.db);
		const counted = new Map(rows.map((row) => [row.reason, row]));
		return HOLD_REASONS.flatMap((reason) => {
			const row = counted.get(reason);
			return row === undefined
				? []
				: [{ reason, rows: row.rows, oldestReceivedAt: row.oldest }];
		});
	}

	async paymentStored(input: {
		siteId: string;
		provider: string;
		livemode: boolean;
		paymentObjectId: string;
	}): Promise<boolean> {
		return (await this.figures(this.db, input)) !== null;
	}

	async dropHeld(input: {
		siteId: string;
		provider: string;
		livemode: boolean;
		paymentObjectId: string;
		providerObjectId?: string;
		types?: readonly RevenueRow["type"][];
	}): Promise<number> {
		return this.db.transaction().execute(async (trx) => {
			// Take just this payment lock, then a fresh DELETE snapshot. A
			// terminal writer holds both the intent and its selected invoice.
			// Waiting on the debit row alone could miss its new reversal.
			await lockPayment(trx, input);
			// One terminal refund snapshot contributes two held movements, but
			// only one foreign-refund count. Dispute events count separately.
			const result = await sql<{ total: string }>`with removed as (
				delete from revenue_held_refunds h
				where site_id = ${input.siteId} and provider = ${input.provider}
					and livemode = ${input.livemode}
					and ((payment_object_id = ${input.paymentObjectId}
						and revenue_payment_target(site_id, provider, livemode, payment_object_id) is not null)
						or ${heldFor(input)})
					${
						input.providerObjectId === undefined
							? sql``
							: sql`and provider_object_id = ${input.providerObjectId}`
					}
					${
						input.types === undefined
							? sql``
							: sql`and type = any(${[...input.types]}::text[])`
					}
				returning type, provider_object_id
			)
			select count(distinct (provider_object_id,
				case when type = 'refund_reversed' then 'refund' else type end))::text as total
			from removed`.execute(trx);
			return Number(result.rows[0]?.total ?? 0);
		});
	}

	/**
	 * Resolves one row and writes its snapshot, inside the write's transaction
	 * (#18). The first rule that applies decides, and is the row's basis.
	 *
	 * 1. A refund, a dispute or a reversal whose payment is stored and has a
	 *    basis copies the payment's snapshot (`payment`).
	 * 2. Money of a customer that holds a snapshot copies it (`customer`), when
	 *    the money the snapshot was taken from moved no later than this money.
	 *    So a renewal, an upgrade or a refund never resolves again, and money
	 *    stored out of order never takes touches of sessions after it.
	 * 3. A payment or a renewal with a user id resolves through the user's
	 *    linked sessions, and the checkout session when it is not another
	 *    user's (`user`).
	 * 4. A payment or a renewal with a checkout session only resolves through
	 *    the session's linked user when it has one (`user`), else through that
	 *    one session and nothing else (`session`). The visitor hash never joins
	 *    a payment to other sessions.
	 * 5. Otherwise the row has no basis.
	 *
	 * A row with no touches is one of the three kinds of unexplained money
	 * (#24), see `decide`.
	 *
	 * The customer row is locked before it is read, so two posts about one
	 * customer at once are decided one after the other. The first to commit
	 * gives the customer its snapshot through `offer`. The other copies it
	 * when it moved later. When it moved earlier, it resolves fresh and takes
	 * the customer's snapshot over. When it moved at the same instant, it
	 * resolves fresh too and keeps touches of its own, and the customer keeps
	 * the snapshot of the smaller provider object id (#284).
	 */
	private async resolve(
		trx: Trx,
		row: Resolvable,
		lookbackDays: number,
	): Promise<Attribution> {
		const { attribution, fresh } = await this.decide(trx, row, lookbackDays);
		await sql`update revenue_events set ${snapshotSet(attribution, row.receivedAt)}
			where id = ${row.id}`.execute(trx);
		if (fresh) await this.offer(trx, row, attribution);
		return attribution;
	}

	/**
	 * The rules of `resolve`, without the write, the same on a first resolve
	 * and on late resolution (#24). `fresh` is true when the row resolved from its own sessions (rules 3 and
	 * 4), and may then give the customer its snapshot.
	 *
	 * Money with no touches is one of three kinds, in this order. Money that
	 * copied a snapshot (`payment`, `customer`) keeps the kind it copied.
	 *
	 * - `before_install`: the payer's first money moved before the site's
	 *   earliest stored event time. The payer's first money is the earliest of this
	 *   money, its customer's `first_seen_at` and the stored payment a refund
	 *   names. A site that has received no event has no start, and no money of
	 *   it is before install.
	 * - `no_web_session`: the money resolved to an account, and no session of
	 *   that account, labelled or not, started at or before the money.
	 * - `unattributed`: everything else.
	 */
	private async decide(
		trx: Trx,
		row: Resolvable,
		lookbackDays: number,
	): Promise<{ attribution: Attribution; fresh: boolean }> {
		let attribution: Attribution | null = null;
		let paymentAt: Date | null = null;
		if (row.paymentObjectId !== null) {
			const payment = (
				await sql<SnapshotColumns & { occurred_at: Date }>`
					select ${SNAPSHOT_COLUMNS}, occurred_at from revenue_events
					where site_id = ${row.siteId}
						and provider = ${row.provider}
						and livemode = ${row.livemode}
						and movement = 'payment'
						and provider_object_id = ${row.paymentObjectId}`.execute(trx)
			).rows[0];
			paymentAt = payment?.occurred_at ?? null;
			const from = payment === undefined ? null : attributionOf(payment);
			if (from !== null && from.basis !== null) {
				attribution = inherited(from, "payment");
			}
		}
		let firstSeen: Date | null = null;
		/** The customer's snapshot with touches of this row's instant, if any. */
		let copyAtInstant: Attribution | null = null;
		if (row.customerRef !== null) {
			const customer = (
				await sql<
					SnapshotColumns & {
						snapshot_occurred_at: Date | null;
						first_seen_at: Date;
					}
				>`
					select ${SNAPSHOT_COLUMNS}, snapshot_occurred_at, first_seen_at
					from customers
					where site_id = ${row.siteId}
						and provider = ${row.provider}
						and livemode = ${row.livemode}
						and customer_ref = ${row.customerRef}
					for update`.execute(trx)
			).rows[0];
			firstSeen = customer?.first_seen_at ?? null;
			const from = customer === undefined ? null : attributionOf(customer);
			const takenAt = customer?.snapshot_occurred_at ?? null;
			// Money never copies a snapshot taken from money that moved after it,
			// whose touches could be sessions that started after this money. At
			// the same instant it copies only a snapshot with touches (review of
			// #24). An empty one of its instant may be its own, or a sibling's
			// that its own sessions could better, so it reads its sessions, and
			// touches it finds replace the empty snapshot through `offer`.
			const earlier =
				takenAt !== null && takenAt.getTime() < row.occurredAt.getTime();
			const sameInstant =
				takenAt !== null &&
				takenAt.getTime() === row.occurredAt.getTime() &&
				from?.state === "attributed";
			if (attribution === null && from !== null && earlier) {
				attribution = inherited(from, "customer");
			}
			// A refund, a dispute or a reversal copies a snapshot of its instant
			// as before. A payment or a renewal of that instant reads its own
			// sessions first, below, so which sibling was stored first never
			// decides its touches (#284).
			if (
				attribution === null &&
				from !== null &&
				sameInstant &&
				row.paymentObjectId !== null
			) {
				attribution = inherited(from, "customer");
			}
			copyAtInstant = sameInstant && from !== null ? from : null;
		}
		let fresh = false;
		if (attribution === null && row.paymentObjectId === null) {
			const own = await this.fresh(trx, row, lookbackDays);
			if (own.state !== "attributed" && copyAtInstant !== null) {
				// Its own sessions give no touches, so it copies the snapshot with
				// touches of its instant, as #24 decided.
				attribution = inherited(copyAtInstant, "customer");
			} else {
				attribution = own;
				fresh = own.basis !== null;
			}
		}
		attribution ??= {
			state: "unattributed",
			basis: null,
			firstTouch: null,
			lastTouch: null,
		};
		const copied =
			attribution.basis === "customer" || attribution.basis === "payment";
		if (attribution.state !== "attributed" && !copied) {
			const since = await collectingSince(trx, row.siteId);
			let first = row.occurredAt.getTime();
			for (const at of [firstSeen, paymentAt]) {
				if (at !== null) first = Math.min(first, at.getTime());
			}
			if (since !== null && first < since.getTime()) {
				attribution = { ...attribution, state: "before_install" };
			}
		}
		return { attribution, fresh };
	}

	/**
	 * Resolves again, in one transaction, rows the caller has locked (#24).
	 * A row that is attributed is skipped, so a row filled by another
	 * transaction before the lock is never changed. A row is written only
	 * when its state, basis or touches change, with `at` as the time its
	 * snapshot was taken, and a row resolved from its own sessions offers its
	 * snapshot to its customer as on a first resolve. Rows go in dependency
	 * order, so a customer that takes a snapshot here gives it to its other
	 * money in the same call.
	 */
	private async again(
		trx: Trx,
		rows: HeldRow[],
		lookbackDays: number,
		at: Date,
		past: () => boolean = () => false,
	): Promise<ResolveCounts> {
		// Every customer these rows may lock, locked now in one order, so two
		// late resolutions at once never hold one customer each and wait for
		// the other's. The rows themselves are already held, and a write locks
		// its row before its customer, so it never waits for a row while it
		// holds a customer this call wants.
		const customers = [
			...new Set(
				rows.flatMap((row) =>
					row.customer_ref === null
						? []
						: [JSON.stringify([row.provider, row.livemode, row.customer_ref])],
				),
			),
		].map((key) => JSON.parse(key) as [string, boolean, string]);
		if (customers.length > 0 && rows[0] !== undefined) {
			await sql`
				select 1 from customers c
				join unnest(
					${customers.map((c) => c[0])}::text[],
					${customers.map((c) => c[1])}::boolean[],
					${customers.map((c) => c[2])}::text[]
				) as k(provider, livemode, customer_ref)
					on c.provider = k.provider and c.livemode = k.livemode
					and c.customer_ref = k.customer_ref
				where c.site_id = ${rows[0].site_id}
				order by c.provider, c.livemode, c.customer_ref
				for update of c`.execute(trx);
		}
		// What each row holds now, as this call writes it.
		const current = new Map(rows.map((row) => [row.id, attributionOf(row)]));
		const examined = new Set<string>();
		const changed = new Set<string>();
		const order = [...rows].sort(dependencyOrder);
		// A row that gives its customer touches can come after a row of the same
		// instant that would copy them, so a sweep that moved a customer's
		// snapshot is followed by another over the rows still unexplained.
		for (let sweep = 0; sweep < MAX_SWEEPS; sweep++) {
			let moved = false;
			for (const held of order) {
				if (past()) throw new RecomputeTooLong();
				const before = current.get(held.id) ?? null;
				if (before?.state === "attributed") continue;
				examined.add(held.id);
				const row = resolvableOf(held, at);
				const { attribution, fresh } = await this.decide(
					trx,
					row,
					lookbackDays,
				);
				if (before !== null && sameAttribution(before, attribution)) continue;
				changed.add(held.id);
				current.set(held.id, attribution);
				await sql`update revenue_events set ${snapshotSet(attribution, at)}
					where id = ${held.id}`.execute(trx);
				if (fresh && (await this.offer(trx, row, attribution))) moved = true;
			}
			if (!moved) break;
		}
		if (rows[0])
			await protectPaid(
				trx,
				rows[0].site_id,
				rows.flatMap((row) =>
					paidSessions(resolvableOf(row, at), current.get(row.id) ?? null),
				),
			);
		return { examined: examined.size, changed: changed.size };
	}

	async afterLink(input: {
		siteId: string;
		userId: string;
		sessionId: string;
		lookbackDays: number;
		at: Date;
	}): Promise<ResolveCounts> {
		return await this.db.transaction().execute(async (trx) => {
			await bound(trx, LINK_DEADLINE_MS);
			// The rows the link may explain, then the money that copies from
			// them: the other rows of their customers and the refunds of their
			// payments. Read first and locked after, in id order.
			const found = await sql<{ id: string }>`
				with seed as (
					select r.id, r.provider, r.livemode, r.customer_ref,
						r.provider_object_id, r.movement
					from revenue_events r
					where r.site_id = ${input.siteId}
						and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
						and (r.user_id = ${input.userId}
							or r.session_id = ${input.sessionId}::uuid)
					limit ${LINK_ROW_LIMIT}
				)
				select id from seed
				union
				select r.id from revenue_events r
				join seed s on r.provider = s.provider and r.livemode = s.livemode
					and r.customer_ref = s.customer_ref
				where r.site_id = ${input.siteId}
					and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
				union
				select r.id from revenue_events r
				join seed s on r.provider = s.provider and r.livemode = s.livemode
					and r.payment_object_id = s.provider_object_id
					and s.movement = 'payment'
				where r.site_id = ${input.siteId}
					and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
				limit ${LINK_ROW_LIMIT}`.execute(trx);
			if (found.rows.length === 0) return { examined: 0, changed: 0 };
			const ids = found.rows.map((row) => row.id);
			const { rows } = await sql<HeldRow>`
				select r.* from revenue_events r
				where r.id = any(${ids}::uuid[])
					and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
				order by r.id
				for update of r`.execute(trx);
			return await this.again(trx, rows, input.lookbackDays, input.at);
		});
	}

	async settleBatch(input: {
		siteId: string;
		part: "window" | "no_state" | "held";
		since: Date;
		after: SettleCursor | null;
		batchSize: number;
		lookbackDays: number;
		at: Date;
	}): Promise<ResolveCounts & { next: SettleCursor | null }> {
		return await this.db.transaction().execute(async (trx) => {
			await bound(trx, BATCH_DEADLINE_MS);
			if (input.part === "held") return await this.endHolds(trx, input);
			const after = input.after;
			// With `skip locked` a row another pass or a write holds is left for the
			// next pass, so two passes at once never wait on each other's rows.
			const { rows } =
				input.part === "window"
					? await sql<HeldRow>`
						select r.* from revenue_events r
						where r.site_id = ${input.siteId}
							and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
							and r.received_at >= ${input.since}
							${
								after === null
									? sql``
									: sql`and (r.received_at, r.id) > (${after.receivedAt}::timestamptz, ${after.id}::uuid)`
							}
						order by r.received_at, r.id
						limit ${input.batchSize}
						for update of r skip locked`.execute(trx)
					: await sql<HeldRow>`
						select r.* from revenue_events r
						where r.site_id = ${input.siteId}
							and not r.actor_unlinked and r.attribution_state is null
							${after === null ? sql`` : sql`and r.id > ${after.id}::uuid`}
						order by r.id
						limit ${input.batchSize}
						for update of r skip locked`.execute(trx);
			const counts = await this.again(trx, rows, input.lookbackDays, input.at);
			const last = rows[rows.length - 1];
			return {
				...counts,
				next:
					last === undefined || rows.length < input.batchSize
						? null
						: { receivedAt: last.received_at, id: last.id },
			};
		});
	}

	/**
	 * The `held` part of the pass (#277). A first invoice that held its own
	 * checkout session aside for `CHECKOUT_HOLD_MS` gets it as its checkout
	 * session, and is resolved again on it by the usual rules. A held session
	 * whose visitor was marked shared since, or that is gone, is only dropped.
	 * A row that is attributed by then only loses the held session, so it
	 * never changes.
	 * Rows are locked as the other parts lock them, with `skip locked`, so a
	 * row a write holds is left for the next pass.
	 */
	private async endHolds(
		trx: Trx,
		input: {
			siteId: string;
			after: SettleCursor | null;
			batchSize: number;
			lookbackDays: number;
			at: Date;
		},
	): Promise<ResolveCounts & { next: SettleCursor | null }> {
		const ended = new Date(input.at.getTime() - CHECKOUT_HOLD_MS);
		const after = input.after;
		const { rows } = await sql<HeldRow>`
			select r.* from revenue_events r
			where r.site_id = ${input.siteId}
				and r.held_session_id is not null
				and r.received_at <= ${ended}
				${
					after === null
						? sql``
						: sql`and (r.received_at, r.id) > (${after.receivedAt}::timestamptz, ${after.id}::uuid)`
				}
			order by r.received_at, r.id
			limit ${input.batchSize}
			for update of r skip locked`.execute(trx);
		const last = rows[rows.length - 1];
		if (last === undefined) return { examined: 0, changed: 0, next: null };
		// The held session is checked again as the hold ends. One whose visitor
		// was marked shared since, or that is gone, is dropped, and the row
		// takes no session, as ids that name no session are dropped at write.
		const open: HeldRow[] = [];
		const moved: string[] = [];
		for (const row of rows) {
			if (row.attribution_state === "attributed") continue;
			const session =
				row.held_session_id === null
					? null
					: await findHeldSession(trx, input.siteId, row.held_session_id);
			if (session !== null) moved.push(row.id);
			open.push({
				...row,
				session_id: session?.id ?? null,
				held_session_id: null,
			});
		}
		await sql`
			update revenue_events set
				session_id = case when id = any(${moved}::uuid[])
					then held_session_id else session_id end,
				held_session_id = null
			where id = any(${rows.map((row) => row.id)}::uuid[])`.execute(trx);
		const counts = await this.again(trx, open, input.lookbackDays, input.at);
		return {
			...counts,
			next:
				rows.length < input.batchSize
					? null
					: { receivedAt: last.received_at, id: last.id },
		};
	}

	async recompute(input: {
		siteId: string;
		apply: boolean;
		lookbackDays: number;
		at: Date;
		deadlineMs: number;
	}): Promise<ResolveCounts> {
		const started = performance.now();
		const elapsed = () => performance.now() - started;
		const past = () => elapsed() > input.deadlineMs;
		let lockMs = LATE_LOCK_TIMEOUT_MS;
		try {
			return await this.db.transaction().execute(async (trx) => {
				lockMs = await bound(trx, input.deadlineMs);
				const { rows } = await sql<HeldRow>`
					select r.* from revenue_events r
					where r.site_id = ${input.siteId}
						and not r.actor_unlinked and r.attribution_state is distinct from 'attributed'
					order by r.id
					for update of r`.execute(trx);
				const counts = await this.again(
					trx,
					rows,
					input.lookbackDays,
					input.at,
					past,
				);
				// Without confirm the transaction is rolled back, so the counts
				// are what the same recompute with confirm would change.
				if (!input.apply) throw new DryRun(counts);
				return counts;
			});
		} catch (error) {
			if (error instanceof DryRun) return error.counts;
			if (error instanceof RecomputeTooLong) throw error;
			if (pastDeadline(error, elapsed(), input.deadlineMs, lockMs)) {
				throw new RecomputeTooLong();
			}
			throw error;
		}
	}

	async countStates(siteId: string, livemode: boolean): Promise<StateCount[]> {
		// One sum over the stored rows for each state, never a remainder. A row
		// stored before 0023 has no state yet and is unattributed until the pass
		// resolves it.
		const { rows } = await sql<{ state: StateCount["state"]; rows: number }>`
			select coalesce(attribution_state, 'unattributed') as state,
				count(*)::int as rows
			from revenue_events
			where site_id = ${siteId} and livemode = ${livemode}
			group by 1`.execute(this.db);
		const counted = new Map(rows.map((row) => [row.state, row.rows]));
		return ATTRIBUTION_STATES.map((state) => ({
			state,
			rows: counted.get(state) ?? 0,
		}));
	}

	/**
	 * Gives the row's customer the row's snapshot when the customer has none,
	 * or has one from money that moved after this row's (review of #18). So
	 * the customer's snapshot is the one of its earliest money that resolved
	 * through its sessions. Only a payment or a renewal resolved by `user` or
	 * `session` offers one. The update takes the lock on the customer row,
	 * and its condition is checked again under the lock.
	 *
	 * At the same instant (review of #24), an empty snapshot is replaced by a
	 * snapshot with touches from any money of that instant, the money it was
	 * taken from or a sibling, and an empty snapshot never replaces another of
	 * its instant. A snapshot with touches is replaced by money of its instant
	 * only when that money has touches of its own and the smallest provider
	 * object id, compared byte by byte, of the rows of the instant that
	 * resolved with touches of their own (#284). So the data decides which
	 * rows keep touches of their own and which snapshot the customer holds.
	 * A row that copies still takes the snapshot the customer holds when it
	 * is stored and keeps it, so the order decides what it copied (#309).
	 * The earliest-money rule stands, and the customer's other money of that
	 * instant with no touches of its own copies the touches on its next
	 * trigger.
	 */
	private async offer(
		trx: Trx,
		row: Resolvable,
		attribution: Attribution,
	): Promise<boolean> {
		if (row.customerRef === null || row.paymentObjectId !== null) return false;
		if (attribution.basis !== "user" && attribution.basis !== "session") {
			return false;
		}
		const done =
			await sql`update customers set ${snapshotSet(attribution, row.receivedAt)},
				snapshot_occurred_at = ${row.occurredAt}
			where site_id = ${row.siteId}
				and provider = ${row.provider}
				and livemode = ${row.livemode}
				and customer_ref = ${row.customerRef}
				and (attribution_state is null
					or snapshot_occurred_at > ${row.occurredAt}::timestamptz
					or (snapshot_occurred_at = ${row.occurredAt}::timestamptz
						and attribution_state <> 'attributed'
						and ${attribution.state} = 'attributed')
					or (snapshot_occurred_at = ${row.occurredAt}::timestamptz
						and attribution_state = 'attributed'
						and ${attribution.state} = 'attributed'
						and not exists (
							select 1 from revenue_events r
							where r.site_id = ${row.siteId}
								and r.provider = ${row.provider}
								and r.livemode = ${row.livemode}
								and r.customer_ref = ${row.customerRef}
								and r.occurred_at = ${row.occurredAt}::timestamptz
								and r.payment_object_id is null
								and r.attribution_state = 'attributed'
								and r.attribution_basis in ('user', 'session')
								and r.id <> ${row.id}::uuid
								and r.provider_object_id collate "C"
									< ${row.providerObjectId}::text collate "C"
						)))`.execute(trx);
		return (done.numAffectedRows ?? 0n) > 0n;
	}

	/** Rules 3 to 5 of `resolve`: money resolved from the sessions. */
	private async fresh(
		trx: Trx,
		row: Resolvable,
		lookbackDays: number,
	): Promise<Attribution> {
		let user = row.userId;
		let session: string | null = null;
		let basis: AttributionBasis | null = null;
		if (row.sessionId !== null) {
			const facts = await sessionFacts(trx, row.siteId, row.sessionId);
			// A visitor id marked as shared never resolves money, also when the
			// mark came after the ids were stored.
			if (facts !== null && !facts.shared) {
				if (user === null) {
					user = facts.user;
					session = row.sessionId;
				} else if (facts.user === null || facts.user === user) {
					session = row.sessionId;
				}
			}
		}
		if (user !== null) basis = "user";
		else if (session !== null) basis = "session";
		else {
			return {
				state: "unattributed",
				basis: null,
				firstTouch: null,
				lastTouch: null,
			};
		}
		const touches = await touchesOf(trx, {
			siteId: row.siteId,
			userId: user,
			sessionId: session,
			at: row.occurredAt,
			lookbackDays,
		});
		if (touches.first === null) {
			// An account with no session at all before the money is "no web
			// session" (#24). One whose sessions have no label is unattributed.
			const none =
				basis === "user" &&
				!(await anySessionCounts(trx, {
					siteId: row.siteId,
					userId: user,
					sessionId: session,
					at: row.occurredAt,
				}));
			return {
				state: none ? "no_web_session" : "unattributed",
				basis,
				firstTouch: null,
				lastTouch: null,
			};
		}
		return {
			state: "attributed",
			basis,
			firstTouch: touches.first,
			// No session in the window: the last touch falls back to Direct.
			lastTouch: touches.last ?? {
				channel: "direct",
				source: null,
				campaign: null,
				landingPage: null,
				sessionId: null,
			},
		};
	}

	/** Writes the customer or moves its first time earlier. Nothing for no ref. */
	private async touchCustomer(
		trx: Trx,
		event: NewRevenueEvent,
		customerRef: string | null,
		at: Date,
	): Promise<void> {
		if (customerRef === null) return;
		await sql`
			insert into customers
				(site_id, provider, livemode, customer_ref, first_seen_at)
			values (${event.siteId}, ${event.provider}, ${event.livemode},
				${customerRef}, ${at})
			on conflict (site_id, provider, livemode, customer_ref) do update
				set first_seen_at = least(customers.first_seen_at, excluded.first_seen_at)`.execute(
			trx,
		);
	}

	/** Whether the payment a new row names is stored. Null for a payment or a renewal. */
	private async known(
		trx: Trx,
		event: NewRevenueEvent,
	): Promise<boolean | null> {
		if (event.paymentObjectId === null) return null;
		const { rows } = await sql<{ known: boolean }>`
			select exists (
				select 1 from revenue_events p
				where p.site_id = ${event.siteId}
					and p.provider = ${event.provider}
					and p.livemode = ${event.livemode}
					and p.movement = 'payment'
					and p.provider_object_id = ${event.paymentObjectId}
			) as known`.execute(trx);
		return rows[0]?.known ?? false;
	}

	async list(
		siteId: string,
		options: RevenueListOptions = {},
	): Promise<RevenueRow[]> {
		// Live money unless test money is asked for.
		const livemode = options.livemode ?? true;
		const { rows } = await sql<Row>`
			select r.*, ${PAYMENT_KNOWN} as payment_known
			from revenue_events r
			where r.site_id = ${siteId} and r.livemode = ${livemode}
			order by r.occurred_at, r.provider_object_id, r.movement`.execute(
			this.db,
		);
		return rows.map(fromRow);
	}

	async findSubscriptionPayment(
		siteId: string,
		provider: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<RevenueRow | null> {
		// One subscription has one first invoice. The earliest is taken all the
		// same, so the answer is the same every time.
		const { rows } = await sql<Row>`
			select r.*, ${PAYMENT_KNOWN} as payment_known
			from revenue_events r
			where r.site_id = ${siteId} and r.provider = ${provider}
				and r.livemode = ${livemode}
				and r.subscription_ref = ${subscriptionRef}
				and r.type = 'payment'
			order by r.occurred_at, r.provider_object_id
			limit 1`.execute(this.db);
		const row = rows[0];
		return row === undefined ? null : fromRow(row);
	}
}
