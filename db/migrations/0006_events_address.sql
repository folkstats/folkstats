-- The page address of an event (issue #32). Until now an event kept no
-- address. This file adds what survives from one, after the cleaning rules in
-- "The event" in docs/architecture.md have run. The cleaning happens before
-- the row is written, so none of these columns can hold a query string, a
-- fragment, a user name, a port or a path parameter. They are all
-- nullable or defaulted, because rows written before this file, and custom
-- events sent with no address, have none. The table is partitioned, and an
-- added column is added to every partition.
--
-- Stored fields, and why each is stored.
--   hostname       the host of the page, in lower case with no port and no
--                  trailing dot. A site holds several host names (the apex,
--                  www, a subdomain), and a report by page needs to say which
--   path           the path of the page, without a query, a fragment or a
--                  path parameter, at most 512 characters, in the form that
--                  packages/core's cleaning function makes. Top pages, entry
--                  and exit pages and funnels by page need it. Text a
--                  visitor wrote, always written as a bound value
--   params         the values of the allowed query parameters only (the five
--                  utm_ ones, ref and source, and a site's own extra names),
--                  as a flat object of text, each value at most 100
--                  characters. Campaign reports and source classification
--                  (#43) read them. Never any other parameter
--   has_click_id   whether an ad click id (gclid, fbclid, msclkid or ttclid)
--                  was in the address, as a yes or no. Paid traffic can be
--                  told without keeping the id, which is never stored
--
-- The referrer is cleaned the same way and is still not stored. Its host
-- belongs to #43.

alter table events
	add column hostname text,
	add column path text,
	add column params jsonb not null default '{}'::jsonb,
	add column has_click_id boolean not null default false,
	add constraint events_params_object check (jsonb_typeof(params) = 'object'),
	add constraint events_path_length check (path is null or length(path) <= 512),
	add constraint events_path_starts check (path is null or left(path, 1) = '/'),
	add constraint events_address_together check ((hostname is null) = (path is null));
