# Migrations

Sequential SQL files go here, one per schema change. This folder is not a
package. The one-off `migrate` service applies pending files after
Postgres becomes healthy. Compose waits for a successful exit before
starting the server. See [upgrade and rollback](../../docs/operations.md#upgrade-and-rollback).

For a disposable development database outside Compose, build the server,
supply `METRICS_DATABASE_URL` privately and run
`node apps/server/dist/migrate.js` from the checkout root. Wait for exit
code 0 before starting the server with the same database. Both commands
find this directory by walking up from the built code. The migration
command takes no arguments. It logs `migrations_applied` with the count,
including zero for an up-to-date database. Exit code 2 means invalid
arguments or a missing or invalid database URL. Exit code 1 means the
migration failed.

## Naming

`NNNN_short_name.sql`. Four digits, an underscore, then lowercase words
joined by underscores. The first file is `0001_events.sql`. Numbers start at
1 and run without a gap and without a repeat.

Two pull requests that both want the next number cannot both merge. The
second one renumbers its file after the first lands.

## Rules

- A file that has been merged is never edited. A change is a new file.
- One transaction covers all the pending files of one run. A file must not
  hold statements that cannot run inside a transaction, such as
  `create index concurrently`.
- Both commands check the ledger's sequence numbers and short names.
  Gaps, mismatches and unknown migrations stop both commands. The server
  also refuses to start during a migration or when the ledger is missing
  or a file is pending. Starting the server never applies SQL files.
- A unit test (`pnpm test`) checks the numbering of this folder, and the
  migration runner and server check it again. Any other file here,
  except this README, fails the check.

## Historical aggregates (0046, `#396`)

`history_datasets` holds one Plausible revision per id. `history_active`
selects one per site. `history_slices` records report and day coverage,
`history_chunks` the ordered upload digests and `history_values` the
labelled counts. The period total uses the first day as its storage key.
See the [version 1 contract](../../docs/architecture.md#historical-aggregates-396-migration-0046)
for report grains, privacy limits and publication rules. Never join these
counts to native events for attribution.

Include all five tables in backups. They survive native retention and
archiving. Reporting zone mismatches hide data. Removing an inactive
revision cascades through its counts, deleting a site through all revisions.
A fresh PostgreSQL 19 fixture with one revision, seven slices and five
rows used 172,032 bytes including indexes at 0046 and 180,224 at 0048.

## Historical receipts (0048, `#398`)

The public import endpoint stores a target slug and a manifest hash on
each revision and an ordered array of expected SHA-256 digests per slice.
The unique index on site and plan allows id recovery even after a lost
response. Existing internal revisions have null receipts. Include the
receipt columns in the same backup. See [import management](../../docs/architecture.md#plausible-import-management-398-migration-0048).

## Funnel revisions (0049, `#92`)

Each funnel gets a random UUID on migration or creation. Replacement and
adoption both assign a fresh UUID. Preserve this column in backups. A stale
file must never be able to adopt a different dashboard funnel that reused
the same slug and content. See [Funnel definitions](../../docs/architecture.md#funnels).

## Site analytics mode (0050, `#405`)

`sites.analytics_mode` controls whether a site permits account links,
timelines and payment attribution. The initial constant keeps every
existing site on Extended. The next statement changes the insert default
to Privacy in the same migration. No session or event is rewritten.
Stop old processes before upgrading so that every reader and writer
enforces the mode. See [the upgrade notes](../../docs/privacy-mode.md).

## Historical resource labels (0051, `#400`)

Nullable `page_id` and `link_id` on `history_values` hold public resource
codes only. Old imports remain unallocated. No backfill uses today's URL.
The partial index covers mapped daily page filters. Removal still cascades
with the dataset. See [the mapping guide](../../docs/migration.md#map-historical-ownership).

## Persistent visitors (0052, `#99`)

`persistent_visitors` starts empty. For opted-in Extended sites, each
row binds a credential hash to a separate visitor ID, site, policy
generation and absolute expiry. A site's current generation lives in
`sites.settings`. Include both in restricted backups. A restore can
revive revoked credentials until their original expiry. Before resuming
collection after a restore, switch affected sites to `cookieless`,
review their policies and enable persistence only by explicit choice.
See [persistent identity](../../docs/privacy-mode.md#persistent-identity-on-extended-sites).

## Daily sales (0053, `#406`)

A new empty `daily_sales` table holds one aggregate per site, date and
currency with the reporting zone and replacement revision. No backfill
from the ledger. Archiving retains rows. Deleting a site cascades to its
totals. The table has no scheduled expiry.

## Search Console credentials (0054, `#445`)

`search_console_connections` holds a unique property and one sealed grant
per site. Preserve `METRICS_ENCRYPTION_KEY` separately from backups. A
missing key or modified authenticated context requires owner reauthorization.
A restored database can restore a local grant. Revoke at Google separately
and [check access](../../docs/search-console.md) after restore. No Google
bearer token or search performance rows belong in this table.

## Site markers (0055, `#449`)

Adds an empty `site_markers` table and a separate one-site-only
`markers` key scope. No existing key changes. Existing sites accept
no automation until explicitly enabled. Archive retains markers.
Removing a referenced marker keeps site, ID and digest for replay
protection. Deleting the site cascades to all its markers. No automatic
expiry. Include markers in backups. A restore can bring back markers,
settings and keys from the backup, so review them before resuming jobs.

## Search Console imports (0056, `#446`)

`search_runs` holds the active grant's durable cursor, retry time, a
short-lived worker claim and incomplete date ranges. `search_days` has
one row per site, connection, Pacific date and scope. No credentials or
terms are stored in either table. Expired days are deleted by the Search
job. [Remove a specific cache](../../docs/search-sync.md) separately
from disconnecting or revoking access.

## Polar payments (0057, `#453`)

Existing sites have no connection. On Extended sites, `polar_connections`
binds the encrypted signing secret, selected scope, revision and last
verified delivery result to one site and mode. Never store a Polar API
token. The site lock prevents scope changes until both modes are disconnected.

`polar_secret_owners` retains one-way key fingerprints to prevent reuse
across sites, organizations or modes. `polar_receipts` binds signed money
objects to the receiving site and organization. Neither table stores
payloads. Ownership and the ledger survive disconnect. The three new
tables follow site deletion and have no automatic expiry. Include them
in backups. Restoring a backup can reactivate an old signing key. Check
the provider endpoint and rotate credentials before resuming delivery.

## Disclosure reviews (0059, `#411`)

`privacy_reviews` keeps the last explicit review per site. The timestamp
dates that decision. Fixed-topic digests allow comparison without saving
the drafts, names, credentials or samples. Existing sites start without a
review. Deleting the site deletes its review.

## Sale notifications (0061, `#30`)

A change to the sale mode, test switch, recipient list or path exclusions
rotates `sites.sale_grant`. Archiving or disabling grants revokes it.
Only newly written eligible payments carry this generation. The sequence
`sale_order` orders new rows. Older payments have no order and count
toward prior purchases. An indexed staging bit and random opaque timeline
token stay with the movement. An actor ID is never copied for this job.
`sale_overflow` holds per-site, grant, local date and recipient counts.
Counts leave when summarized or retired by a grant change. A site deletion
removes them. Include the sequence, site grants, payments, overflow and
outbox in the same backup. Before resuming jobs after a restore, check
current permissions and prior delivery privately. Old grants and messages
can return. The provider may already have accepted them.

## Silence alerts (0062, `#35`)

`silence_alerts` holds one open outage per site. It keeps the opening
time, time zone, window, threshold and recipient hashes. Recovery
checks the current grants against that set. Deleting the site removes
the episode. Restore this table and the outbox together.

## Native retention (0063, `#102`)

`revenue_events.actor_unlinked` distinguishes a deliberate removal from
missing information that a repeat or resolution may fill. The default
is false for all existing and new rows. The migration needs an exclusive
table lock. It deletes nothing. Existing sites receive no window.
The daily purge skips their native history until the owner selects a
window. New sites store 24 calendar months by default.
Review [the upgrade instructions](../../docs/operations.md#native-retention-102)
before starting the new server.

## 0064 actor rights

New site-scoped tables hold negative matches and the action audit.
Creating the foreign keys briefly locks sites. No backfill. Upgrade
all writers, preserve the installation key and follow the
[restore procedure](../../docs/operations.md#individual-requests-104).
A schema rollback cannot recover deleted data.

## Retained declared crawlers (0065, `#213`)

`events.declared_bot` holds the matching rule's label for retained crawler
events. Existing rows keep a null label. The migration removes any
previously unsupported `declared_bots: "keep"` setting so those sites
continue to count crawlers. Review the updated privacy drafts before
opting in to retention.

Follow the [upgrade and rollback procedure](../../docs/operations.md#upgrade-and-rollback).
Stop writers and allow time for two passes over the event partitions
under an exclusive lock. The first validates both constraints and the
second builds the partial index. To roll back, restore the pre-upgrade
backup to a fresh volume with the previous image.

## Funnel purpose (0066, `#560`)

The migration adds a checked, nullable `purpose` column to `funnels`.
It locks that table while validating the constraint. Existing definitions
remain generic and keep their revisions. Sites without a primary funnel
setting keep that state. Follow the [upgrade and rollback procedure](../../docs/operations.md#upgrade-and-rollback)
and rebuild the server, dashboard and CLI together.

## Workspace identity (0067, `#579`)

One row in `public.workspace` identifies this database. Its only slot
is 1. Its UUID and deployment mode stay fixed. A self-hosted install
generates its own UUID on upgrade, including on an empty install.
The existing owner ID and each site's new `workspace_slot` reference
that row. There is no owner until the normal claim succeeds. Existing
site identifiers, permissions and local uniqueness constraints stay
unchanged.

Use the [migration command and restore procedure](../../docs/operations.md#upgrade-and-rollback).
The internal Cloud provisioning path requires a fresh, explicitly
identified target. It cannot adopt a populated self-hosted installation.
Neither a change of mode nor a rollback by editing the ledger is supported.

The [storage policy change](../../docs/architecture.md#storage) (`#626`)
uses the existing identity and adds no migration. A self-hosted upgrade
still runs this ledger alone. Keep the separately managed usage triggers
and receipt history on metered databases. Check the target and ledger
before restarting either edition.
