-- The owner of the install and the owner's sessions (issue #47).
--
-- An install has one owner in version 1. The owner is made once, by the claim
-- with the bootstrap token, and signs in with an email and a password. A
-- session is a random token in a cookie. Only the SHA-256 of the token is
-- stored, so a copy of the database does not hold a cookie that works.
--
-- Stored fields, and why each is stored.
--   owner.id              always 1. The check makes a second owner impossible,
--                         so two claims at once cannot both succeed
--   owner.email           what the owner signs in with. Lower case. It is the
--                         owner's own address and never a visitor's
--   owner.password_hash   the argon2id hash of the password, with its salt and
--                         parameters, in the PHC string form. Never the
--                         password
--   owner.created_at      when the install was claimed
--   owner.updated_at      when the email or the password last changed, which
--                         the password reset command does
--   owner_sessions.token_hash    the SHA-256 of the session token in the cookie.
--                                The server hashes the cookie and looks it up
--   owner_sessions.owner_id      the owner the session belongs to. Deleting the
--                                owner deletes every session
--   owner_sessions.csrf_token    the token a write signed in with this session
--                                must carry. One per session. It works only
--                                together with the session's cookie
--   owner_sessions.created_at    when the owner signed in
--   owner_sessions.last_seen_at  when the session was last used, to the minute,
--                                so the owner can see a session that is not in
--                                use
--   owner_sessions.expires_at    30 days after the sign-in. A session past it
--                                is refused and removed at the next sign-in
--
-- No address and no user agent is stored with a session.
create table owner (
	id smallint primary key default 1 check (id = 1),
	email text not null check (email = lower(email) and length(email) between 3 and 254),
	password_hash text not null check (password_hash like '$argon2id$%'),
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);

create table owner_sessions (
	token_hash bytea primary key check (length(token_hash) = 32),
	owner_id smallint not null references owner (id) on delete cascade,
	csrf_token text not null,
	created_at timestamptz not null default now(),
	last_seen_at timestamptz not null default now(),
	expires_at timestamptz not null
);
