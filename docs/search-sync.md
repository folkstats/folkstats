# Import Search Console history (`#446`)

Start with [the owner grant and sandbox check](search-console.md). Search
reporting is optional and separate from visits, sessions, checkout,
revenue, sales and historical traffic. It uses no tracker. It does not
change a Plausible cutoff or attach a term to an account.

## Choose a schedule

An example `site.settings.search_console` in `metrics.config.json` is

```json
{
  "property": "https://shop.example/docs/",
  "coverage": "url_prefix",
  "schedule": "daily",
  "refresh_days": 5
}
```

Omit the section to leave it alone. The object replaces the previous
value. Schedule defaults to `manual` and refresh length to five completed
Pacific days, selectable from one to seven. A site management key can
configure the schedule on an owner-approved boundary. Validate, plan,
review and apply the change. Review the current schedule when authorizing
a grant. Changing hosts or the property requires disconnect first.

With `daily`, an active authorized site queues one refresh each Pacific
day. Switching to manual stops remaining automated work at the next job turn.
A paused run stays paused when daily is re-enabled. Request a manual
refresh or backfill to resume. A requested
backfill runs independently. At least one server must run jobs. Check
`folkstats jobs` and `doctor --site SITE_UUID`. Without a grant no job
contacts Google.

## Inspect available dates and queue a run

Use the approved site UUID and current grant revision. A site read key
can inspect both status commands. The other commands require the owner
session and CSRF in a private environment as in [the owner procedure](search-console.md).
A command never takes a Google key. Pick dates that the preview reports.

```sh
folkstats search-console status SITE_UUID --json
folkstats search-console preview SITE_UUID --revision GRANT_UUID --from 2026-09-01 --to 2026-09-30 --json
folkstats search-console backfill SITE_UUID --revision GRANT_UUID --from 2026-09-01 --to 2026-09-30 --confirm --json
folkstats search-console sync SITE_UUID --json
folkstats search-console refresh SITE_UUID --revision GRANT_UUID --confirm --json
```

Use inclusive dates before today in `America/Los_Angeles`, independent of
the Folkstats site zone. The 486-day local window can include pre-install
history. Google may expose much less history. Preview asks
for finalized dates separately per scope. A missing date is unreported.
It cannot distinguish a day with no impressions from suppressed or absent
history. Allow for provider delay and refresh again for revisions.

Backfill and refresh **queue** the work. Run `sync` again until `done`.
`next_day` is the durable cursor. A concurrent repeat of the same range
does not reset it. Wait for the current range to finish before starting a
different one. Repeating a finished range requests a new revision. A
failed attempt keeps the previous daily row. A successful smaller result
replaces all old pages for that day. Both scopes publish in one transaction
per day. The full requested interval remains in `pending_days` until the
last day commits. Comparisons crossing pending dates are unavailable.
A successful unrelated range cannot certify those dates.

Read `slices` and `pending_days` even after `done`. `reported` means a
daily aggregate was returned, including a possible zero-click row.
`unreported` means there was no returned total. `unavailable` marks AI
history before provider support. The status shows the last complete run
time, latest reported overall date outside pending ranges, delay in
Pacific days, local redactions and caps. The latest date alone cannot
establish contiguous coverage. Check [doctor](doctor.md) for stale,
waiting, blocked or failed imports. Recheck the grant and repeat the
failed range after resolving the cause. Never paste a provider reply into
an issue.

## Terms are temporary and restricted

Only the signed-in owner of an Extended site may make an explicit request
for overall web terms. Use a private terminal, keep logging off and do not
pipe results into an agent, an automated email or a customer embed.

```sh
folkstats search-console terms SITE_UUID --revision GRANT_UUID --from 2026-09-01 --to 2026-09-07 --confirm --include-untrusted
```

The server requests up to 20 top terms for at most 31 days and never saves
them. The response is private and marked no-store. Only short ASCII words
pass. Identifier-like, sensitive and disallowed labels are excluded.
This filter cannot recognize every name or sensitive expression. Treat
every displayed term as untrusted text. Local redaction counts say nothing
about how many queries Google withheld. The provider can include
anonymized searches in totals without including them in the term list.
Do not infer a hidden count, keyword conversions or attributed sales.

## What the numbers cover

Reviewed 2026-12-13 against Google's [query reference](https://developers.google.com/webmaster-tools/v1/searchanalytics/query),
[date and discrepancy notes](https://support.google.com/webmasters/answer/17010575),
[extraction guidance](https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data),
[AI announcement](https://developers.google.com/search/blog/2026/12/search-console-api-ai-platforms)
and [quota guidance](https://developers.google.com/webmaster-tools/limits).

- Every saved scope has provider source `google_search_console`, property,
  connection, day, search type `web`, aggregation, fetch time and coverage.
  `overall` already contains `generativeAi`. Never sum them. AI is available
  from 2026-05-18 Pacific and has no term or position dimension. Missing
  metrics remain null. CTR is a fraction. Never average rates or positions.
- Read independent finalized daily totals using the date dimension, and
  pages separately. A URL prefix uses its exact Google property with
  `byProperty` totals. A Domain property uses an anchored escaped page
  filter selecting the authorized root and its attached children on
  **every** call. Domain totals and all pages use `byPage` results.
  If that distinction cannot be enforced, the operation fails. Property
  and page aggregation can produce different counts.
- Google exposes top rows and documents up to 50,000 rows per day per
  search type with a request limit of 25,000. We fetch up to two pages of
  250 rows from offset zero per day per scope, flagging the 500-row cap.
  Results are not exhaustive even below the cap. Equal click counts can
  arrive in arbitrary order. A repeated provider key fails the import.
  Only approved host and public path pairs survive. Excluded and private
  paths, query strings, fragments, escapes and unsafe labels are dropped
  as whole rows. Scheme collisions on the same host and path are withheld.
  No page labels can be inferred from missing rows. Excluding a label does
  not subtract its traffic from the independently measured total.
- The worker handles one connection-day per turn, every 30 seconds after
  completion. It checks the grant before querying. Each day needs at most
  six Search Analytics requests plus token and property checks. Responses
  are limited to 512 KiB per Search request. Google can still impose load
  or rate limits. Quota errors wait at least 15 minutes, repeated quota
  errors a day, and longer Retry-After values take precedence. Temporary
  errors retry with increasing delay and jitter. After three failed
  attempts the worker stops that run. Interrupted claims expire after 90
  seconds. Disconnect or a new revision invalidates stale work. Recheck a
  denied or revoked grant with the owner before requesting another run.

## Delete a connection's data

Before disconnecting, read `sync` and privately match the site and property
to the current `connection_id`. Stop if you cannot identify a retained ID
with confidence. The active connection
and any retained older connection IDs are separate from the authorization
revision. Confirm only the one to remove.

```sh
folkstats search-console remove SITE_UUID --connection-id CONNECTION_UUID --confirm --json
```

Removal erases that connection's daily results. For an active grant it
keeps a paused cursor so a daily job cannot immediately refill it. Start
a new manual import to resume. Disconnect and revoke Google access
separately. Disconnect stops new requests and prevents use of the retained
results by a later grant. Expiry cleanup runs with jobs and removes days
older than 486 Pacific days, including disconnected results. Backups and
exports follow the operator's separate removal policy.

**Resource evidence.** A disposable PostgreSQL 19 fixture with two sites,
30 days, two scopes and 100 synthetic page labels per slice stored 12,000
page rows. `pg_total_relation_size('search_days')` grew by 303,104 bytes
including indexes and TOAST. Repeated paths and simple numbers compress
well. Actual growth depends on the data. Measure real disk growth separately.
The automated tests use no real site. An owner-authorized comparison of a
completed period against Google's UI under matching filters is still due.

## API reference

Under `/v1/sites/{id}/search-console`, GET `/sync` needs read access to that
site. All other methods below need an owner session and CSRF. Dates are
inclusive Pacific calendar dates and `confirm` must be true where listed.

| Operation | JSON input | Result |
|---|---|---|
| POST `/preview` | revision, from, to | Reported dates by scope |
| POST `/backfill` | revision, from, to, confirm | Sync status |
| POST `/refresh` | revision, confirm | Sync status |
| POST `/terms` | revision, from, to, confirm | Temporary overall terms |
| DELETE `/sync` | connection_id, confirm | Sync status |

A conflict requires checking scope, active work and retry time. If a
provider request fails, read `sync` for the fixed reason before retrying.
The [OpenAPI document](../apps/server/openapi.json) defines the wire formats.
