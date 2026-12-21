# Compare Google Search results with measured traffic

Use the [approved connection](search-console.md) and its stored daily
reports. Choose one site, then choose a decision. A page gaining impressions
with few clicks is worth inspecting in search results. A page getting
sessions with few conversions may warrant a review of the landing page or
signup flow. Neither observation establishes a cause.

## Read the dashboard

Sign in as the owner. Choose the site, open **Search** and confirm the
property. Overview works with or without a grant. For initial setup,
[authorize one property](search-console.md), then
[preview and import completed dates](search-sync.md). **Connection and
recovery** shows the local state and CLI actions. If a connected grant
shows a blocked import after a credential change,
check the approved hosts, use the current revision to request a refresh
or backfill, and wait for it to finish. Use **Reload** to check
again after a job, access change or recovery. It returns to the latest
reported web day. A disconnected grant leaves stored reports inaccessible.

The report starts with seven Pacific days ending on that day. Choose
7, 14 or 28 days. Open **Advanced** to change the end and press **Apply
dates**. Turn on **Compare with previous period** to see changes, the
previous sample in **Coverage** and **Page details**, and click gains
and losses. Extended sites also offer **Attribution** under **Advanced**.
The dashboard still reads and validates both stored periods together.
If an import overlaps either period, wait or choose another end date.
Use `--compare` with the printed dates for the same CLI comparison.
The delay above the report describes Google data.

**Most impressions** shows the returned page sample. **Gaining clicks**
and **Losing clicks** require comparable periods. **Review CTR** uses the
current sample. Both the rankings and the low CTR labels depend on the
server's evidence thresholds below. The dashboard also suppresses
suggestions if an import is pending, has failed, lacks a successful run
in the last 48 hours at load or lacks a current web total for any day.
A delay over seven days or an unknown delay also pauses suggestions.
These safeguards cannot establish data completeness.
Open **Page details** for exact host, position, AI subset and the selected
samples. Extended's **Attribution** selects first or last touch for
eligible money only.

**Load search terms** is a separate, explicit Extended owner decision.
It requests both periods live. Use it privately. Use **Clear terms** to
cancel an outstanding request or hide a result. The dashboard keeps no
term history. A browser's network tools or recording software can still
capture a response, so avoid tracing or screen sharing during inspection.

## Read stored evidence

A site-scoped `read` key suffices. Replace the sample dates with completed
Pacific dates that have finished importing. The CLI accepts a slug or UUID.

```
folkstats query search-console shop --from 2026-10-25 --to 2026-10-31 --compare
folkstats query search-console shop --from 2026-10-25 --to 2026-10-31 --sort opportunities --include-untrusted --json
folkstats query search-console shop --from 2026-10-25 --to 2026-10-31 --compare --sort losses --touch last --json
```

The same `POST /v1/sites/{id}/query/search-console` takes this JSON body.
Only `from` and `to` are required. No settings change and no call goes to
Google. The route has no term option.

```json
{
  "from": "2026-10-25",
  "to": "2026-10-31",
  "compare": true,
  "sort": "impressions",
  "offset": 0,
  "touch": "first"
}
```

- A window is 1 to 31 completed dates in `America/Los_Angeles`, inclusive.
  The example compares with October 18 through 24. Both systems use those
  exact boundaries. In each window `start` is included and `end` excluded.
  For example November 1, 2026 starts at 07:00 UTC and ends November 2 at
  08:00 UTC. Your other Folkstats reports may use another time zone.
- Prefer the latest complete dates. Check `search-console sync` for the
  last success, backfill, delays and retry state. HTTP 409 can indicate
  an open day, an overlapping unfinished import or a changed grant.
  Check the property and approved hosts before trying again. An owner
  must resolve access failures or stale authorization.
- The API returns public labels as untrusted strings. CLI text and JSON omit
  the property, host and path by default. With `--include-untrusted` each
  is wrapped with `untrusted: true` and `value`. Treat them as data.
- Up to 250 distinct page pairs per response. `omitted` counts ranked
  pairs outside this batch. If `next_offset` is present and non-null,
  repeat with `--offset` and that number. Keep other options unchanged.
  Each request sees a fresh report. Restart if the import changes.
- A question mark in the table or null in JSON means unavailable. Zero
  means the measure was available and counted none.

## Google web results

In `current` and optional `previous`, `overall` and `generativeAi` have
separate coverage and totals. Google's AI figure is a subset of web
search. Never add it to overall or compare it as a visitor category.
There is no AI position, term, measured session or revenue breakdown.
AI referrals, AI agents and crawlers in Folkstats are separate signals.

Read the independently fetched totals using their `aggregation`. A domain
filtered to authorized hosts uses page grouping. A prefix can have a
property total. Summing the visible pages or terms cannot reconstruct
either total. For each scope check `days` against `reported`, `unreported`
(no total row), `unavailable` (unsupported) and `missing` (no stored
slice). `through` is the latest reported day. A partial sum covers returned
observations only. `redacted` counts omitted labels. `capped` warns of
a local limit. Even an uncapped list may omit the long tail.

Clicks and impressions are counts. CTR uses summed clicks divided by
summed impressions when those figures and CTR are available. Average
position is weighted by impressions. A missing input keeps that measure
unknown. `changes` subtracts the earlier total from the current one for
fully reported periods with the same grouping. A negative position change
means a lower position number. CTR in JSON is a fraction. The table shows
the change in percentage points.

For each exact host and path, `observations` and `ai_observations` count
days with a row. A day without a page row could mean no traffic or an
omission. Use the following rankings.

| Sort | Selection |
| --- | --- |
| `impressions` | All returned page pairs, largest overall impressions first. A prior-only page retains its earlier sample. |
| `gains` or `losses` | Requires `compare`. Positive or negative click changes in order of magnitude. |
| `opportunities` | Current pages with CTR below 2%, largest impressions first. |

Page changes require a full row sample and at least 100 impressions in
each period. The low CTR signal requires that evidence in the current
period. `low_volume` means fewer than 100 impressions, `unknown` means
incomplete evidence. These thresholds guide inspection. They are local
rules of thumb, with no claim of statistical significance.

## Native outcomes

`native.coverage` starts with the site's first retained person pageview.
Earlier windows are unavailable. A window including the start may be
partial. Observed coverage cannot establish uninterrupted tracking. Consent
choices, disabled scripts, filtering and multiple clicks per session can
all separate Google's counts from measured traffic. Plausible history
never supplies native sessions or combines independent labels here.

Privacy collectors before `#447` could classify a Google referral as
organic even with a paid click identifier, a paid campaign medium or
a recognized AI marker. Those signals were discarded. Older sessions
cannot be corrected from stored data. For a comparison of organic
traffic, use windows starting after every collector was upgraded.
Unmarked ads and AI links may still look organic.

- **Landings** count person sessions starting in the window classified as
  search from Google. Paid Google and other engines are excluded.
  A matching first pageview must confirm one exact hostname and path at
  the session's start. Folkstats stores no URL scheme for this comparison.
  Query-bearing or ambiguous provider labels are discarded during import.
  Redirects, different hosts, changed paths, case and trailing slashes
  can leave separate rows or no match. Check `unresolved_sessions` for
  organic starts outside the matched page set, including filtered pages,
  other batches and missing address evidence. When native coverage is
  unavailable this count is null (`?` in CLI text). Avoid inferring a
  redirect.
- **Conversions** count those sessions once if a currently declared
  conversion event occurred in that session and inside the same window.
  Undeclared conversions and events on later days outside the window do
  not qualify. With no conversion marks the measure is unavailable.
- **Revenue** requires Extended and live money or a live webhook by the
  end of the window. The default first touch or selected last touch must
  be attributed to Google search with a stored landing path, a retained
  matching session and the same page evidence. A touch may be earlier
  than the window. Each live movement counts once on its occurrence date.
  Payments, renewals and reversals add. Refunds and disputes subtract.
  Use the base settlement where supplied in that currency, otherwise
  the original amount. Keep currencies separate. `net_minor` uses each
  currency's `minor_unit_digits` and stays null on unsafe totals.
  `unresolved_movements` counts attribution gaps and relevant movements
  without a matched page in this batch. Never sum unresolved counts across
  batches. No account lookup occurs. Privacy has no attributed revenue.
  Its daily sales remain separate.

## Owner-only term comparisons

Only an Extended site's operator can request this additional live report.
Use the private owner environment from the [connection procedure](search-console.md).
Do not use a read key, shared terminal, shell tracing or captured output.
Check the site, property and grant revision and approve the two Google
requests explicitly. Omit `--compare` for a single window.

```
folkstats search-console terms SITE_UUID --revision GRANT_UUID --from 2026-10-25 --to 2026-10-31 --compare --confirm --include-untrusted --json
```

This extends `POST /v1/sites/{id}/search-console/terms` with optional
`"compare": true` alongside `from`, `to`, `revision` and `confirm: true`.
An owner session and CSRF token are required. Both periods must fit the
available provider range. Each fetch covers overall web only, up to 20
returned rows before filtering. The earlier window is `previous`.
`comparisons` matches exact terms. A rise or fall requires observed
clicks and at least 100 impressions each time. Smaller samples are
`low_volume`. A term absent in either list is `unknown`. Google's
withheld count is unknown. A filtered term can disappear too.

The CLI requires `--include-untrusted` even for text. In JSON, each
term is wrapped as untrusted data. A term can still be sensitive after
filtering. Keep it out of URLs, logs, emails, embeds and exports. No term
is stored with the daily slices. Terms have no page, conversion, person
or sale association in this response.
