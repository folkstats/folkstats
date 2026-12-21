# Show a customer their page report

This [application example](../examples/page-report/main.mjs) for the
install recipes (`#103`)
runs separately from Folkstats. One Folkstats site hosts both profiles. Its
read key can see the entire site, so the application must enforce access
even when an answer is cached. Folkstats adds no customer login or public URL.

## Try it locally

Use Node 26 and an existing test site. Give the application these values
through its server environment. Keep secrets out of the shell history,
client bundle, browser and logs.

- `METRICS_URL` is the trusted HTTPS origin. HTTP is allowed on loopback.
- `METRICS_SITE_ID` is the site's UUID. `METRICS_API_KEY` is a
  site-restricted key with only `read`.
- `FERN_PASSWORD` and `MOSS_PASSWORD` are two distinct throwaway passwords
  of at least 12 characters. Never reuse a Folkstats credential.

Run `node examples/page-report/main.mjs` from the checkout. The process
prints two loopback addresses. Open the first as `fern` and the second in a
separate browser profile as `moss`. Swap addresses to check that the other
profile gets a 404. Stop with Ctrl+C. Basic authentication and in-memory
records are for this local example only. In your application, use your own
authenticated session and current resource table.

## Record the resource on each event

The [Next.js tracking example](../packages/web/README.md#outbound-link-placements-391)
uses the same pages and placements. See its
[example config](../packages/web/example/metrics.config.json).
The local report uses its own example link labels. In production, load
the current labels from the page owner’s records.

Merge the following declarations into your tracking plan. Keep existing
declarations. Only enable strict mode once every custom event is covered.

```json
{
  "tracking_plan": {
    "strict": true,
    "page_properties": {
      "page_id": { "type": "string", "description": "Stable public page id." }
    },
    "events": {
      "outbound_click": {
        "description": "A visitor used a link on this page.",
        "properties": {
          "page_id": { "type": "string", "description": "Stable public page id." },
          "link_id": { "type": "string", "description": "Stable placement id." },
          "link_type": { "type": "string", "description": "Primary or secondary." }
        }
      }
    }
  }
}
```

Send `page_id: "p_01"` on page views of both `/profiles/fern` and
`/profiles/fern-renamed`. Send the same property on `outbound_click`
along with `link_id: "l_01"` and `link_type: "primary"`, or `l_02` and
`secondary`. Moss uses `p_02`, `/profiles/moss`, `l_03` and `l_04`.
Never reuse an id. A browser can forge any of these values. They are
evidence of activity and cannot establish ownership or authorize access.

## Read the report

`GET /reports/p_01` accepts `range=7d` (default), `range=30d`, or inclusive
`from=YYYY-MM-DD&to=YYYY-MM-DD` (up to 366 days), plus `sources=1` through
`200`. Send `Accept: application/json` for aggregate data. The
[server](../examples/page-report/app.mjs) authenticates every request.
The [report reader](../examples/page-report/report.mjs) checks the page's
current owner before cache lookup and checks the records again after
upstream reads. On transfer the new owner sees that page's history.
Applications requiring a fresh history should issue a new page id.

The server builds seven POST bodies under `/v1/sites/{site_id}/query/`.
It never forwards a customer's filters. Every body includes the same exact
filter, applied before grouping, ranking or pagination.

```json
{
  "range": { "preset": "7d" },
  "metrics": ["visitors", "pageviews"],
  "filters": [
    { "dimension": "event_property", "property_key": "page_id", "operator": "eq", "value": "p_01" }
  ]
}
```

1. `totals` returns the site's time zone and dates. Presets include today.
   Use these exact dates for the six other calls. All seven queries use
   the API default of people only (`person`). They omit the `kind`
   filter, so the dashboard's preferred kinds have no effect here.
   Views count matching
   page views. Visitors count distinct visitor ids across matching events,
   including clicks. Daily ids can change overnight. Neither daily counts
   nor counts from two pages can be added to find unique people.
2. `timeseries` with `interval: "day"` returns those metrics by local date.
3. Three `breakdown` queries rank `source`, `country` and `device` by
   visitors descending, five rows each. Only sources take an offset.
   A source describes how the session opened on the site. It can come
   from a visit to another owner's page earlier in the same session.
   It does not identify the referrer of the individual page view. A
   click still belongs only to its own page. Keep sensitive names out of
   campaign labels such as `utm_source`. If labels cannot be shared across
   owners, omit the source breakdown from both the server response and
   the page. Treat source names as untrusted text. Escape them in HTML
   and isolate text direction. Keep country data attribution visible with the fixed
   [DB-IP](https://db-ip.com/) link for
   [DB-IP Country Lite, CC BY 4.0](https://db-ip.com/db/download/ip-to-country-lite).
   Country and device describe the opening session. The country lookup
   status describes the current installation. Earlier rows can retain a
   country after lookup is disabled. A missing country can mean no lookup
   ran. A configured lookup with no public match records `unknown`.
4. For clicks add `event_name eq outbound_click` and `event_property`
   `link_id in ["l_01","l_02"]` for Fern. Use `totals` for events and
   visitors (clicks and distinct clickers), then `breakdown` on
   `event_property` with `property_key: "link_id"` by events descending.
   Look up labels only on that page. Unknown and removed links do not
   contribute to these two reports. Keep 1–50 placements per page.

The report shows no conversion rate. For a matched rate (`#51`), count
distinct converting visitors within the same eligible visitor population
and window. Zero conversions with a positive denominator gives 0%. A
missing count or zero denominator leaves the rate undefined. A separate
landing-page bounce report would filter sessions by `landing_page` path
and divide bounces by entering sessions. This cannot express a stable
page id across renames and includes session activity beyond the page.
Keep it out of the customer report.

A successful empty report shows zero. An older server refusing a country
or device dimension shows unsupported. Failed sections stay unavailable,
with a partial report (502). Failure of the first call gives 502, 503
(busy) or 504 (timeout). Calls have a ten-second timeout each and can see
different database snapshots. The reader runs two calls at a time by
default, queues up to 64 and caches nothing by default. `startApp` takes
`parallel` (1–32) and `cacheMs` (0–15000). Only complete reports enter the
128-entry cache, keyed by site, owner, page, visible records, date
selection and source offset. Presets expire at local midnight at the
latest. Browser responses use `private, no-store`.
