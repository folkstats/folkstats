import { Kysely, PostgresDialect, sql } from "kysely";
import type pg from "pg";
import { type ActorHasher, blocked, guardWrites } from "./pg-objections.js";
import type {
	StripeLinkStore,
	SubscriptionCheckout,
} from "./stripe-link-store.js";

/**
 * What a subscription's checkout said, in Postgres (#264),
 * `stripe_subscription_checkouts`, and the payments a site counted as
 * another site's (#265), `stripe_other_payments`.
 */
export class PgStripeLinkStore implements StripeLinkStore {
	private hash?: ActorHasher;
	private db: Kysely<Record<string, never>>;
	configureObjections(hash: ActorHasher) {
		this.hash = hash;
	}
	constructor(private readonly pool: pg.Pool) {
		this.db = new Kysely({ dialect: new PostgresDialect({ pool }) });
	}

	async putSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
		checkout: SubscriptionCheckout,
		now: Date,
	): Promise<void> {
		// The first link is kept. A repeat of the checkout changes nothing.
		await this.db.transaction().execute(async (trx) => {
			const ids = checkout.explicitIds;
			if (this.hash && (checkout.userId || ids)) {
				await guardWrites(trx);
				const denied = await blocked(trx, this.hash, [
					{
						siteId,
						userId: checkout.userId,
						sessionId: ids?.sessionId ?? null,
						visitorId: ids ? Buffer.from(ids.visitorId, "hex") : null,
					},
				]);
				if (denied.size) checkout = { userId: null, explicitIds: null };
			}
			await sql`insert into stripe_subscription_checkouts
 (site_id,livemode,subscription_ref,user_id,visitor_id,session_id,created_at)
 values (${siteId},${livemode},${subscriptionRef},${checkout.userId},${checkout.explicitIds?.visitorId ?? null},${checkout.explicitIds?.sessionId ?? null},${now})
 on conflict (site_id,livemode,subscription_ref) do nothing`.execute(trx);
		});
	}

	async getSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<SubscriptionCheckout | null> {
		const result = await this.pool.query<{
			user_id: string | null;
			visitor_id: string | null;
			session_id: string | null;
		}>(
			`select user_id, visitor_id, session_id
			from stripe_subscription_checkouts
			where site_id = $1 and livemode = $2 and subscription_ref = $3`,
			[siteId, livemode, subscriptionRef],
		);
		const row = result.rows[0];
		if (row === undefined) return null;
		return toCheckout(row);
	}

	async deleteSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<void> {
		await this.pool.query(
			`delete from stripe_subscription_checkouts
			where site_id = $1 and livemode = $2 and subscription_ref = $3`,
			[siteId, livemode, subscriptionRef],
		);
	}

	async deleteSubscriptionCheckoutsBefore(before: Date): Promise<number> {
		const result = await this.pool.query(
			"delete from stripe_subscription_checkouts where created_at < $1",
			[before],
		);
		return result.rowCount ?? 0;
	}

	async putOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
		now: Date,
	): Promise<void> {
		// The first time is kept. A repeat of the checkout changes nothing.
		await this.pool.query(
			`insert into stripe_other_payments (site_id, livemode, payment_ref, created_at)
			values ($1, $2, $3, $4)
			on conflict (site_id, livemode, payment_ref) do nothing`,
			[siteId, livemode, paymentRef, now],
		);
	}

	async isOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
	): Promise<boolean> {
		const result = await this.pool.query(
			`select 1 from stripe_other_payments
			where site_id = $1 and livemode = $2 and payment_ref = $3`,
			[siteId, livemode, paymentRef],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async deleteOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
	): Promise<void> {
		await this.pool.query(
			`delete from stripe_other_payments
			where site_id = $1 and livemode = $2 and payment_ref = $3`,
			[siteId, livemode, paymentRef],
		);
	}

	async deleteOtherPaymentsBefore(before: Date): Promise<number> {
		const result = await this.pool.query(
			"delete from stripe_other_payments where created_at < $1",
			[before],
		);
		return result.rowCount ?? 0;
	}
}

function toCheckout(row: {
	user_id: string | null;
	visitor_id: string | null;
	session_id: string | null;
}): SubscriptionCheckout {
	return {
		userId: row.user_id,
		explicitIds:
			row.visitor_id === null || row.session_id === null
				? null
				: { visitorId: row.visitor_id, sessionId: row.session_id },
	};
}
