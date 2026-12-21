# Status

## Where it stands

Development only. Use synthetic data. Historical measurements describe earlier builds.

### Overview timing with larger Postgres buffers (`#283`)

Compose now sets `shared_buffers=384MB`. Both full `#52` runs with this
setting passed all 11 checks. [Recreate the database container](docs/operations.md#upgrade-and-rollback)
to apply it. The separate [sizing results](#local-sizing-at-two-volumes)
for `#101` still stand.

On 2026-12-17 the operator used an idle Linux VM with two CPUs and
3,809 MiB RAM. The Mac used Docker Desktop. All runs used `8943a0e8`,
5,104,166 events and 1,258,152 on the busiest site. For the 384 MiB
runs only the buffer setting changed in temporary Compose files.
Postgres kept one CPU and 1 GiB. All responses returned 200.

| Machine | Buffers | 90-day warm median | Warm maximum | After restart | 30-day median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Linux VM | 256 MiB | 8,589 ms | 8,866 ms | 2,520 ms | 879 ms |
| Linux VM | 384 MiB | 1,489 ms | 1,548 ms | 1,594 ms | 908 ms |
| Mac, Docker Desktop | 384 MiB | 995 ms | 1,010 ms | 1,101 ms | 622 ms |

After three warmups, all ten 90-day Overview loads on Linux at 256 MiB
missed the two-second limit. The other ten checks passed. The first
load after restarting Postgres has a separate ten-second limit. The
30-day median has no pass mark. [Cache measurements](docs/architecture.md#storage)
show repeated device reads on the Mac. A separate Linux trial was fast
even at 256 MiB, so the cause of the original Linux miss remains unknown.

### What works locally

- Claim one owner account and use site-scoped API keys. The CLI can
  preview and apply one repository config, pull an existing site and
  check it with `doctor`. The [install examples](examples/recipes/README.md)
  exercise a script tag, a single-page app and Next.js. The CLI and SDKs
  are unpublished.
- Track pages, declared events and public link codes. Review sources,
  traffic kinds, bots and saved funnels. The [application example](docs/page-report.md)
  checks ownership before serving a page report. Native reports are the
  default. [Plausible history](docs/migration.md) can be staged, checked,
  activated and rolled back separately. Imported dates have their own
  coverage and never create sessions.
- [Site changes](docs/site-markers.md) (`#443`) annotate charts. Compare
  seven complete local days on each side of a change (`#450`). This
  cannot establish cause. [Deployment reporting](docs/recipes/deployments.md)
  (`#451`) is optional. The sender must verify a successful release.
  The [GitHub Actions prompt](docs/site-markers.md#prepare-github-actions-with-an-agent)
  (`#570`) guides an agent through preview and verification. It neither
  connects GitHub nor changes any workflow. Direct connection stays in `#521`.
- [Polar](docs/polar-cli.md) on Extended accepts signed orders and
  individual refunds. Test and live are separate. The CLI compares
  movements by currency. The [operator check](docs/polar-notes.md#operator-sandbox-check)
  matched five anonymous sandbox movements against both an independent
  statement and the pinned API. Tagged checkout remains separate (`#511`).
- [Google Search Console](docs/search-console.md) supports a single
  approved property per site. The self-hosted server contacts Google
  directly with an [operator-owned OAuth client](docs/search-oauth.md)
  or a dedicated service account. Live verification remains
  open in `#445`. [Imports](docs/search-sync.md) keep totals
  separate from visits. [Search reports](docs/search-reports.md) compare
  completed Pacific days with measured organic landings and conversions.
  Google's AI figures are a subset. Only an owner on Extended can request
  temporary top terms. Earlier Privacy collectors could count paid or AI
  referrals as organic. Discarded signals cannot be recovered (`#447`).

### Choose the mode before collection

New sites default to [Privacy](docs/privacy-mode.md) and the choice is
fixed at creation. Privacy keeps event and session rows and groups visits
with daily IDs. Funnels count progress within a session. Optional
[daily sales](docs/daily-sales.md) cover the whole site per currency,
independent of sources and traffic filters. Small groups can still
reveal activity. There is no general purge yet.

Extended adds account identification, individual journeys, buyer paths,
server events and attributed revenue. Both modes start cookieless.
[Persistent identity](docs/privacy-mode.md#persistent-identity-on-extended-sites)
is an explicit Extended option. Consent and Global Privacy Control are
separate settings. Check the [notice drafts](docs/privacy-notice.md)
against the deployment and the actual consent controls before use.

**Checkout risk (`#259`).** Live money with a user ID and browser-supplied
checkout IDs can link an eligible session to the paying account. On a
shared network those IDs may belong to another person. For an account
product, send only the backend's user ID and use a proven identify.
Stripe mapping and [reconciliation](docs/stripe-notes.md) have been
tested locally with a fake.

**[Upgrade all processes together](docs/privacy-mode.md#upgrade-and-changing-course).**
Migration 0050 keeps existing sites on Extended. Drain and replace
every server replica, writer, worker and job runner before creating a Privacy
site. Older binaries ignore the mode. Once a Privacy site exists, never
use those binaries on that database, including for rollback or recovery.

### Verification limits

Automatic CI has been paused by the owner's decision since 2026-12-06.
The GitHub workflow can still run by hand. The current [merge rules](CLAUDE.md)
require local `pnpm verify` on the exact head being merged and a separate
Gitleaks scan of the pull request's commits. Look for both summaries in
each pull request. The entries below give issue-specific checks, tests
of the guards and the limits of what was verified.

The recorded browser flows use Chromium on one development machine.
Safari, Firefox, a screen reader, real visitors and real provider
traffic remain unverified. The dated timing runs below cover selected
workloads. They do not establish production sizing (`#101`).
Sale notifications (`#30`) and silence alerts (`#35`) require separate
site settings. Real delivery remains unverified. Keep email off during
the development exercise.
Security review and release remain pending.

### Seed and journey timings (`#280`)

The [v1 timing mark](docs/architecture.md#storage) stays unchanged.
The seed and journey integration checks cover fixture contents, per-page
work and complete results. A slower seed or full journey can still pass.
Keep their durations separate from the report latency measurements.

### Local sizing at two volumes

On 2026-12-13 UTC the [`#101` sizing run](scripts/sizing/README.md)
used commit `f0334645` with PostgreSQL 19.0 and 20 Extended sites.
They shared 30 complete UTC days of synthetic traffic. The busiest
site had 81% of the events and one linked payment per hundred visitors.
The target had 150,000 actors and 1,215 payments. The larger run had
1,500,000 and 12,150. Each actor had one session.

The three containers shared SSD-backed Docker Desktop storage. Limits
were one core and 1 GiB for Postgres, half a core and 512 MiB each for
the server and dashboard. Swap was off for these containers. The host,
Docker and test driver were outside that budget. Other test jobs ran
during part of the larger seed, before report timings. No dedicated
2 GB host was tested.

Warm p95 in milliseconds, followed by the strict upper limit fixed
in `#101` before the runs. Each row used three warmups and the 19th
fastest of 20 measured loads over authenticated loopback HTTP.

| Report | 500,000 events | 5,000,000 events |
| --- | ---: | ---: |
| Overview | 405.73 / 2,000 pass | 10,635.80 / 5,000 **miss** |
| Eight-step funnel | 733.46 / 2,000 pass | 9,683.43 / 5,000 **miss** |
| Revenue by channel | 71.99 / 1,000 pass | 999.41 / 3,000 pass |
| One buyer journey | 9.28 / 1,000 pass | 8.37 / 1,000 pass |
| Sites summary | 27.79 / 1,000 pass | 233.84 / 2,000 pass |

A separate minute offered 100 pageviews per second with one Sites
dashboard load every five seconds. The mark required all 6,000 writes,
zero drops and at least 90 stored events per second including flush
and count. Memory is the highest cgroup reading in MiB during ingest.
Samples include charged cache and can miss peaks.

| Measurement | 500,000 events | 5,000,000 events |
| --- | ---: | ---: |
| Database after seed in bytes | 464,927,263 | 4,468,496,927 |
| Accepted / stored | 6,000 / 6,000 | 6,000 / 6,000 |
| Drops by reason | None | None |
| Dashboard loads | 12 | 12 |
| Elapsed seconds | 62.37 | 62.45 |
| Stored events per second | 96.20 pass | 96.08 pass |
| Postgres memory | 1,021.9 | 994.6 |
| Server memory | 123.4 | 135.6 |
| Dashboard memory | 77.0 | 58.4 |

All 12,000 ingest requests returned HTTP 202.
This workload omits cold starts, busy accounts with long journeys,
concurrent owners, public proxies and maintenance. Reports ran one
at a time before ingest. See [sizing advice](docs/operations.md#sizing-a-local-install).

All target marks passed. At tenfold volume, Overview (`#491`) and the
funnel (`#492`) missed. No report returned an error. The run did not
find the point between these two volumes where latency first exceeds
the marks. No query or configuration was tuned during measurement.

### README evidence (`#106`)

The [development overview](README.md) uses the recorded [setup
exercise](#setup-exercise-attempt-3-108) for the agent claim. The
[dashboard guide](docs/dashboard.md) carries the longer walkthrough.
The [screenshot flow](docs/dashboard.md#reproduce-the-readme-images)
uses synthetic traffic from Willow Signal in November 2026. Overview
and Funnels use the same date range and 30-day freshness limit. Of
355 actors who entered the signup funnel, 85 reached pricing, 27
started signup and 14 finished. These figures describe the demo only.

### Setup exercise, attempt 3 (`#108`)

A supervised agent connected one plain HTML app to a disposable server, counted a pricing visit and a signup and checked a simulated payment. The owner reviewed the result. This check covers one application.
