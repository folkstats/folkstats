-- The previous identify secret of a site (issue #83).
--
-- A site's backend signs the proof of a browser identify with the site's
-- identify secret (#55). A rotation used to replace the secret at once, so
-- every proof the backend had already put in a page stopped working. Since
-- #83 the secret a rotation replaces still checks a proof for 24 hours, and
-- then the first read clears it. A second rotation within those 24 hours
-- replaces it with the secret it replaces, so at most two secrets check a
-- proof. A rotation for a secret that leaked can drop it at once.
--
-- Stored fields, and why each is stored.
--   site_identify_secrets.previous_ciphertext   the secret the last rotation
--                                               replaced, sealed as the
--                                               current one is, with
--                                               AES-256-GCM under
--                                               METRICS_ENCRYPTION_KEY and the
--                                               site's id. Not a hash, because
--                                               the server reads it back to
--                                               check a proof
--   site_identify_secrets.previous_nonce        its 12 byte nonce
--   site_identify_secrets.previous_tag          its 16 byte tag
--   site_identify_secrets.previous_key_version  which encryption key sealed it
--   site_identify_secrets.previous_until        when it stops checking a
--                                               proof, 24 hours after the
--                                               rotation. The server checks
--                                               the time on each read, and
--                                               the first read past it
--                                               clears all five columns. A
--                                               rotation that drops the
--                                               previous secret leaves them
--                                               empty
--
-- Either all five are set or none is. A site that has never rotated has
-- none. No address, user agent, user id or proof is stored.
--
-- Locks. Adding nullable columns with no default and a check that holds for
-- every row with all five null changes no row. The table has one row a site.

alter table site_identify_secrets
	add column previous_ciphertext bytea,
	add column previous_nonce bytea,
	add column previous_tag bytea,
	add column previous_key_version smallint,
	add column previous_until timestamptz,
	add constraint site_identify_secrets_previous_whole check (
		(
			previous_ciphertext is null
			and previous_nonce is null
			and previous_tag is null
			and previous_key_version is null
			and previous_until is null
		)
		or (
			previous_ciphertext is not null
			and length(previous_nonce) = 12
			and length(previous_tag) = 16
			and previous_key_version >= 1
			and previous_until is not null
		)
	);
