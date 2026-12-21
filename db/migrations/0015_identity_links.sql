-- Identity links with the account as the root (issue #79).
--
-- The visitor hash collides for people behind one network, so it never joins
-- two people. A journey, a funnel and money belong to the site's own user id
-- when one is known, and a session is tied to a user only by a proven
-- identify (#83 builds the two ways to make one). See "The account is the
-- root" in docs/architecture.md.
--
-- Stored fields, and why each is stored.
--   identity_links.session_id  the session the link covers. A link covers the
--                              events of that session and of no other, and a
--                              session has one user at most, so it is the key.
--                              A link always names a stored session of its own
--                              site, which the foreign key on the session and
--                              the site together holds
--   identity_links.site_id     the site of the session. The actor of an event
--                              is read with the site and the session both, so
--                              a link never reaches across sites
--   identity_links.visitor_id  the visitor id the session started under, the
--                              16 byte hash the session row holds already. It
--                              is kept on the link so that the links of one
--                              visitor id are found without a join on events,
--                              which is how a second user on it is seen
--   identity_links.user_id     the site's own id for the account, text the
--                              site sent, 1 to 256 characters, like
--                              events.user_id. It is the actor of the events
--                              of the session, for journeys (#74), funnels
--                              and money. Shown as text and never as markup
--   identity_links.linked_at   when the link was made, so a journey can show
--                              when a person signed in
--   identity_links.proof       how the identify was proven, `backend` (the
--                              site's backend with a secret key) or
--                              `browser_proof` (a proof made by the site's
--                              backend and sent from the browser). A link
--                              with any other proof is not made
--   shared_visitors.site_id    the site of the visitor id. A mark on one site
--                              says nothing about another
--   shared_visitors.visitor_id the visitor id that was linked to two
--                              different users. After the mark no identify
--                              links anything on it, so fifty user ids on one
--                              visitor id merge nothing. A visitor id lasts
--                              one day, and so does what the mark stops
--   shared_visitors.marked_at  when the second user's identify came
--
-- Not stored. The reset mark of an event (`reset` in the body of
-- `POST /api/event`) is read at ingest to end the visitor's open session and
-- is then dropped.
--
-- Locks, seen with pg_locks on Postgres 19 on 2026-12-09. The two tables are
-- new and empty. The unique constraint on sessions (id, site_id) builds an
-- index over every session and takes an ACCESS EXCLUSIVE lock on sessions.
-- The foreign keys take a SHARE ROW EXCLUSIVE lock on sessions and on sites.
-- All of them are held until the migrations commit, which they do together
-- in one transaction. The migrations run at boot, before the server takes
-- events, so no event is turned away, but the boot waits for the build. How
-- long the build takes at the 5 million event scale was not measured. The
-- sessions table holds one row a visit, far fewer than events has.

-- The target of the link's foreign key, so a link names a session of its own
-- site. The id is unique already, so this holds no row back.
alter table sessions
	add constraint sessions_id_site_unique unique (id, site_id);

create table identity_links (
	session_id uuid primary key,
	site_id uuid not null,
	visitor_id bytea not null,
	user_id text not null,
	linked_at timestamptz not null,
	proof text not null,
	constraint identity_links_visitor_id_length check (
		octet_length(visitor_id) = 16
	),
	constraint identity_links_user_id_length check (
		char_length(user_id) between 1 and 256
	),
	constraint identity_links_proof check (
		proof in ('backend', 'browser_proof')
	),
	-- A session's links go with it, and a site's sessions go before the site.
	constraint identity_links_session_site_fkey
		foreign key (session_id, site_id)
		references sessions (id, site_id) on delete cascade
);

-- The links of one visitor id, to see a second user on it.
create index identity_links_site_visitor
	on identity_links (site_id, visitor_id);
-- The sessions of one user, for the journey of an account (#74) and for
-- deleting a user's links (#104).
create index identity_links_site_user on identity_links (site_id, user_id);

create table shared_visitors (
	site_id uuid not null references sites (id) on delete cascade,
	visitor_id bytea not null,
	marked_at timestamptz not null,
	primary key (site_id, visitor_id),
	constraint shared_visitors_visitor_id_length check (
		octet_length(visitor_id) = 16
	)
);
