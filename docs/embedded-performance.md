# Embedded report workload (`#393`)

## Proposed local marks, 12 December 2026

These limits precede the first measurement. Report any miss against these
numbers. This tests the example application's reporting path. The full
release sizing experiment is `#101`.

### Host and data

- Use the timing harness's Docker limits for Postgres (1 CPU, 1024 MiB)
  and the Folkstats server (0.5 CPU, 512 MiB). If the dashboard container is
  running, bound it to 0.5 CPU and 512 MiB too. Run the example and load
  driver locally. Record the host, actual container limits and memory
  used by the report application separately. Target at most 256 MiB RSS
  for the application. Do not count the driver as part of the application.
- Use one synthetic site, at least 100 stable resource IDs, two owners,
  and 366 closed local days with at least 100,000 stored events. Send
  at least half the views to one busy page. Distribute the rest unevenly.
  Include declared outbound clicks with at least two link IDs on the busy
  page. Use reproducible data and record its actual distribution.
- Establish serial answers for the same owners, resources, links and
  dates. Collect new views outside those fixed dates so the expected
  reports remain stable. Compare the returned aggregate values, including
  the page-specific links. Ignore timing and cache metadata.

### Workload

Issue at least 24 completed HTTP report attempts per phase, with four
simultaneous clients alternating between two owners. Half the requests
are for the busy page. Exercise 7, 30 and 366 days equally, including a
page property filter and a link breakdown in every report. Read ordinary
site totals at least once per second during each phase and keep collecting
at a target of ten page views per second. Issue at least one collection
batch and one site read in each phase, including a short cached phase.

1. Cold application cache, no reuse of prior report results.
2. Bound simultaneous upstream requests to the query pool's four slots,
   with no report cache.
3. Keep the bound and reuse successful results for at most 15 seconds,
   keyed by authorized owner, resource, site, dates and any report options.
   Recheck ownership before every hit. No prewarming.

Cold refers to the application, not the database or OS caches. Record
request count, p50 and p95 end-to-end times by phase and window using
nearest rank. Record busy responses, timeouts, other errors, collection
attempts, stored counts, drops, and peak observed memory. Report a missed
limit even when a faster cached phase follows it.

### Targets and failure checks

- Each phase targets report p50 at or below 1 second and p95 at or below
  3 seconds. Ordinary totals target p95 at or below 2 seconds.
- No wrong resource, incomplete success, busy response, timeout, other
  error or collection loss. Count failures even if a successful retry
  would hide one.
- Before trusting results, swap a page result and force a latency target
  miss in tests. Both must fail the check. Show that an incomplete
  response cannot pass as a valid empty report.

## Reproduce the local experiment

Use the checkout containing the [strict example plan](../packages/web/example/metrics.config.json),
the [page report](../examples/page-report/app.mjs) and the device and country
dimensions. The harness needs Node 26, the workspace dependencies and Docker
with the same free space check as [the timing run](../scripts/timing/run.mjs).
Use an idle machine with no other workload competing for the limits.

```sh
pnpm test:root scripts/embedded scripts/timing
node scripts/embedded/run.mjs
```

The second command builds a separate Compose project on a free loopback
port with generated credentials. It removes its stack, volumes, image and
temporary environment file afterwards. Result JSON goes under
`test-results/embedded/`. Exit 0 means every phase passed, 1 means at least
one missed and 2 means the experiment could not produce a valid comparison.
The JSON includes the commit, UTC date boundary, host, Docker and Postgres
versions, container limits, actual event distribution, serial answers for
key counts, request timings, HTTP statuses and per-phase results.

### What runs

- One site uses UTC. The [seed](../apps/server/src/testing/embedded-seed.sql) inserts 276
  sessions per day with a distinct daily visitor and one view each. The
  first page has 150 views, the second has 28 and each of the other 98
  has one. Every third visitor on a page starting with the first clicks
  once. Alternate between two link placements. Across 366 days this gives
  101,016 views and 57,828 clicks. SQL inserts the history and analyzes both
  tables. Before loading, create any missing UTC monthly partitions
  for the closed days and refuse a run with any rows in the default
  partition. The seed alternates synthetic desktop and mobile sessions
  and country codes NO and DE. Each serial report must return all
  expected visitors for each source, device, country and placement label. Historical traffic bypasses ingest. Live views use the public
  HTTP route with consent and the strict plan.
- Nine serial answers cover three pages and three windows through the
  example's HTTP endpoint. Check them against the seed, including both
  placement labels and counts. Each of six waves concurrently requests
  two busy-page reports for one owner and a medium and quiet report for
  the other. Each client switches owners between waves. Windows run in
  order twice. All returned sections must match the serial answer.
- Each phase starts a fresh Node process for the example. Cold allows
  up to 32 simultaneous requests to Folkstats, enough for all four reports.
  The next phases use four slots. Only the last enables the 15-second
  cache. After the last wave, the opposite owner must get a 404 for the
  same page and dates. The driver records the actual upstream request
  counts and statuses. Verify seven upstream calls per complete uncached
  report and at least one set saved in the cache phase. A phase with
  too few collection or site requests for its elapsed duration fails,
  allowing one scheduling tick at the boundary. The peak RSS comes from the child process.
- Timings include HTTP and decoding the response. Apply latency targets
  overall and per window. With eight attempts per window, nearest-rank
  p95 is the slowest attempt. A failed report with multiple failed sections
  counts once, with timeouts before busy responses. Separate upstream
  counters record each failed HTTP call. Ordinary reports read the last
  30 closed days. Allow 2.2 seconds for event and drop buffers before
  reconciling live counts. A missing row fails even after an HTTP 202.
- The [judge tests](../scripts/embedded/judge.test.mjs) swap a customer's
  link result, inject slow requests and return incomplete data. Removing
  the serial comparison and removing the p95 check each made the
  corresponding test fail. These checks cover the synthetic workload
  only. Shared customer traffic, repeat visitors, a realistic distribution
  of devices and countries and sustained production load remain unmeasured.

## Local results, 12 December 2026

**All three phases passed** the marks committed at `f1d40d7f`. The run
started at 22:42:42 UTC on commit
`ac9c2f9f512e0b88e0b313cd72fec08d48e7b9af`. The local record is
`test-results/embedded/mm-embedded-d749da9b7131.json`. Use the commands
above to reproduce the workload with a new run ID and date boundary.

The host was an Apple M1 Max with 10 CPUs and 64 GiB RAM, Darwin 25.6.0
and Docker 29.3.1. The effective limits matched the proposal, with swap
disabled for all three containers. Docker sampled their memory once
after the phases. Only the local report application's RSS is a peak.
The application and driver ran outside the container limits.

| Container | CPUs | Limit (MiB) | Final sample (MiB) |
| --- | ---: | ---: | ---: |
| PostgreSQL 19.0 | 1 | 1024 | 356.7 |
| Folkstats server | 0.5 | 512 | 109.4 |
| Dashboard | 0.5 | 512 | 38.18 |

The 13 monthly partitions held 158,844 historical events on 100 pages
with 200 link IDs. Of the 101,016 views and 57,828 clicks, `p_01` had
54,900 views (54.3%) and 18,300 clicks, `p_02` had 10,248 and 3,660,
and each remaining page had 366 and 366. Four clients requested 12
reports for `p_01`, six for `p_02` and six for `p_04` in each phase.
Both owners were active in every wave.

### End-to-end report latency

Cells show p50 / p95 in milliseconds, rounded to one decimal. Counts
are per phase. Dates include both endpoints in UTC.

| Window | Reports | Cold | Bounded | Bounded with 15 s cache |
| --- | ---: | ---: | ---: | ---: |
| 7 days, 2026-12-05 to 2026-12-11 | 8 | 134.4 / 422.8 | 64.2 / 112.1 | 2.1 / 72.6 |
| 30 days, 2026-11-12 to 2026-12-11 | 8 | 113.2 / 212.5 | 86.6 / 194.6 | 1.7 / 219.3 |
| 366 days, 2025-12-11 to 2026-12-11 | 8 | 693.0 / 1939.8 | 605.0 / 2119.1 | 1.4 / 1792.0 |
| Overall | 24 | 212.5 / 1831.3 | 101.5 / 1804.8 | 2.1 / 1302.2 |

### Concurrent work and correctness

Site times are p50 / p95 in milliseconds for ordinary 30-day totals.
Live counts give attempted / accepted / stored views. Duration covers
the six report waves. Calls count HTTP requests from the application to
Folkstats, all of which returned 200.

| Phase | Duration (s) | Calls | Site reads | Site times | Live counts | App peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 4.678 | 168 | 5 | 384.6 / 1401.5 | 46 / 46 / 46 | 102.8 |
| Bounded | 4.461 | 168 | 5 | 32.8 / 89.0 | 44 / 44 / 44 | 101.8 |
| Bounded with cache | 2.092 | 84 | 3 | 27.2 / 62.8 | 21 / 21 / 21 | 97.8 |

All 72 reports matched their nine seed-checked serial answers. Each
phase denied the other owner's follow-up request with 404. Every phase
had zero wrong or incomplete reports, busy responses, timeouts, other
errors, failed site reads and recorded drops. All 111 live views reached
storage.

### Smallest change supported by this run

Start with at most four concurrent upstream requests across the report
application and leave caching off. This kept ordinary site reads within
their target with the same 168 calls as cold. The observed site p95 fell
from 1401.5 to 89.0 ms, while the 366-day report p95 rose from 1939.8 to
2119.1 ms. Both stayed within their marks. There is no evidence here
for adding infrastructure or increasing the query pool.

Consider the scoped 15-second cache only when authorized requests repeat
the same windows and that delay in freshness is acceptable. Repeating
windows halved upstream calls here. The whole cached phase lasted only
2.092 seconds, so it says little about expiry or churn.

This was one short synthetic run in a fixed order. Later phases may
benefit from warmer database and OS caches. Only three of the 100 pages
were queried and the site p95 is the slowest of just three to five reads.
These results cannot establish sustained throughput, a production memory
budget or a reliable speedup. Repeat under the intended load for `#101`.

## Repeat on 12 December 2026 at 22:55:45 UTC

**The repeat missed the collection rate.** Commit
`046b9fbf7bd0c8b94dd0ef909a48bc688a6a63ab` used the same date windows,
workload and limits. The local record is
`test-results/embedded/mm-embedded-7c8b113d624c.json`. Report times show
overall p50 / p95 in milliseconds for 24 reports per phase. The minimum
column applies the original elapsed-time check to collection attempts.

| Phase | Duration (ms) | Attempts | Minimum | Report times | Site p95 (ms) | Peak app RSS (MiB) | Result |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Cold | 4618.607 | 45 | 46 | 200.8 / 1963.4 | 1313.3 | 102.0 | Miss |
| Bounded | 4486.852 | 43 | 44 | 91.8 / 1973.0 | 116.4 | 102.4 | Miss |
| Bounded with cache | 2135.804 | 21 | 21 | 3.2 / 1299.9 | 101.7 | 97.3 | Pass |

All 109 attempted views were accepted and stored with zero drops. All
72 reports matched their serial answers with no busy responses, timeouts
or errors. The two misses mean the run cannot confirm those latencies
at the intended collection rate.

A repeating timer can accumulate small delays. The record gives counts
and elapsed time only, so it cannot identify each delay. A controlled
clock reproduced drift in the driver. The driver now schedules each
100 ms deadline from a monotonic phase start and anchors site reads to
the same clock. A late callback takes the nearest slot and skips the
backlog. The driver adds no traffic after the waves finish. The targets
and judge are unchanged.

## Third run on 12 December 2026 at 22:58:53.603 UTC

**All three phases passed after the timer change.** The first run
passed, the second missed the collection rate in two phases and this
third run met the same marks on commit
`c594fa8a269817529c098a4295c121416f35d971`. The local record is
`test-results/embedded/mm-embedded-5373de310be2.json`. The host, limits, seed distribution
and closed UTC dates matched the first run. The last included day was
11 December 2026. Live views fell outside all three windows.

Times below are in milliseconds, rounded to three decimals. Each report
time runs from the HTTP fetch through JSON decoding. The phase clock
starts just before the first live view and stops when the sixth report
wave finishes. It excludes application startup, the serial comparison
run, waiting for outstanding background requests after the waves,
the ownership probe and the 2.2-second wait before checking storage.

| Report window | Count per phase | Cold p50 / p95 | Bounded p50 / p95 | Bounded with cache p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| 7 days | 8 | 84.582 / 222.251 | 57.832 / 95.992 | 2.839 / 72.329 |
| 30 days | 8 | 78.778 / 130.435 | 74.885 / 184.424 | 1.214 / 127.820 |
| 366 days | 8 | 600.744 / 1905.376 | 609.556 / 1927.163 | 1.246 / 1924.013 |
| Overall | 24 | 130.435 / 1904.211 | 92.488 / 1910.946 | 2.839 / 1394.395 |

| Phase | Duration | Attempts | Minimum | Calls | Site reads | Site p50 / p95 | Peak app RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 4378.781 | 44 | 43 | 168 | 5 | 239.288 / 1168.473 | 103.0625 |
| Bounded | 4312.402 | 44 | 43 | 168 | 5 | 185.784 / 197.734 | 101.65625 |
| Bounded with cache | 2131.151 | 22 | 21 | 84 | 3 | 10.676 / 106.064 | 97.328125 |

Each phase met the elapsed-time minimum for collection attempts. All
110 live views were accepted and stored with zero drops. All 72 reports
matched their serial answers. Each ownership probe returned 404. There
were no busy responses, timeouts, other errors or failed site reads.
All upstream calls returned 200. The final Docker samples were 363.8 MiB
for Postgres, 111.1 MiB for Folkstats and 36.3 MiB for the dashboard.

The same recommendation holds. Start with four upstream slots and use
the short cache only for repeated windows that tolerate stale results.
This single run with the revised timer cannot establish sustained
capacity or rule out missed deadlines on a busier host.
