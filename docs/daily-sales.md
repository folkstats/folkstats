# Daily sales without payment records

For a Privacy site, compute each day's totals on your own backend.
Overview shows the amounts and coverage next to traffic. The report
is for the whole site. Filtering a chart to a campaign, traffic kind
or page cannot narrow the sales figures. Never divide these totals by
visitors to infer a purchase rate. A small total can still reveal a
purchase or refund, especially if someone knows the day and currency.

Availability follows `privacy.mode` in `metrics.config.json`. Choose
`privacy` at site creation, the default. There is no separate setting
and no credential or amount belongs in config. The mode cannot change.
An Extended site uses the transaction ledger and rejects daily totals.
A Privacy site rejects those transactions. No Stripe event, attribution,
import, identity link or reconciliation run supplies a daily total.

## Supply a day

Give one trusted backend a site-restricted `revenue` key. Keep it out
of the browser. Confirm the Folkstats origin, site UUID and `time_zone`
before sending. Give report readers a different site-restricted `read`
key. The owner session also works and requires a CSRF token for a PUT.

`PUT /v1/sites/{id}/daily-sales` takes one flat `application/json` object,
at most 1024 bytes including whitespace. Use literal ASCII names and
values and plain decimal integers. The eight keys below are required
exactly once. No extra fields, escapes, fractions or exponents. Never
include a customer, order number, checkout reference, provider payload
or itemized row. Do not log request bodies at the backend or proxy.

This synthetic Node example runs in a trusted backend after the local
day closes. In production, group all sales channels in your own books
by reporting date and currency first. Read the site ID and credentials
from the environment.

```js
const summary = {
  day: "2026-03-29",
  time_zone: "Europe/Oslo",
  currency: "USD",
  sales: 8,
  refunds: 1,
  gross_minor: 54300,
  refunded_minor: 4200,
  revision: 1
}
const endpoint = new URL(
  "/v1/sites/" + encodeURIComponent(process.env.SITE_ID) + "/daily-sales",
  process.env.METRICS_URL
)
if (endpoint.protocol !== "https:") throw new Error("Use HTTPS.")
const result = await fetch(endpoint, {
  method: "PUT",
  redirect: "error",
  headers: {
    authorization: "Bearer " + process.env.METRICS_API_KEY,
    "content-type": "application/json"
  },
  body: JSON.stringify(summary)
})
if (!result.ok) throw new Error("Daily sales status " + result.status)
```

- Use one completed local date between 2000 and 2100. A day runs from
  one local midnight to the next, including clock changes. The zone
  must exactly match the site setting. Skip dates with no local instants.
- Use an ISO currency code in capitals with a known minor unit. Send
  whole amounts in that unit, excluding tax. `gross_minor` includes
  sales before refunds. `refunded_minor` is a nonnegative amount on
  the day of the refund, even if the purchase was earlier. Net equals
  gross minus refunded. The example reports USD 501.00 net. Refunds
  alone give a negative net.
- Count sales and refund operations separately. A sale with two partial
  refunds counts as one sale and two refunds, each on its date. Counts
  run from 0 to 99,999,999. Amounts run from 0 to 9,999,999,999,999.
  A zero count requires a zero corresponding amount.
- Start at `revision` 1 per site, day and currency. The same current
  submission returns `duplicate` and changes nothing. A correction
  replaces all totals with revision one higher, up to 2,147,483,647.
  Only the latest revision is kept. Successful writes answer 200 with
  `outcome` equal to `stored`, `duplicate` or `replaced`.
- After a lost reply repeat the identical submission. Stale, skipped
  or conflicting revisions return 409. Stop and compare against the
  books before correcting. Never add an incremental amount or let a
  second source independently increment the revision. A second writer
  with the key can replace a total. The server cannot validate the
  books. To fix a wrong currency or date, correct the original key
  to its true total and submit the right key separately. Those writes
  are independent. There is no way to retract a day to unknown.
- The API returns 400 for invalid input, 401 without authentication,
  403 for wrong scope or mode, and 404 for another site's scoped key,
  an archived site or an unknown site.

## Read the report

`GET /v1/sites/{id}/daily-sales?from=2026-03-28&to=2026-03-30` takes
inclusive local dates spanning 1 to 366 days. Alternatively use
`?preset=30d` with `today`, `yesterday`, `7d`, `30d` or `90d`. The CLI
accepts the same periods and defaults to 30 days. Use `--json` for
the API answer. The CLI table uses integer minor units. Overview
formats major units and lets you open a currency to see each day.

```sh
folkstats sales send "$SITE_ID" --json < daily.json
folkstats sales show "$SITE_ID" --from 2026-03-28 --to 2026-03-30 --json
```

`source` is always `site`. `days` counts the entire selected calendar
interval. Its last `open_days` days are today or later. Each entry in
`currencies` shows `minor_unit_digits`, `reported_days`, totals and
`rows` with each reported date, revision, counts and amounts including
`net_minor`. No row means no evidence. Report zero explicitly only if
the books confirm zero. An empty currencies list means no submissions
in this range. Never combine currencies.

Changing the site zone leaves the original rows in storage. Reports
exclude other-zone amounts and list those dates and revisions under
`other_zone_days`. A currency with no compatible rows has null totals.
Recompute affected days in the current zone before replacing them.
Archiving blocks reads and writes but retains the rows. There is no
automatic expiry. Site deletion cascades to daily totals. Restrict
database and backup access. An owner digest can reuse the same
aggregate and coverage when available. Daily sales never trigger
individual alerts or populate rolling 24-hour cards.
