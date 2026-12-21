# Changelog

One version covers the server image, CLI, Node SDK and web module.
The entries below describe proposals until the owner publishes them.

## 0.0.0

Development rehearsal only. No package or image has been released.

### If you installed an earlier version

There is no earlier published version. For a development checkout from
before the rename, follow the [Folkstats upgrade notes](docs/operations.md#upgrading-an-existing-checkout-to-folkstats)
before starting Compose. Keep development data on disposable installations.

For existing development data, rehearse the [upgrade and rollback
procedure](docs/operations.md#upgrade-and-rollback) on an isolated
restore. Keep a verified backup, the old image, configuration and
encryption key. Stop writers and use matching builds for the server,
dashboard and CLI. Compose runs the migration step before startup.
Migration 0065 locks the event table for two passes over its partitions.
Migration 0066 adds an optional purpose to saved funnels. It locks the
funnels table to check the new constraint. Existing funnels stay generic
and keep their revisions. Select a primary path in **Data views → Funnels**.
Migration 0067 gives the database a stable local workspace identity and
validates references from sites and the optional owner. Back up first.
Local installations keep their credentials and need no Cloud account.
Verify the migration ledger and health before resuming writes. Rollback
requires the matching backup and previous image.

Compose raises Postgres shared buffers from 256 to 384 MiB (`#283`).
Allow for database downtime during the upgrade. Compose recreates the
database container and keeps its volume. This setting adds no migration.

Review both privacy drafts again. Retaining declared crawler events
requires an explicit choice. Existing sites continue their previous
collection policy. The optional trait cleanup requires a separate
confirmation and permanently removes disallowed values.
