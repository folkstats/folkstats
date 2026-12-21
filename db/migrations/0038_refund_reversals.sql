-- A terminal Stripe refund is a refund and its reversal under one id
-- (#338). Both rows can wait for the payment and both are scaled. The
-- generated movement already keeps them distinct. These checks take an
-- exclusive lock and scan each table at boot. No rows need rewriting.
alter table revenue_events
	drop constraint revenue_events_type_check,
	drop constraint revenue_events_payment_named,
	drop constraint revenue_events_amount_scaled,
	add constraint revenue_events_type_check check (
		type in ('payment', 'renewal', 'refund', 'refund_reversed', 'dispute', 'dispute_reversed')
	),
	add constraint revenue_events_payment_named check (
		(type in ('refund', 'refund_reversed', 'dispute', 'dispute_reversed'))
			= (payment_object_id is not null)
	),
	add constraint revenue_events_amount_scaled check (
		(not amount_scaled or (
			type in ('refund', 'refund_reversed', 'dispute', 'dispute_reversed')
			and amount_with_tax_minor is not null
		))
		and (not amount_estimated or amount_scaled)
	);

alter table revenue_held_refunds
	drop constraint revenue_held_refunds_type_check,
	add constraint revenue_held_refunds_type_check check (
		type in ('refund', 'refund_reversed', 'dispute', 'dispute_reversed')
	);
