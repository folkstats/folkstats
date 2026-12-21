-- A refund names a payment intent. A subscription payment is stored under
-- the invoice it paid (#336). Keep each distinct edge for the life of the
-- site. A second edge can come after the first has already released money.
-- No customer, metadata, event body or invoice amount belongs to an edge.
create table revenue_payment_links (
    site_id uuid not null references sites(id) on delete cascade,
    provider text not null check (provider ~ '^[a-z][a-z0-9_]{0,31}$'),
    livemode boolean not null,
    payment_ref text not null check (payment_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
    invoice_ref text not null check (invoice_ref ~ '^[A-Za-z0-9._:-]{1,255}$'),
    received_at timestamptz not null,
    primary key (site_id, provider, livemode, payment_ref, invoice_ref)
);
create index revenue_payment_links_invoice
    on revenue_payment_links (site_id, provider, livemode, invoice_ref, payment_ref);

-- Only linked scaled rows keep the original intent. It identifies exactly
-- which rows go back on hold if the link becomes ambiguous. The column is
-- nullable with no default, so the brief exclusive lock rewrites no rows.
-- The existing revenue_events_scaled index finds rows by invoice.
alter table revenue_events add column linked_payment_ref text;

-- A direct payment wins. Without one, return the only linked invoice, the
-- original id if no link exists, or null if there is more than one choice.
-- The same decision serves writes, releases and the live reasons for holds.
create function revenue_payment_target(s uuid, p text, live boolean, ref text)
returns text language sql stable strict as $$
    select case when count(*) = 0 or exists (
        select 1 from revenue_events
        where site_id = s and provider = p and livemode = live
            and movement = 'payment' and provider_object_id = ref
    ) then ref when count(*) = 1 then min(invoice_ref) end
    from (
        select invoice_ref from revenue_payment_links
        where site_id = s and provider = p and livemode = live and payment_ref = ref
        limit 2
    ) links
$$;
