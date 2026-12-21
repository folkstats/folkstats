# Inspecting Plausible (`#390`)

## Contract checked 2026-12-12

The [Stats API](https://plausible.io/docs/stats-api) reads data with a
Bearer Stats key and a JSON POST to `/api/v2/query`. Its `site_id` is the
domain configured in Plausible. Dates use the site's reporting zone. The
first probe asks for `visitors`, `visits` and `pageviews` by `time:day` over
`30d` or two inclusive dates. Subsequent probes add one of `event:page`,
`visit:source`, `visit:country`, `visit:device` and `visit:utm_campaign`,
then country with page. Goal probes count `events` by day and
`event:goal`, or by day with an exact `event:goal` filter on a requested
display name. The outbound probe combines day, page and `event:props:url`
under the `Outbound Link: Click` goal. A renamed or unconfigured goal can
make this probe inconclusive.

Each request asks for one row, ordered by the first metric descending.
A separate `all` query orders by day ascending to find the earliest
observed traffic. A day with activity is evidence of a row, never proof
of a complete archive. The response echoes the query. Each result carries
ordered dimensions and metrics. Check the echoed site, dimensions,
metrics and filters even when there are no rows. Compare explicit days
using the local date parts of the echoed whole-day endpoints so a change
of UTC offset within the range does not shift a day. Reject a shifted
offset in pagination or an unexpected first sort on the history probe.
The installation chooses the actual endpoints for relative periods.
The inspector asks for `include.imports`
on every v2 read. `meta.imports_included` reports inclusion for that query,
not whether an import exists. A skip reason or warning can indicate that
only native results were returned. The [export guide](https://plausible.io/docs/export-stats)
also distinguishes a dashboard export with optional imported data from
a site settings export of native history.

The [Sites API](https://plausible.io/docs/sites-api) documents read access
with a Stats key. GET `/api/v1/sites/:site_id` returns the domain and
reporting timezone. GET `/api/v1/sites/goals?site_id=...` returns goals
with display names and pagination metadata. Only a complete catalogue
can establish absence. These reads use v1 paths independently of the
Stats API version.

The [legacy Stats API](https://plausible.io/docs/stats-api-v1) documents GET
`/api/v1/stats/timeseries` with `site_id`, `period=30d` or `period=custom`
and comma-separated dates, `interval=day`, comma-separated metrics and
`with_imported=false`. Rows in `results` have a date and named counts.
Only a missing v2 route (404 or 405) prompts this one fallback. Those
statuses alone cannot prove the installation runs v1. A successful daily
read says nothing about v1 joint reports.

The [dashboard FAQ](https://plausible.io/docs/dashboard-faq) describes
sampling on some large views. Neither Stats reference specifies a sampling
indicator. Keep sampling unknown even on a successful read. Check the
installation and compare aggregates before relying on the result.

## Reading the result

Supply an HTTPS origin without a path and an ASCII source domain. HTTP
is limited to loopback for local testing. The CLI never follows a redirect,
writes a file, or contacts Folkstats. It reads `PLAUSIBLE_API_KEY` only from
the environment. The origin receives that key, so **verify the operator's
origin before running**. Neither command line flags nor a project config
file are a place for a key.

The site field is the requested identity. The v2 reply must agree. A
conflicting Sites response fails inspection. If the Sites endpoint is
unavailable, the CLI can still inspect reports. Give `--time-zone` to
supply an IANA fallback. It is labelled operator and never changes the
provider query. An absent zone or earliest day is null in JSON.

The report status applies to this exact probe and range.

- `readable` means a row with activity. `empty` means a valid result with
  no observed activity. Neither establishes that every day is present.
- `missing` requires absence from a complete goal list. The inspector
  reads just the first page. With a further cursor or an unavailable list,
  a goal it cannot find has `configured: null`. A configured goal can
  return no events. Pass up to five `--goal` display names. Results use
  `goal_1`, `goal_2` and so on, in order. Goal names, row labels, counts,
  provider messages and warning details stay out of both outputs.
- `denied` means 401 or 403. `throttled` means 429. `redirect` stops
  the run. `unsupported` means the request was refused with 400, 404,
  405 or 422. It can reflect a bad site or range too. `unobservable`
  covers other failures, invalid answers and combinations never checked.
- The imports column distinguishes included, excluded and unknown.
  A warning flags skip or warning metadata. Missing metadata cannot
  establish native completeness, an absence of imports or exact counts.

Expect up to 17 reads, each limited to ten seconds and 256 KiB of decoded
response. A v1 result covers only the daily report. Exit 2 means invalid
options or missing access in the environment. Exit 1 means the first
report failed, identity conflicted, or inspection was interrupted. Read
the individual statuses even on exit 0. No result is approval to import.

## Owner-run read-only smoke check

Use an existing, privately supplied Stats key in the process environment.
Replace the reserved example origin and domain, choose a short known
interval, and use an actual goal display name. Run on the operator's
machine with the CLI from a built checkout.

```sh
node packages/cli/dist/main.js migrate plausible inspect \
  --base https://stats.example --site shop.example \
  --from 2026-10-01 --to 2026-10-07 --goal Signup --json
```

Compare the zone, first observed day, activity and missing goals with the
site settings and the same dates in the provider dashboard. Check import
and sampling warnings there. Repeat with a configured goal with no
activity and an absent name. Stop on denied access, throttling or a
different site. Never paste the key or raw output into a ticket.

## Evidence and limits

The CLI tests use a loopback fake with synthetic response envelopes and
an independent Folkstats listener. They assert the request shapes, no writes,
no forwarded redirect, no contact with Folkstats and no disclosure of planted
text. Mutating the redirect, response cap, access fallback, pagination and
output checks broke the tests. The fake has no analytics engine and
checks none of the real population. It cannot establish support on a
particular installation, its quotas, data retention, sampling, or the
correctness of the stored totals. Changes to access, goals, settings,
data, imports or the deployed API can invalidate an earlier observation.
Reconciliation belongs to `#402`.

## Planning reads (`#397`)

Checked the [v2 Stats reference](https://plausible.io/docs/stats-api) on
2026-12-12. For the [migration plan](migration.md), request
`include.total_rows` and check `meta.total_rows` at each offset. Order by
all requested dimensions ascending so ties in counts do not move a page.
An ungrouped period orders by visitors descending. Filter on each goal by
display name because `event:goal` cannot be a sort key. Use both events
and visitors for goals and outbound links.

The planner compares each raw dimension in the requested order, including
the last row of one page against the first of the next. It checks every
resolved timestamp against the reporting zone's offset at that instant.
The autumn clock change in Oslo can give the beginning of a range an
offset of `+02:00` and the end `+01:00`. Date-only echoes use the source's
verified local dates.

Checked the [Sites API pagination rules](https://plausible.io/docs/sites-api#pagination)
on 2026-12-12. For a plan the CLI follows the goal catalogue's `after`
cursor until null, keeping the site and default page size of 100. A loop,
repeated goal, warning or broken continuation stops the plan. These reads
share its request budget. Inspection still probes only the first page.

The CLI requests 100 rows at a time, one request in flight, with at most
200 reads per plan including metadata. The ten-second and 256 KiB limits
apply per response. No redirects or automatic retries. Stop on 429 and
check the installation's quota before repeating. The planner requires
the Sites API for identity and timezone even for a v1 fallback. A 404 or
405 on the first v2 daily query permits the legacy daily request described
above. All other combinations stay unsupported under v1.

Validate the echoed query, lengths, dates, counts and unique report keys.
A repeated key, changed row count, warning, truncated page or failed read
invalidates the plan. A refused optional combination at its first offset
is an explicit omission. No claim is made about invisible changes between
pages. The fake exercises 205 tied page rows with a missing day. No live
source or quota was tested.

A destination becomes a lowercase host and simple path in memory. Drop
the query and fragment, reject credentials, non-default ports and labels
outside the shared historical allowlist. Reject colliding keys after this
step because distinct clickers cannot be merged safely. The CLI withholds
all labels, raw responses and destinations from terminal and JSON output. Public-looking
paths can still contain private references, so check the site's conventions
before using a real source.

## Staging (`#398`)

The operator's CLI repeats the bounded reads for both staging and
activation. Each pass gets its own 200-read budget. Supply the same
arguments and keep the provider key in the environment. The server only
receives reviewed aggregate evidence, including public labels, and the
source domain. Never send the raw provider payload or an origin with
credentials. A goal day with incomplete evidence across the selected goals
is omitted. See [the migration and recovery steps](migration.md).
