-- Attribution: resolve, snapshot and inherit (issue #18).
--
-- A revenue row is resolved once, in the transaction that stores it, to the
-- account or the session that paid, and the first touch and last touch of
-- that account are copied onto it. The first payment of a customer that
-- resolves copies the same snapshot onto the customer, and the customer's
-- later renewals, upgrades and refunds inherit it without resolving again.
-- See "Joining money to an account" in docs/architecture.md.
--
-- Labels are copied, never referenced, so a later change to the source
-- rules, or a recompute of the sessions (#111), leaves what money was credited
-- to as it was.
--
-- Stored fields added to revenue_events, and why each is stored.
--   session_id           the checkout session the sender named with the
--                        explicit ids (`visitor_id` and `session_id`), kept
--                        only when the two named a stored session of the site
--                        and its visitor id was not marked as shared. The way
--                        money with no account reaches a session, and the
--                        actor of such money for the paid filter of the actors
--                        list. The visitor id is checked and not stored,
--                        because the session holds it
--   attribution_state    `attributed` when a first touch was found,
--                        `unattributed` when nothing was. Null for a row
--                        stored before this migration. #24 splits
--                        `unattributed` into its three kinds
--   attribution_basis    how the row was resolved: `user` (the account's
--                        linked sessions), `session` (the checkout session
--                        alone), `customer` (inherited from the customer) or
--                        `payment` (a refund or a dispute inherited from its
--                        payment). Null when nothing could resolve it yet, and
--                        then a repeat that brings an account, a customer or
--                        the ids resolves it. A row with a basis is fixed
--   attributed_at        when the snapshot was taken, the server's clock. A
--                        settle window (#24) is measured from it
--   first_channel, first_source, first_campaign, first_landing_page
--                        the labels of the first touch, copied from the
--                        session: its channel, its source, its utm_campaign
--                        and its landing page. Reports by source read them
--                        (#65). Text a visitor's link wrote, shown as text
--   first_session_id     the session of the first touch, so a journey can
--                        show where the money came from (#210) and the bot
--                        scoring of #113 knows a session that led to money.
--                        No foreign key, because the labels must outlive the
--                        session
--   last_channel, last_source, last_campaign, last_landing_page,
--   last_session_id      the same for the last touch. A last touch with no
--                        session in the window is Direct with a null session
--
-- Stored fields added to customers, and why each is stored.
--   attribution_state, attribution_basis, attributed_at and the ten fields
--   of the two touches
--                        the snapshot of the customer's earliest money that
--                        resolved, which its renewals, upgrades and refunds
--                        copy, so they never depend on metadata surviving at
--                        the provider. A null state means no snapshot yet
--   snapshot_occurred_at the `occurred_at` of the money the snapshot was
--                        taken from. Money that moved before it never copies
--                        the snapshot, because its touches could come from
--                        sessions after it (review of #18). Such money is
--                        resolved from its own sessions, and its snapshot
--                        takes the customer's place
--
-- No address, user agent, visitor id, email or name is stored.
--
-- Locks. `alter table ... add column` with no default and `add constraint
-- ... check` take an ACCESS EXCLUSIVE lock on revenue_events and customers
-- for the time it takes to check the rows, which are few. The migrations run
-- at boot, before the server takes requests.

alter table revenue_events
	add column session_id uuid,
	add column attribution_state text,
	add column attribution_basis text,
	add column attributed_at timestamptz,
	add column first_channel text,
	add column first_source text,
	add column first_campaign text,
	add column first_landing_page text,
	add column first_session_id uuid,
	add column last_channel text,
	add column last_source text,
	add column last_campaign text,
	add column last_landing_page text,
	add column last_session_id uuid;

alter table customers
	add column attribution_state text,
	add column attribution_basis text,
	add column attributed_at timestamptz,
	add column first_channel text,
	add column first_source text,
	add column first_campaign text,
	add column first_landing_page text,
	add column first_session_id uuid,
	add column last_channel text,
	add column last_source text,
	add column last_campaign text,
	add column last_landing_page text,
	add column last_session_id uuid,
	add column snapshot_occurred_at timestamptz;

-- The same checks on both tables. A row is resolved whole or not at all: an
-- attributed row has both touches, an unattributed row has neither, and the
-- labels keep the caps of the sessions they were copied from.
alter table revenue_events
	add constraint revenue_events_attribution_state check (
		attribution_state in ('attributed', 'unattributed')
	),
	add constraint revenue_events_attribution_basis check (
		attribution_basis in ('user', 'session', 'customer', 'payment')
	),
	add constraint revenue_events_attribution_whole check (
		(attribution_state is null) = (attributed_at is null)
		and (attribution_state is not null or attribution_basis is null)
		and (coalesce(attribution_state = 'attributed', false)
			= (first_channel is not null and last_channel is not null))
		and (first_channel is not null or (first_source is null
			and first_campaign is null and first_landing_page is null
			and first_session_id is null))
		and (last_channel is not null or (last_source is null
			and last_campaign is null and last_landing_page is null
			and last_session_id is null))
	),
	add constraint revenue_events_attribution_labels check (
		first_channel in (
			'direct', 'search', 'social', 'ai_assistant', 'email', 'paid', 'referral'
		)
		and last_channel in (
			'direct', 'search', 'social', 'ai_assistant', 'email', 'paid', 'referral'
		)
		and length(first_source) <= 253 and length(last_source) <= 253
		and length(first_campaign) <= 100 and length(last_campaign) <= 100
		and length(first_landing_page) <= 512 and length(last_landing_page) <= 512
	);

alter table customers
	add constraint customers_snapshot_time check (
		(attribution_state is null) = (snapshot_occurred_at is null)
	),
	add constraint customers_attribution_state check (
		attribution_state in ('attributed', 'unattributed')
	),
	add constraint customers_attribution_basis check (
		attribution_basis in ('user', 'session', 'customer', 'payment')
	),
	add constraint customers_attribution_whole check (
		(attribution_state is null) = (attributed_at is null)
		and (attribution_state is not null or attribution_basis is null)
		and (coalesce(attribution_state = 'attributed', false)
			= (first_channel is not null and last_channel is not null))
		and (first_channel is not null or (first_source is null
			and first_campaign is null and first_landing_page is null
			and first_session_id is null))
		and (last_channel is not null or (last_source is null
			and last_campaign is null and last_landing_page is null
			and last_session_id is null))
	),
	add constraint customers_attribution_labels check (
		first_channel in (
			'direct', 'search', 'social', 'ai_assistant', 'email', 'paid', 'referral'
		)
		and last_channel in (
			'direct', 'search', 'social', 'ai_assistant', 'email', 'paid', 'referral'
		)
		and length(first_source) <= 253 and length(last_source) <= 253
		and length(first_campaign) <= 100 and length(last_campaign) <= 100
		and length(first_landing_page) <= 512 and length(last_landing_page) <= 512
	);

-- The money of one checkout session, for the paid filter of the actors list.
create index revenue_events_session
	on revenue_events (site_id, session_id)
	where session_id is not null;
