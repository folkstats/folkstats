-- One replaceable, independent total per local date and currency. No
-- transaction reference, customer, visitor, session, provider or free text.
create table daily_sales (
 site_id uuid not null references sites(id) on delete cascade,
 day date not null check (day between date '2000-01-01' and date '2100-12-31'),
 currency text not null check (currency ~ '^[A-Z]{3}$'),
 time_zone text not null check (length(time_zone) between 1 and 64),
 revision integer not null check (revision >= 1),
 sales integer not null check (sales between 0 and 99999999),
 refunds integer not null check (refunds between 0 and 99999999),
 gross_minor bigint not null check (gross_minor between 0 and 9999999999999),
 refunded_minor bigint not null check (refunded_minor between 0 and 9999999999999),
 check (sales > 0 or gross_minor = 0),
 check (refunds > 0 or refunded_minor = 0),
 primary key(site_id, day, currency)
);
