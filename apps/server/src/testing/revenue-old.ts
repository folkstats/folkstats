import { sql } from "kysely";

/**
 * The new-customer test of the revenue reports as #65 first wrote it, at
 * `e0e91dc`, kept for the tests only (review of #65). It asks, for every
 * purchase, whether any earlier purchase shares its customer id or its
 * account id. The answer is right, and the lookup by customer id walks that
 * customer's rows in heap order, so one customer's purchases stored newest
 * first cost the square of their number. `store/revenue-new-customer.itest.ts`
 * holds the statement that replaced it to the same answer on every row, and
 * `store/revenue-plan.itest.ts` holds that this one breaks its bound.
 *
 * `r` is the row asked about and `p` an earlier purchase.
 */
export const OLD_NEW_CUSTOMER_SQL = `((r.type in ('payment', 'renewal') and r.amount_minor > 0)
	and (r.customer_ref is null or not exists (
		select 1 from revenue_events p
		where p.site_id = r.site_id and p.provider = r.provider
			and p.livemode = r.livemode and p.customer_ref = r.customer_ref
			and p.type in ('payment', 'renewal') and p.amount_minor > 0
			and (p.occurred_at < r.occurred_at
				or (p.occurred_at = r.occurred_at and p.id < r.id))))
	and (r.user_id is null or not exists (
		select 1 from revenue_events p
		where p.site_id = r.site_id and p.livemode = r.livemode
			and p.user_id = r.user_id
			and p.type in ('payment', 'renewal') and p.amount_minor > 0
			and (p.occurred_at < r.occurred_at
				or (p.occurred_at = r.occurred_at and p.id < r.id)))))`;

export const OLD_NEW_CUSTOMER = sql.raw(OLD_NEW_CUSTOMER_SQL);
