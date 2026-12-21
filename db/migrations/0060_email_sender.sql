-- #22. One installation, one pinned sender and a sealed registry of inboxes.
-- Public site settings contain only grants by opaque recipient id.
create table email_sender (
  singleton boolean primary key default true check(singleton),
  ciphertext bytea not null, nonce bytea not null,
  tag bytea not null, key_version integer not null
);
