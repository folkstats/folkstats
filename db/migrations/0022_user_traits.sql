-- The traits of a user on a site (issue #178).
--
-- An identify (#83) may carry a few facts about the account, such as its
-- plan, to help read the account's journey (#74). A site declares which
-- traits it accepts in `trait_keys`, a key of `sites.settings` that needs no
-- column, and a trait with another key, or a value that holds an email
-- address on a site that does not allow it (`traits_allow_email`), is dropped
-- and counted (`ingest_drops`, migration 0017). What is kept is stored here.
--
-- Stored fields, and why each is stored.
--   user_traits.site_id     the site the identify named. A trait belongs to
--                           one site and is read with it, so it never reaches
--                           another site. The rows go with the site
--   user_traits.user_id     the site's own id for the account, 1 to 256
--                           characters, like identity_links.user_id. The
--                           journey of a user reads the user's traits by it.
--                           It is never joined on a visitor id
--   user_traits.key         a key on the site's allowlist when it was
--                           written, 1 to 64 characters. The site chose it
--   user_traits.value       the latest value, as text, at most 200
--                           characters. A number or a boolean is stored as
--                           the text JSON gives it. Text the site's backend
--                           or, from the browser, its visitor wrote. Shown as
--                           text and never as markup
--   user_traits.source      `backend` (through `POST /v1/identify` with a
--                           key) or `browser` (an identify on `POST /api/event`
--                           with a proof). The proof covers the user id and
--                           not the traits, so a browser value is the
--                           visitor's word. It never replaces a backend value,
--                           and a reader can tell the two apart
--   user_traits.updated_at  when the identify that wrote the value came, so
--                           a reader can tell an old value from a new one
--
-- One row is the latest value of one key for one user on one site, so the
-- table holds at most one row a key and keeps no history. No address, user
-- agent, visitor id or session is stored here.
--
-- The key's widest entry is about 1,340 bytes: 16 of the site, 256
-- characters of the user id and 64 of the key at four bytes each, with their
-- length words and padding. A btree entry holds at most 2,704 bytes (#158).
--
-- Locks. A new table, which no running query reads. The foreign key takes a
-- SHARE ROW EXCLUSIVE lock on sites until the migrations commit, which they do
-- at boot, before the server takes events.

create table user_traits (
	site_id uuid not null references sites (id) on delete cascade,
	user_id text not null,
	key text not null,
	value text not null,
	source text not null,
	updated_at timestamptz not null,
	primary key (site_id, user_id, key),
	constraint user_traits_user_id_length check (
		char_length(user_id) between 1 and 256
	),
	constraint user_traits_key_length check (
		char_length(key) between 1 and 64
	),
	constraint user_traits_value_length check (char_length(value) <= 200),
	constraint user_traits_source check (source in ('backend', 'browser'))
);
