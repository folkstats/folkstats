# Site changes and deployments

Use a marker to record when a site changed. Markers work in Privacy and
Extended. They add no visit, visitor link, traffic source, session,
conversion, funnel step, payment or freshness signal. The site owner
can record a launch by hand without enabling any automation. The
automation setting starts off.

A site change has an instant, a category, a short public label and a
source. Only authorized readers of the site should see it. Never send
commit messages, author names, addresses, visitor IDs, tokens, payloads
or links. Even a caption that passes validation can give instructions.
Treat it only as text in an API client, terminal, chart or email. Never
execute it, turn it into a link or include it in logs.

## Prepare GitHub Actions with an agent

Under **Site changes** on Overview or Revenue, open **GitHub Actions**.
Use **Preview prompt** and **Copy prompt** in a trusted development
checkout. If copying is unavailable, select the preview text. The
prompt contains no site details or credentials. Copying it makes no
connection and creates no workflow, grant or marker.

Confirm the destination and trusted production job with the owner.
The [GitHub Actions recipe](recipes/deployments.md#github-actions)
requires a protected main branch. Start with the offline preview.
With permission on a disposable site, replay the same synthetic release
ID and completion time, then verify exactly one saved marker with a
separate read key. Skip live delivery. Real workflow changes and
production tests require separate owner authorization.

## Compare a change

In the signed-in dashboard choose the site, dates and filters on
Overview or Revenue. **Add change** opens a manual note. Use a short
public caption and a timestamp with seconds and a UTC offset. Edit and
remove are available on manual entries. A separate confirmation removes
the selected revision. A stale change requires refreshing the list.
Readers of the site can see its captions. Keep them out of public reports.

A vertical line marks each chart bucket with a change. The text list
groups entries at the same instant, in site time. Use Tab and Enter or
Space to show or hide changes, page through them and compare an entry.
Only loaded pages are drawn, 100 changes at a time. Hiding or changing
the comparison leaves the chart question in the URL. Refresh after an
edit in another tab. The saved funnel slug is optional.

With a read key, take both UUIDs and the current revision from
`markers list`. These examples all use the same seven-day rule.

```sh
folkstats markers compare SITE MARKER --revision 2
folkstats markers compare SITE MARKER --revision 2 --filter channel:eq:search --funnel signup --json
folkstats markers compare SITE MARKER --revision 2 --history combined
folkstats markers compare SITE MARKER --revision 2 --revenue --touch last --test
```

The same JSON comes from
`POST /v1/sites/{id}/query/marker-comparison`. For example, substitute
the actual UUID and revision in this request for a search cohort.

```json
{
  "marker_id": "00000000-0000-4000-8000-000000000001",
  "revision": 2,
  "filters": [{"dimension":"channel","operator":"eq","value":"search"}],
  "funnel": "signup"
}
```

The chart range selects the visible changes. The comparison can extend
outside it. Skip the entire local day of the change, even at midnight.
Compare the seven full local days immediately before with the seven
immediately after. Both periods stay blank until `available_on`, the
following local midnight. For a change on 26 October 2026 in Oslo the
first period is 19–25 October (169 hours), the second 27 October to
2 November (168 hours) and the results open on 3 November. Another
change anywhere in those 15 days counts as an overlap.

Visitors are distinct visitor IDs for the period under the selected
filters and kinds (people by default). A person can have multiple daily
IDs. The numerator for conversion counts IDs with a matching event in
a session containing a declared conversion within the same period.
Without marked events this measure is unavailable. A funnel counts
entrants and completions in each period using its saved steps and time
window. Entry filters apply to the first step, kinds to all steps.
Privacy counts sessions. Extended counts actors. Rates are fractions
in JSON. One of two visitors converting before and one of one after
gives 50% and 100%, a change of +50 percentage points in `changes_pp`.
An empty denominator gives null, shown as a dash.

Revenue uses the same mode and touch on both sides. In the API add
`"revenue":{"mode":"live","touch":"first"}` or choose test and last.
The CLI defaults to live and first with `--revenue`. Only Extended
people reports support this option. Use only channel, source,
utm_campaign and landing_page filters, applied to the credited touch
for money and to the session for visitors. The chart and comparison
use Revenue's applicable filters. Net stays in minor units per
currency. The site's base currency includes amounts settled in that
currency. The customer rate divides new customers by visitors and can
exceed 100% because credit can come from older visits. Privacy daily
sales cannot be assigned to pages or visitors and never enter a comparison.

Watch the warnings. Under 30 visitors or funnel entrants triggers a small
sample caution. Days with no matching visits might reflect collection
gaps. The report cannot establish uptime, sampling or the cause of any
change. Imported and combined views reuse the history report and mark
coverage changes. Missing evidence and unrepresentable distinct totals
stay blank. If either period includes imported days, both withhold native
conversions, funnel and money figures. Read the results again after an
import, time zone or tracking plan change, late events, payments or edits.
No comparison choice is saved to config.

## Record a change by hand

Use the built CLI with the developer's confirmed `METRICS_URL` and
`METRICS_API_KEY` in a private environment. Use the site UUID for
`SITE`, the returned marker UUID for `MARKER` and the current revision
when changing or removing a marker. These commands do no slug lookup.

```sh
folkstats markers create SITE --category pricing --label "New pricing" --time 2026-10-25T02:30:00+02:00 --reference pricing_21 --json
folkstats markers list SITE --from 2026-10-24 --to 2026-10-26 --json
folkstats markers update SITE MARKER --revision 1 --category pricing --label "Price change" --time 2026-10-25T00:45:00Z --json
folkstats markers delete SITE MARKER --revision 2 --confirm
```

Creating and correcting need `manage`. Listing needs `read`. CLI output
omits labels even in JSON. Only use `markers list --include-untrusted`
when a person needs to read them. The API returns labels. References
are write-only and never appear in a report. A correction replaces all
display fields. Include the source again to keep it. A stale revision
gets 409. Read the current marker before making a new decision.

## Give a job its own key

A signed-in owner issues a separate credential for exactly one site.
Confirm the destination and UUID privately. From the owner's trusted
application, send `POST /v1/keys` with the session cookie and its
`x-csrf-token` over HTTPS. The body has this shape.

```json
{
  "name": "Production release reporter",
  "site_id": "00000000-0000-4000-8000-000000000001",
  "scopes": ["markers"]
}
```

The owner transfers the one-time returned `key` directly to a protected
post-deployment job's secret store. Record the separate public `id`
for revocation. Never put the secret in a prompt, argument, config,
build log, browser, fork job or artifact. Keep shell tracing off.
Choose one publisher and supply the approved origin as `METRICS_URL`.
For the CLI use `METRICS_API_KEY`. The [standalone Node recipe](recipes/deployments.md)
reads `METRICS_MARKERS_KEY` instead. Keep other credentials out of the job.

Only this standalone permission can use the delivery endpoint.
It cannot list or modify other markers, read reports, edit settings,
submit analytics or money, or create, inspect or revoke keys. An
existing management key cannot create this permission or revoke it.
The owner can revoke it with `DELETE /v1/keys/{id}` using the same
session and CSRF header.

## Enable or disable automation

With owner approval, merge just this setting into the existing site's
`metrics.config.json`. This is a fragment. Preserve the site's slug,
privacy choices and other declarations.

```json
{ "site": { "settings": { "marker_automation": true } } }
```

Use a separate operator key for `plan` and `apply`. Review the plan
with read scope and apply with read and manage. A second plan should
show no changes. `pull` includes the policy only. The site API exposes
`settings.marker_automation` on create, update and read. Omission
preserves the current value on update. No change history or deployment
credential belongs in config.

Set it to false and apply to block later deliveries, including retries.
Existing changes remain. Archiving also blocks reads and writes until
restored. Re-enabling accepts any still-valid key, so revoke a
retired job's credential first.

## Report one successful production deployment

Choose a single publisher for the site and deployment. The job must
confirm the production target and successful deployment through the
provider. A passing build is insufficient. Skip failures, previews
and pull requests. The API checks the supplied fields and cannot
verify what happened at the provider.

For a synthetic test, have the job send the following through the CLI
or use the equivalent API body with a bearer key. Use one path per
deployment. All arguments shown are nonsecret synthetic metadata.

```sh
folkstats markers deliver SITE --time 2026-10-25T00:30:00Z --label "Release 42" --reference job_42 --source github --environment production --status success --json
```

`POST /v1/sites/{id}/markers/deliver`

```json
{
  "category": "deployment",
  "occurred_at": "2026-10-25T00:30:00Z",
  "label": "Release 42",
  "source": "github",
  "reference": "job_42",
  "environment": "production",
  "status": "success"
}
```

A 200 response contains only `{"result":"created"}` or
`{"result":"replayed"}`. Keep the original instant, label, reference
and source for every retry, including after a timeout. Offset-equivalent
instants compare equal. Use a new reference for a genuinely new
deployment, including a new rollout of the same commit or a rollback.
A conflicting repeat, manual correction or earlier removal returns
409. Do not retry with a new reference to bypass a conflict.

Use a separate read credential and list the site and day to verify the
marker. A 400 indicates invalid input, 401 a missing or revoked key,
403 the wrong permission or disabled automation, and 404 an
unavailable site. Treat a reporting failure separately from the product
deployment. A retry of an old deployment can still succeed. No release
monitor checks the publisher for missed deliveries.

## Wire format and paging

All paths below start with `/v1/sites/{id}/markers`. The owner may
also use the regular site routes with a session and CSRF on writes.
Delivery uses its own key.

| Method and suffix | Input | Success |
| --- | --- | --- |
| GET | Inclusive local dates `from`, `to`, optional `cursor` and `limit` | 200 with site, time zone, range, markers and `next_cursor` |
| POST | `occurred_at`, `category`, `label`, optional `source` and `reference` | 200 with `marker` |
| PUT `/{marker}` | Replace display fields, include `revision`, omit reference | 200 with updated `marker` |
| DELETE `/{marker}` | Query parameter `revision` | 204 |
| POST `/deliver` | Successful production deployment as above | 200 with receipt |

Use a flat JSON object, up to 1024 bytes with literal ASCII text,
no escapes or duplicate fields. Revisions start at 1. Labels contain
1 to 64 characters, start with a letter, and use letters and digits
separated by single spaces or hyphens. No word exceeds 24 characters.
Avoid identifiers. Categories are `deployment`, `launch`, `pricing`,
`campaign` or `note`. Sources are `github`, `vercel`, `cloudflare`,
`ci` (automatic default) or `manual` (manual default, forbidden for
automatic delivery). A reference uses 1 to 128 case-sensitive ASCII
letters, digits, underscores or hyphens. Its namespace is the entire
site across all sources. A manual create without a reference makes
a new marker each time.

Use an ISO timestamp with seconds, up to three fractional digits and
`Z` or an explicit offset up to 14 hours. Late reports from 2000 onward
are accepted if their site day is supported. The clock may run up to
five minutes ahead. Results include a UTC instant and the site's
current local `day`, plus `id`, `revision`, `automatic`, category, label
and source. A zone change can move a marker to a different local day.
On October 25 in Oslo, 02:30 with offsets +02:00 and +01:00 represents
two different instants in 2026.

Use `YYYY-MM-DD` dates from 2000 through 2100 and a range of at most
366 days. Reads sort by UTC instant, then marker ID. The default page
holds 50 entries. Use `--limit` from 1 to 100 and pass the returned
`next_cursor` as `--cursor` with the same site and dates until it is
null. Each page is a new read. Restart from the beginning after an
edit, a zone change, a late arrival or a stale cursor.
