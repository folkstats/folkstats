# Architecture

Status: design, written 2026-12-06 before any product code. Parts of it are
built since, and each part says which issue built it. What is not marked as
built is still design. `STATUS.md` says what exists. When this file and the
code disagree after code exists, fix one of them in the same pull request.

Verify external policies and provider behavior before relying on them.

## Search Console access (`#445`)

Self-hosted installations connect directly with a dedicated service
account (`#479`) or an [operator-owned Google OAuth client](search-oauth.md)
(`#508`). Both use the same permission check and worker. The server maps
its private environment to a Google client once for both the routes and
the job. The [local authorization flow](../apps/server/src/search-console/local-oauth.ts)
requires the installation callback and keeps pending choices in memory.
No relay handles independent installations.

The [owner procedure](search-console.md) binds one exact property and
the site's approved host set to a connection UUID. Only public intent
belongs in site settings. Site read access sees the last observation.
All grant writes require an owner session and CSRF. API keys cannot see
Google property choices or initiate consent. There is no visitor join.

The owner checks `GET /v1/sites/{id}/search-console/oauth`. POST to
its `/start` action returns a fixed Google consent destination. An
explicit browser action leaves the dashboard. The callback at
`GET /v1/search-console/oauth/callback` consumes a single-use state
bound to the starting site and session, exchanges the code with S256
PKCE, lists readable properties and redirects to a clean local page.
State hashes, verifiers and provisional choices stay in bounded process
memory for up to ten minutes. A different session or server cannot
continue. POST to `/cancel` discards the attempt. POST to `/confirm`
requires the current flow ID, selected property, schedule and refresh
length. It tests refresh and property access, rechecks the site after
provider I/O and saves public intent and the grant in one transaction.
The sealed OAuth payload binds the refresh token to its client ID.
An absent or mismatched client cannot refresh it. The service-account
PUT never accepts OAuth material.

Migration 0054 stores an AES-256-GCM envelope under the install key.
Authenticated context binds site, connection, revision, property and hosts.
Each rotation keeps the connection but changes revision. Disconnect deletes
the row. Reconnection creates a fresh identity. Keep any later cache keyed
to the site and connection and retire it under a separate removal policy.

The server checks attachment, archive state and conflicting child hosts
under short local locks before contacting Google. It rechecks after I/O
alongside the site update timestamp and grant revision before saving.
Changing the live scope requires disconnect. A domain can include unrelated
hosts even when there are no other registered sites. Search imports
filter the provider to approved hosts on every request. Access metadata
alone is insufficient evidence of this boundary or of performance totals.

## Search Console imports (`#446`)

[Provider semantics and operator controls](search-sync.md) were checked
2026-12-13. A job on the existing runner visits one grant per turn. It
keeps a durable Pacific day cursor and a short claim. Each provider page
and final local write rechecks the approved grant, site and claim. A
probe changes health independently from the grant revision. Removing a
connection or revoking a grant invalidates work in flight.

`search_runs` holds a per-connection multirange of incomplete calendar
dates. `search_days` holds separate web and AI daily aggregates with public
page labels, caps and redaction counts. The worker replaces both scopes
together. Only the last successful day releases the requested date range
for comparisons, including after a retry. Queries that overlap a pending
range fail closed. Terms have a separate, bounded, owner-only Extended
request and no storage. Native traffic and imported history are unchanged.

## Comparing search with site outcomes (`#447`)

[Report contract and examples](search-reports.md). One local read of
stored, permitted pages and independently grouped totals spans both
Pacific windows. The server checks the connection, site revision and
run generation again after the bounded native read. A pending overlap
or a changed binding makes the report unavailable. The operator-only
terms route can fetch both top lists under the same checked claim.
It never receives the native result. Only the settings and approval in
the connection workflow are required.

The server ranks at most 62,000 returned page observations (31 days,
two periods, two scopes and 500 labels per slice). It passes at most
250 unique public host and path pairs per request to the EventStore.
`pg-search-evidence.ts` measures both periods in one bounded, read-only,
repeatable-read transaction. Each period uses one grouped session query
and at most one grouped movement query. Only bound values reach the
statements. The first or last selector chooses fixed snapshot columns.
No account, user link, trait, term, campaign, affiliate, customer id or
Plausible record participates. A session joins on site, visitor, session,
time and kind. The first pageview confirms the address. Event existence
makes a session converted once regardless of repeat events. Movement
eligibility additionally requires a recorded Google search touch, its
landing label and a corroborated session address. Monetary totals follow
the currency and sign rules in `#65`. Privacy never queries the money
tables here. No daily sales are assigned to a page.

## Site disclosure drafts (`#407`)

`POST /v1/sites/{id}/privacy-notice` reads one active site with read
scope or an owner session and CSRF. Missing, archived and out-of-scope
sites return 404. One database read checks site-local presence flags
without returning samples. Missing evidence stays unknown. Configuration
previews overlay a validated projection in memory and never change
the live site. The drafts separate available features, retained evidence
and operator checks. See [the notice contract](privacy-notice.md).

An explicit `POST /v1/sites/{id}/privacy-review` (`#411`) requires an
owner session with CSRF or both read and manage on this site.
The database locks the active site row and rereads evidence before
comparing the submitted revision. A stale revision gets 409.
`privacy_reviews` holds one timestamp and one SHA-256 digest per topic
for that site. Each digest uses an ordered list of bounded policy facts.
The live revision hashes the site ID and these fixed topics together.
It is a comparison value and confers no authority. The template has
its own version in `privacy-wording.ts`. Bump it for a material change,
independently of the API response shape. A write after the evidence
snapshot can make a review stale immediately. The next read compares
again. No polling, outbound delivery or config operation updates a review.

## Site analytics mode (`#405`, built)

[Mode comparison and upgrade](privacy-mode.md) describe what each site
collects. The account, journey, checkout, raw payment and unrestricted
event features below apply to Extended. A newly created site defaults to
Privacy. Migration 0050 marks every existing site Extended, including
archived sites. The mode cannot change. Open sessions, old credentials
and queued events therefore keep the boundary of the original site.

Browser events and backend page requests meet in `acceptEvent`. Privacy
checks paths and consent before pairing requests or counting bots. A
custom event or property also has to match the current stored plan and
the public resource rules before entering the buffer. This costs a plan
read on those submissions, including when strict mode is off. A plan
replacement after that decision governs later admissions. It does not
rewrite earlier events. Unadorned page views need no plan read.

The server checks site mode at checkout handoff, identification, credential
management, user event intake, webhook receipt and the shared payment
writer. Both the scheduled resolver and the late-link trigger skip Privacy.
Read routes enforce the same site boundary for the owner and API keys,
including direct requests outside the dashboard. Privileged database
access still reaches retained event and session rows.

## Privacy daily sales (`#406`, built)

[Backend and API contract](daily-sales.md). The site's fixed mode controls
availability. The site-scoped `daily-sales` resource checks `revenue` on
PUT and `read` on GET. Writes accept only eight bounded fields. The
original JSON text is checked as well as the parsed object to reject
duplicate keys and rounded numbers. No log or write response contains
the supplied totals.

Migration 0053 stores one current row per site, civil date and currency.
A lock on the active site serializes writers, corrections, changes of
time zone and archiving. The read takes a shared lock while resolving
coverage. Other-zone rows never add money. Each currency reports its
own counts, gross and refunds. The largest possible 366-day sums stay
below the largest exactly representable integer. Net is derived, never
supplied. An absent row never becomes a reported zero.

No link to the transaction ledger, order, customer, visitor or provider
exists. Daily sales cannot contribute to traffic labels, attribution,
reconciliation or the 24-hour Sites card. The same read can supply an
owner digest (`#26`) with its coverage. No individual alert can be
derived. Restrict access even to aggregate reports.

## What this is

A self-hosted web analytics tool that answers four questions a small product
company actually asks:

1. Which visitors paid, and where did they come from?
2. What did one visitor do, from first page to purchase?
3. Where do people drop out between two events?
4. Can my coding agent set all of this up from my repository?

The server, dashboard and Postgres stay running. The migration service
exits before the server starts. The dashboard is plain black and white.
Reports and alerts are emailed through [Molted Email](https://molted.email).

## Goals

- **Revenue is tied to the visitor.** First payments, renewals and refunds
  from the payment provider are joined to the account, the session and the
  source that brought them.
- **Everything is reachable without the dashboard.** Any setting, funnel,
  integration or report can be created from a config file in the customer's
  repository, the command line or the HTTP API. The dashboard is one more
  client of that API.
- **Visitors are not only browsers.** A customer that is an AI agent signs
  up through an API and never runs a script. Its requests and its sign-up
  are part of the same picture.
- **Small footprint.** Three long-running containers on one machine. The
  [local sizing run](../STATUS.md#local-sizing-at-two-volumes) measured
  a 2 GiB container budget. A 2 GB host remains a goal.
- **Stores nothing on the device by default.** No cookies and no device
  storage unless the site owner switches a stronger mode on.
- **Quiet interface.** Black, white, rounded corners, no branding beyond a
  wordmark.

## Not goals for v1

Session replay, heatmaps, A/B testing, feature flags, a data warehouse,
multi-tenant hosting, teams and roles, payment providers beyond Stripe
and Polar.

## Shape

```
 browser ── script.js ──────────▶ POST /api/event ─────────────┐
 your backend ── Node SDK ──────▶ POST /v1/events ─────────────┤
 Stripe ── webhook ─────────────▶ POST /v1/integrations/stripe ─┤
                                                               ▼
                                              ┌──────────────────────┐
 dashboard (Next.js) ── /v1/* ───────────────▶│ server, one Node      │
 CLI and config file ── /v1/* ───────────────▶│ process: API, jobs    │
                                              └──────────┬───────────┘
                                                         ▼
                                                     Postgres
                                                         │
                                  jobs ──▶ Molted Email API (digests, alerts)
```

- **server**: one Node process. It serves the ingest endpoints, the
  management and query API under `/v1` and the tracker script, and it runs
  the background jobs. It is the only container with a published port. It
  answers its own paths and passes every other path through to the
  dashboard, for a signed-in owner.
- **dashboard**: a Next.js app. It has no database access and no
  credentials of its own. Every page gets its data from the server's public
  API.
- **postgres**: the only datastore. No Redis, no queue broker, no column
  store.

One origin follows from that. The pages and the API share it, the sign-in
cookie is same-origin, and the ingest path sees the client's address
directly and not through Next.js.

The forwarder that passes a path to the dashboard works on raw bytes and
raw headers with `node:http`, and not with `fetch`. A forwarder
built on `fetch` fails on compression (seen in a prototype on 2026-12-06). It asks the dashboard for gzip on its
own, hands back the decoded body and keeps `Content-Encoding: gzip`, and
every client then fails to read the page. This forwarder sends the client's
own `Accept-Encoding` upstream and returns the compressed bytes and their
headers as they came, with the hop-by-hop headers removed. It adds no header
that carries the client's address and drops any the client sent. The target
of a request is refused with 400, in the error shape from "API
conventions", unless it is a plain path. A leading
double slash, a backslash and an absolute-form target are never repaired or
passed on, and the upstream address comes only from the validated
`METRICS_DASHBOARD_URL`. The server's own prefixes (`/v1`, `/api/event`,
`/script.js` and `/health`) are never forwarded.

The forwarder writes its answer to the socket itself, so its answer is final
for every method. The HTTP adapter would otherwise write a second time on a
`HEAD` request, because the framework copies the "already sent" marker into a
new response for `HEAD` and the adapter honours the marker only on another
path (checked 2026-12-07 in `@hono/node-server` 2.1.11 and `hono` 4.13.23).
The listener hands the adapter a plain marker response whenever the head of the
answer has already been written. The adapter has no hook for an error it meets
while writing, so a test starts the real listener, sends `HEAD` and `GET` to
every kind of answer and asserts that everything on standard error is a line of
the logger.

The built server was checked on 2026-12-06 in front of `next start` for a
Next.js 16.5.0 page that streams (a `Suspense` boundary resolving after 2 s),
outside compose. With no `Accept-Encoding` the first bytes arrived after
about 70 ms and the last after about 2.05 s, in 3 pieces. With gzip they
arrived after about 16 ms and about 2.01 s, and both a Node client and
`curl --compressed` decoded the page. The body matched the direct one, so
nothing buffers.

`/health` waits up to 4 seconds for the database probe and 2 for the
dashboard probe, which run at once, so it answers within 4 seconds. The
database got more time in `#157`, because Postgres on one core that runs a few
reads answered `select 1` after more than 2 seconds, and `/health` answered
503 thirty-two times in six minutes with the database alive. A database that
does not answer still turns it to 503 after 4 seconds. The compose check of
the server waits 8 seconds, longer than that, and fails after six misses in
a row.

The app cannot report its own death. An outside check on `/health` is part
of the operations recipe.

### Background jobs (`#63`)

The server's scheduled work runs inside its own process, on one table in
Postgres, with no broker and no second process. A small table and our own
code were chosen over a queue library such as pg-boss or graphile-worker,
because a library is a new runtime dependency with its own schema outside
`db/migrations` and its own polling, for jobs that need neither (three
when `#63` chose, now including Search refresh and the email outbox). The
code is in `apps/server/src/jobs/`.

**A job is a schedule, declared in code.** `schedules.ts` holds the list. An
entry has a name, a sentence, an interval and a `run` function, and may set
its retry limit (default 5), its lease (default 15 minutes) and its grace
(default 15 minutes). A later feature adds its job there, and it shows in
`GET /v1/jobs` and in `doctor` with nothing else to change. A job has no
payload. Every consumer named so far (`#24`, `#102`, `#16`) wants a recurring pass,
so a one-off job with stored arguments was not built.

**The table.** `jobs` holds one row per schedule, which is both its next run
and the outcome of its last ones: its state (`pending`, `running` or `dead`),
when the next attempt is due, the attempts of the current run, the holder's
token and lease, and the times of the last start, success and failure with
the class name and driver code of the last error. It never holds the message
of an error. It does not grow with time. A row whose name no code declares is
left alone.

**The claim.** Each tick, every 10 seconds, the runner adds a row due at once
for a schedule that has none, then claims due rows one at a time until none is
due. A claim is one transaction that selects one due row `for update skip
locked` and sets it `running` with a new random token and a lease. A second
server skips a row the first is claiming and sees it held after the commit,
so two servers do not start one job together. The outcome is written only
where the row still holds the token. A finish whose claim was taken over
writes nothing and logs `job_claim_lost`.

**The contract of a job.** A job finishes well within its lease and is safe
to run twice, also at the same time. The claim does not promise more than
that. A lease that passes while a slow holder still runs, and a claim given
back at shutdown while the job is still in progress in that process, both let
another server start the job while the first run goes on. A job takes a lock
of its own where two runs must not overlap, as `ensurePartitions` does with an
advisory lock, or does work that two runs at once cannot harm, as the two
deletes do. A new job, such as the late resolution of `#24`, holds to this.

**The clocks.** In the server every stored time of the jobs is written with
the database's clock (`clock_timestamp()`). That is the due time, the lease,
the last start, success and failure, and the runner's heartbeat. The health route
judges them with the same clock, read in one statement with the heartbeat. So
a server whose own clock is wrong cannot take a live claim early, keep a
stopped runner `seen` or call a live one `not_seen`, and the route and the
claims agree on what is overdue and what is held. The claim returns the
`last_started_at` it wrote. The runner passes that instant to the job as
`now` (`#236`). Salt and idempotency key cutoffs and the partition horizon
therefore follow the database clock. The local clock still paces the
heartbeat and measures elapsed time for logs. Tests can inject a fixed clock.

The visitor resolver still chooses a salt and triggers daily cleanup by
event time. Its backstop deletes only days before both the event's previous
UTC day and the database's previous UTC day. A fast server cannot erase
either active database day. A slow one may keep older salts longer when
the scheduled jobs are off. Keep the clocks synchronized for event times.

**Retries and the dead state.** A success sets the next run one interval
later. A failure is tried again after 30 seconds, doubled with each attempt
and never more than an hour. After the limit the run is `dead` until its next
slot one interval later, when a fresh run starts at attempt 1, so upkeep that
fails for an hour heals itself without a person and is still seen as
`failing` until it does. A changed `everyMs` takes effect only after the row's
next run, because the time of that run was written when the last one ended.

**A crash and a shutdown.** A server that dies mid-job leaves its row
`running`. When the lease passes, the next claim counts that attempt as a
failure with the class `LeaseExpired` and runs the job again, or makes the run
`dead` when it was the last attempt. A job that overran its lease and was run again
by another server still ends `ok` in the health route. Only the `job_claim_lost`
line in the log of the server that overran shows it. At shutdown
(`apps/server/src/shutdown-plan.ts`) the runner stops claiming first, the
event buffer and the other writers drain as before, and only then does the
server wait for the job in hand, for at most 2 seconds, just before the pools
close. A job still running then gives its claim back, so it is due at once for
another server or a restart, and its attempt does not count. That run may go
on for a moment in this process while another server starts the job, which
the contract above allows. A job waiting on a lock can no longer use up the 8
seconds the buffer needs.

**The switch.** `METRICS_JOBS` is `on` by default. A second server on the same
database sets it `off` and starts no runner. Its API, the health route
included, answers all the same. At least one server must leave it on, or no
partition is made ahead and the idempotency keys of server events are never
deleted and grow, which the health route shows as `never_seen` or `not_seen`.
Old salts do not wait on the switch (see "How the id is made").

**Health from outside.** `GET /v1/jobs`, for the `read` scope and refused to a
key restricted to one site, lists every schedule the code declares, read from
the table each time, so a restart or a server with jobs off gives the same
answer. Each has a state, judged in this order. `never_ran` when no attempt
has finished, which is never healthy. `failing` when the last attempt failed
after the last success. `overdue` when the run was due longer ago than its
grace and has not finished, which is what a job stuck in its run looks like.
`ok` otherwise. `overdue` is also a flag of its own.

**Whether any runner is alive.** The job rows cannot tell a runner that
stopped from one with nothing due, because every next run is in the future
either way, so each job would read `ok` for up to its interval and a grace. So
a running runner writes the time it ticked into `job_runner`, one row for the
install, at most once a minute, at the start of a tick and after each job, and
never moves it back. The route's `runner` is `seen` when that time is at most
3 minutes old, `not_seen` when it is older, and `never_seen` when no runner
ever ticked, as on a fresh install before the first tick. A single job that
runs longer than 3 minutes makes a live runner look `not_seen` until it ends.
The answer also says whether the server that answered runs jobs, and nothing
about which other server does. A server that is down answers nothing, so an
outside check on `/health` still belongs to the recipe. `folkstats jobs`
prints it, and the `jobs` check of `doctor` judges it with one outcome for the
install, not one for each schedule, naming each job that is not healthy.

**What a job may block.** A job runs on the ingest pool, so it holds one of its
connections while it runs. `partitions_ahead` makes a partition with
`create table ... partition of events`, which needs an AccessExclusiveLock on
`events`. While it waits for that lock every insert into `events` waits
behind it, and the event buffer drops once it holds 5,000 events. So the job's
transaction sets `lock_timeout` to 2 seconds. Behind a slow report or an open
transaction it fails with 55P03 within 2 seconds and is retried with backoff,
and ingest waits at most that long. With the lock held, making a partition
scans `events_default`, which no index shortens, so the same transaction sets
`statement_timeout` to 10 seconds. A default partition that holds many rows
fails the job with 57014 within that bound and frees ingest, and the job then
fails until those rows are moved, which the health route shows. Three of the
other jobs delete rows from small tables of their own and block nothing, and
`late_resolution` locks only revenue rows and customers.

The daily [retention pass](#native-retention-102) can block writers
across sites when data expires. Check `purge` separately in job health.

**The jobs today.** `partitions_ahead`, daily, makes the monthly partitions
of `events` for the current month and the three after it. `old_salts`, hourly,
deletes the visitor salts of the days before yesterday, beside the delete each
process makes on the first event of a day. The job also deletes expired
visitor credentials. `old_server_event_keys`, hourly,
deletes the idempotency keys of server events older than 48 hours, which no
request deletes any more. `old_stripe_links`, hourly, deletes what a Stripe
subscription's checkout said when its first invoice has not come within 21
days (`#264`). `late_resolution`, hourly, resolves again the money
that is not attributed (`#24`, see "Money that arrives before its story"). It
locks its rows with `skip locked`, takes its customers' locks in one order,
writes a row only when its result changes and waits at most 2 seconds for a
lock, so two runs at once harm nothing. It takes no lock on `events` or
`sessions`, so ingest never waits on it. Every 30 seconds `search_sync`
checks for a Search import and `email_outbox` checks for
[due messages](#email-through-molted). Hourly, `weekly_digest` queues
the [reports due that day](#weekly-digest-26).

### Repository layout

```
apps/mcp/           local single-site MCP process started by an agent host
apps/server/        HTTP API (Hono), ingest, query engine, jobs, integrations
apps/dashboard/     the dashboard, a Next.js app (App Router, shadcn/ui), no database access
packages/api-client/ the typed API client, generated from apps/server/openapi.json
packages/core/      shared types and zod schemas: events, config file, API contracts
packages/web/       the browser tracker: the script and the npm module
packages/node/      the server-side SDK: track, identify, revenue, request helpers
packages/cli/       the `folkstats` command
db/migrations/      sequential SQL files
docs/               this file, design rules, API notes
```

TypeScript throughout, pnpm workspaces, Turborepo, Vitest, Playwright.
Biome is the only lint and format tool.

Versions pinned by the scaffold (checked 2026-12-06 with `npm view <package>
dist-tags` and https://nodejs.org/dist/index.json). Node 26.14.0 (the active
LTS, 24 is still maintained), pnpm 12.26.0, Turborepo 2.11.13, TypeScript
7.0.2, Vitest 5.1.2, Biome 2.6.10, Next.js 16.5.0 with React 19.3.1.
Turborepo 2.11.13 is pinned because 2.11.14 was published on the day of the
check and the package manager's release-age guard holds back releases that
new. The Docker issue (`#17`) pinned Hono 4.13.23, @hono/node-server 2.1.11,
zod 4.6.7 and pg 8.23.1 the same day. The API conventions issue (`#25`) pinned
@hono/zod-openapi 1.6.4. Other versions seen the same day and
not yet pinned: Kysely 0.29, Tailwind 4 and Playwright 1.65.

Postgres, checked 2026-12-06 at https://www.postgresql.org/versions.json. 19.0
is the current major and was released on 2026-11-19. 18 is at 18.7. The
stack pins major 19 (`postgres:19-alpine`). It is a first release of a
major, so 18 is the fallback if anything misbehaves. The official image
since 18 keeps its data in a versioned folder (`/var/lib/postgresql/19/docker`
for this image, inspected 2026-12-06), so the named volume mounts at
`/var/lib/postgresql` and not at the older `/var/lib/postgresql/data`.

The server listens on port 3210 inside its container. The compose file
publishes it on `127.0.0.1` only, at `METRICS_PORT`, which defaults to 3210.
No port number was decided before `#17`, so this default is easy to change.

## Principles

These are the rules the rest of the design follows. `CLAUDE.md` turns them
into checks.

1. **API first, with surface parity.** A feature is done when it works from
   the HTTP API, the CLI and the config file. The dashboard may call only
   routes that are in the generated OpenAPI document. It has no database
   access: its package may not depend on the database layer or the
   server's code, and a check enforces that. The CLI keeps a
   registry that maps every operation to a command, and a test invokes each
   one.
2. **The config file owns what it declares.** `metrics.config.json` in the
   customer's repository holds the site settings, the tracking plan, the
   funnels and the email reports. Each resource records who manages it. A
   resource that came from the file is read-only in the dashboard, and
   `apply` only removes resources the file once created.
3. **Everything a visitor sends is untrusted.** Paths, referrers, user
   agents, event names and properties are attacker-controlled strings. The
   dashboard renders them as text. Output that an agent reads leaves free
   text out unless it is asked for. Nothing interprets them.
4. **Collect less.** The IP address is used to compute a hash, then
   dropped. It is never stored or logged. Query strings are stripped except
   for an allowlist. One exception, for the claim and the sign-in only: the
   attempt limit keeps a keyed hash of a client's address (of its /48 for
   IPv6, `#317`) in memory for at most a day after that client's last
   attempt (`#341`), with a key that dies with the process, so that one
   stranger cannot lock the owner out (`#164`). It is never stored or logged.
   See "The attempt limit" under "Security". The limits on rate of
   `/api/event`, for events, browser identifies and the ids of a page (`#66`,
   `#83`, `#54`), keep a keyed hash of it with the site key in memory until its
   bucket has refilled, 30 seconds at the defaults of events, 20 seconds for
   an identify or an ids question, and at most an hour within the settings'
   bounds (see "Ingest limits"). The Stripe webhook's share of bodies in
   flight for each address (`#29`) keeps one too, of the address or, for IPv6,
   of its /48 (`#243`), only while that address has a body in flight, which is
   from before its body is read until its answer is made. It also compares
   the address in memory with Stripe's published list of webhook addresses,
   to decide whether it may take a kept slot, and keeps nothing of that
   (`#318`). See "Stripe adapter". Since `#114` a site's traffic rules
   may name an address or a range, which is the operator's own data and is
   stored as a setting, and ingest compares the client address with it in
   memory before the address is dropped, on `/api/event` and on
   `/v1/page-requests`, where it is the visitor's address the site's backend
   passed on (`#89`). Only the rule's name is counted. A page view a rule
   matched on a site that reports page requests keeps its visitor id, a
   keyed hash of the address, in memory for the one-minute window that pairs
   the two halves of a page. The first page view of any site with traffic
   rules after the window removes it, so on a quiet server it stays until
   that call or a restart, and never more than 80,000 such marks are kept.
   See "Traffic rules".
5. **A number comes with its freshness.** Each report API answer gives the last
   event time by source. The [dashboard](design.md#rules) shows warnings
   where that activity affects a report. A check that cannot fail is not a
   check, and a healthy line must not look the same as a blind one. Built in
   `#38` as the freshness block of every query answer (see "Freshness"). A site
   that never received an event is `never`, which is not `stale`, and a
   synthetic test event never counts as fresh data.
6. **Revenue reconciles against someone else's number.** Attributed and
   unattributed revenue are both sums over stored rows, and the total is
   compared with what the payment provider itself reports. Unattributed
   money is a visible row, never a remainder and never dropped.

## Many sites

**Database ownership (`#579`).** [Migration 0067](../db/migrations/0067_workspace.sql)
binds the single optional owner and every site to the same fixed
workspace row. The site slot has one value, so a separate index on
that column would not narrow a lookup. Existing slug, hostname and
site-key indexes remain local to the database. Workspace identity
is internal. A request, API key or configuration file cannot select a
different database.

One install holds many sites. The owner of this project tracks about
twenty domains, so that is the size the design is checked against.

- **A site** is one product's web presence. It can have several hostnames,
  such as the apex, `www` and subdomains, and they are counted together.
  Separate products are separate sites. A site has a slug that is used in
  dashboard addresses, in the config file and on the command line.
- **Sites are walls.** The visitor hash includes the site, so the same
  person on two sites has two unrelated ids, and nothing follows a person
  from one site to another. A key can be restricted to one site. A config
  file declares exactly one site, and `plan`, `apply` and a prune never
  reach another one. That matters because many repositories apply to one
  server.
- **The first page is the Sites page** (`#118`). One card per site, in a grid
  (`#168`). Each shows the primary host name, a local initial (`#516`), the
  saved name when sorting by name, visitors in the last 24 hours and a line of
  the hours. The summary API still gives the change against the 24 hours
  before and the freshness, and the card leaves them out by the owner's
  decision, so a silent site shows in its line. The card shows live
  net revenue by currency (`#171`), also at zero, or Not connected.
  Search, sorting and pinning. A pin is set from a Pin
  button on each card, a plain form (C11a, `#147`), or through the API. The
  totals line adds only page views. There is no visitor total across sites, in
  the page or in the API, and a test holds that. A visitor id is made for one
  site and one day, so one person on two sites is two ids, and nothing
  follows a person from one site to another. A sum would count that person
  twice and would say something the data cannot. An install with one site
  that is not archived skips the page on sign-in. See "The summary of every site" below.
- **One payment account can feed several sites.** Each site's webhook
  endpoint would then receive every payment of the account. A site's Stripe
  section names the products or prices that are its own, and connecting a
  second site to an account already in use is refused until both have that
  filter.
- **One digest, not twenty.** By default a recipient gets one weekly email
  that covers all their sites.
- **Demo sites are marked.** The demo data (`#19`) makes 24 sites of very
  different sizes, one that went silent and one that never received an event,
  so the Sites page and the timing runs have a realistic many-site install.
  They carry the mark `is_demo`. Every row of their events and sessions
  belongs to a demo site, so reset finds it through the site. A demo site
  never shares a slug or a host name with a real one, and seeding refuses when
  one would. See "Demo data" under Storage.

**What is stored for a site** (built by `#40`, 2026-12-06, migration
`0002_sites.sql`). Sites are not event data. They have their own table
module and their own store, outside `EventStore`.

| Field | Why it is stored |
|---|---|
| `id` | The key that events, keys and config refer to. A random UUID made by the database, so an id says nothing about how many sites exist or in what order they were made |
| `slug` | The name in dashboard addresses, the config file and the command line. Lower case letters, digits and single dashes, up to 63 characters. Unique on the install, enforced by the database |
| `name` | What a person calls the site. Text, shown as text |
| `site_key` | The key the tracker script names its site with. Made by the server from Node's `crypto` (`mm_` and 32 hex characters), unique, returned with the site. A client can never set or change it |
| `time_zone` | Day buckets are cut in the site's own time. An IANA zone name that the runtime accepts and the database lists, aliases such as `Asia/Kolkata` and `US/Pacific` included, or `UTC`. Stored as given. The runtime's own list holds one name per zone and would refuse the aliases, so it is not the check. Default `UTC` |
| `base_currency` | Revenue is reported in it. A code the runtime lists. Default `USD` |
| `settings` | An object. `analytics_mode` (`#405`) is fixed at creation, either `privacy` (default) or `extended`. `default_kinds` (`#116`) is the dashboard’s initial selection (see the config reference). `excluded_paths` and `allowed_params` (`#32`) are lists that are empty by default (see "The event"). `stale_after_minutes` (`#38`) is a whole number of minutes from 5 to 43200, and a site that never set it follows the default of 2880, which is two days (see "Freshness"). `attribution_lookback_days` (`#18`) is a whole number of days from 1 to 365, with a default of 30, and bounds the last touch of money (see "Joining money to an account"). `attribution_settle_days` (`#24`) is a whole number of days from 1 to 90, with a default of 7, for which the hourly pass resolves money that is not attributed again (see "Money that arrives before its story"). `site_events_per_minute`, `site_event_burst`, `address_events_per_minute` and `address_event_burst` (`#66`) are the site's limits on rate, whole numbers inside bounds, with defaults of 6000, 3000, 600 and 300 (see "Ingest limits"). `max_event_names` and `max_property_keys` (`#180`) cap how many distinct custom event names and property keys the site's browser events may create, whole numbers from 1 to 10000 with defaults of 500 and 1000 (see "The register of names and keys"). `require_consent` and `respect_gpc` (`#82`) are the operator's privacy choices. `require_consent` is true, false or null, null meaning nobody has decided, which is what a site holds until it is set. `respect_gpc` is a boolean with a default of true. Ingest reads both (`#93`, see "Consent at ingest"), and `doctor` fails its `consent` check for a site whose `require_consent` is null. `strict` (`#192`) is a boolean, false by default, and with it on ingest holds the site's custom events and page views to its tracking plan (see "Strict mode"). `trait_keys` (`#178`) lists the trait keys an identify may store, at most 20, empty by default, and `traits_allow_email` is a boolean, false by default, that lets a trait value hold an email address (see "Traits"). `declared_bots` (`#57`, `#213`) is `count` (default), `drop` or `keep` for declared crawler events (see "Declared bots"). `traffic_rules` (`#114`) is the site's list of traffic rules, at most 50, empty by default, each with a name, an action and one of `user_agent`, `address`, `marker` and `server_marker`, an address stored in its one spelling (see "Traffic rules"). Only a value the owner chose is stored, and the site resource shows the value in force. The API refuses any other key, so nothing a client invents is stored. The rules and limits of every key live in `packages/core/src/site.ts`, which the config file's schema shares (`#82`) |
| `archived_at` | An archived site stops accepting events and is left out of lists unless asked for. Its configured retention still applies |
| `is_demo` | True for a site that the demo data commands made (`#19`, migration `0008`). False for every other site. The API shows it as `demo` and can never set or change it, and a body that names it is refused. Demo reset deletes the sites where it is true, with their rows, and nothing else. Seeding refuses to write into a site where it is false and that holds events, unless forced |
| `last_test_event_at` | The time of the site's latest synthetic test event (`#38`, migration `0009`), or null. Moved forward only, in batches of at most one a second, and never through the sites API. Nothing a visitor wrote is kept with it. See "Freshness" |
| `pinned_at` | The time the owner pinned the site to the top of the Sites page (`#118`, migration `0010`), or null. A preference of the install, not a setting: it is not in `settings`, a create or a change refuses a body that names it, and it is in no config file. Written only by `PUT` and `DELETE /v1/sites/{id}/pin`, which never move `updated_at`. An install has one owner in version 1, so the pin belongs to the install, and when sign-in lands (`#47`) the routes sit behind it and the stored pins do not move. The site resource shows it as the read only `pinned` |
| `created_at`, `updated_at` | For sorting, and to tell when a setting last changed |
| `collecting_since` | The earliest stored event time excluding retained declared crawler events (`#24`, migration `0029`), or null while the site has received no qualifying event. A server event keeps a `time` up to 24 hours back as its `received_at`, so when one is the site's first, this is up to 24 hours before the server first heard from the site, and it is never moved later. Money whose payer first paid before it is "before install". Backfilled from the events, and set the first time money is resolved on a site that has an event. Stored so that it does not move when old events are deleted. Not in the API's site resource |

Host names are a second table, `site_hostnames`, with one row per host name
and the host name as its primary key. A list inside the site's row could not
make the database refuse a host name that two sites hold, and a child table
can: the primary key does it, even when two requests race. Rows keep a
position so the list comes back in the order the owner gave. They go with
the site. A host name is normalised before it is stored (lower case, ASCII
form, no trailing dot) and refused when it holds a scheme, path, port,
wildcard, user, address or anything that is not a host name. The database
checks the stored form again. An archived site keeps its host names, so
another site cannot take them until the owner changes the archived site's
list. The list stops accidents and is not authentication, and the site key is
public and is not authentication either. Since `#66` ingest drops and counts an
event whose page is on a host name that is not on the list (see "Ingest
limits").

The routes are `POST /v1/sites`, `GET /v1/sites` (search over name, slug and
host names, a sort field from a fixed list, `include_archived`, `limit`),
`GET /v1/sites/{id}` and `PATCH /v1/sites/{id}`, which also archives
(`archived: true`) and restores (`archived: false`). Bodies refuse any key
the schema does not list. Since `#47` they need the owner's session, and a
write made with the session's cookie needs its CSRF token (see "The owner's
sign-in" under "Security").

`PUT /v1/sites/{id}/pin` and `DELETE /v1/sites/{id}/pin` set and clear the
pin. Both are idempotent, answer `{ "id", "pinned" }`, answer 404 for a site
that does not exist and work on an archived site. A pin is a preference and
not configuration.

`POST /v1/sites/{id}/pin` does the same by the method an HTML form has, with
`pinned` set to `true` or `false` (`#147`). It is the same path, the same store
call and the same rules (the owner's session or a `manage` key, and 404 for a
key restricted to another site). It takes JSON, which gets `{ "id", "pinned" }`,
or a form, which gets a 303 to `/`. A form carries the session's CSRF token in
the field `csrf_token` and must come from this origin, like the sign-out form
(see "Forms" under "Security"). It is the Pin button of the Sites page, the
first form after sign-in that changes data. The button's `action` is
`FORM_ACTIONS.pin(site.id)` in the dashboard's API module, which puts the
encoded id, a UUID the server made, into the fixed path, and the dashboard's
third guard reads that entry. The page has no script, so the card moves after
the 303 reloads the page.

### The summary of every site (`#118`)

`GET /v1/sites/summary` is the one request of the Sites page, so the page
does not call the API once for each site. It is defined before `/v1/sites/{id}`,
so the word is never read as an id, and a test holds that. It answers, for each
site it may read, the id, name, slug, main host name (the first one given),
`archived_at`, `pinned`, visitors, page views and live net revenue in both
the last 24 hours and the 24 hours before, 24 hourly points for the small graph, and the freshness
block of the query routes, worked out with the site's own
`stale_after_minutes`. It also answers the window (`since`, `until` and
`previous_since`) and `totals`, which are page views for the two windows summed
over the sites in the answer. Search (`q`, the same match as the list of
sites), `sort` (`visitors`, `name`, `last_event`), `direction` and
`include_archived` have fixed lists. Pinned sites come first in every sort,
then the sort, with ties broken by name and id. A site that never received an
event comes last in `last_event`, in either direction. The answer holds at most
1000 sites.

**What the numbers are.**

- The window is the 24 hours that end at the server's clock, and the
  comparison is the 24 hours just before it, so the two have the same length.
  Both are cut on the instant and not on a site's day, because the page is
  about what happened lately, and it is not the range a query route takes (a
  range there is whole days in the site's zone).
- Visitors are distinct visitor ids among the events received in the window,
  any type, and an event with no visitor id adds none. An id lasts one day
  (see "How the id is made"), so a person who visits on either side of the
  change of the salt is two ids in one window. Nothing here tries to join the
  two. It is not a count of people.
- Page views are `pageview` events. A custom event adds a visitor and no page
  view. A test event is in no number, as everywhere.
- Live revenue (`#171`) is null unless the site holds a live Stripe signing
  secret (`#212`) or has stored live money of any age, including direct reports.
  Webhook health is a separate doctor check. Test
  money and test secrets never count. `revenue.last_24h` and
  `revenue.previous_24h` group by currency using `occurred_at`. Each
  `net_minor` adds payments, renewals and reversals and subtracts refunds and
  disputes. It is null if the sum exceeds the safe integer range. The base
  currency comes first, even at zero. A settled pair replaces the original
  pair only when settled in the base currency. Every amount carries
  `minor_unit_digits` (`#313`). The CLI reads both windows with `sites summary`.
- The 24 hourly points are cut on whole hours of the clock in UTC, oldest
  first, and the last one is the hour in progress, counted up to the clock.
  The first point starts on the whole hour 23 hours before that one, so it can
  start up to an hour after the window starts, and the points' page views can
  add up to a little less than the window's.
- It counts people by default and takes comma separated `kinds` (`#116`). A declared bot (`#57`) and an event a traffic rule marks
  `internal` (`#114`) are never stored as events, so they are in no number
  here either. A page request a site's server reported (`#89`) counts here as
  a page view of its visitor.

**How it is read.** `EventStore.siteActivity` takes the ids of the sites it
may read and nothing else. The route passes every site it found for the
owner and for a key for every site, and only its own site for a key
restricted to one site (`#55`), and a store test shows that only the sites
given come back. It runs three statements in one read only
transaction on the query pool, under the query time limit, with the same
`busy` (503) and `query_timeout` (504) answers as the query routes. The first
reads the events of the sites given from 48 hours back to the clock once and
groups them by site and by hour. The second reads each site's latest
events by kind and its live Stripe verification time for freshness (`#212`).
The third groups live money for the same sites over the last 48 hours.
Only a site with no rows in those hours needs a probe for live money
outside the window. It stops at one row. The count of statements does
not grow with the number of sites.
The clock is passed in, so a test sets it.

**Earlier plan, before `#212` and `#171`.** Measured on 2026-12-07 on a scratch
database seeded with `pnpm demo:seed --events 1000000` and an end date of today, which is 24
sites and 995,600 events with 26,934 of them in the last 48 hours: the whole
store call took 32 ms warm (85 ms on the first call). The first statement is a
bitmap scan of the one partition of the month on the index by site and time,
14,703 rows, two sorts and a group, 24 ms of execution. The second is 24 probes
of the index by site and time that read the 29 partitions, with every heap
fetch avoided, 1.3 ms. The latest event read is not the slow part at 24 sites.
No index was added.

## Collecting

### Browser

`script.js` is served by the app. The size budget is 3 KB gzipped, enforced
by a test in `pnpm test` that measures the built file with Node's `gzipSync`
at its default level. (Measured 2026-12-06: Plausible's default script
transfers at about 1.3 KB gzipped and Umami's at about 4.2 KB.) Built by `#27`,
2026-12-06. The script as `tsc` writes it was about 1.7 KB gzipped, and with
the address cleaning of `#32` it was 2416 bytes, and 2397 bytes on 2026-12-07.
Since `#150` the build minifies it. Since `#86` the tracker's body is one core,
`packages/web/src/tracker.ts`, that the script and the npm module both call,
and the last build step (`packages/web/build-script.mjs`) bundles it with
`rolldown`. The script's entry (`src/script.ts`) and the core become one
classic script, `dist/raw/script.js`, which is minified to `dist/script.js`,
the file the server reads and serves. Before `#86`, `tsc` wrote
`dist/raw/script.js` from one file. The minifier is the one
that ships inside `rolldown` (the oxc minifier), and `rolldown` is pinned
exactly as a
development dependency of `packages/web` only, so the image's runtime stage
does not hold it. It never mangles property names, so `window.folkstats`,
its methods, the `data-` attribute names and the field names of the event are
as written, and a test holds that. It shortens local names, drops comments,
targets ES2020 like the source, escapes non-ASCII text and makes no source
map. Two builds give the same bytes, and a test holds that. Measured
2026-12-10 with `ids()` of `#54` and its review, the minified script is 2487
bytes gzipped and 5166 raw, which leaves 585 bytes of the budget. Before it, with the shared core of `#86` and the traits of `#178`, the minified
script is 2154 bytes gzipped and 4387 bytes raw, which leaves 918 bytes of
the 3072 budget. The same script built from `main` with the traits of `#178`
and before `#86` was 2073 and 4184. The 81 bytes more are the price of the
shared core's interface, the settings object whose property names the
minifier keeps and the API it hands back, which is a reading of the output
and was not measured part by part. Before `#178` the shared core measured 2067
and 4208, and the script 1969 and 3973 earlier that day,
with the consent gate and Global Privacy Control (`#93`) and its review (1946
and 3927
before that review, 1809 and 3617 on 2026-12-09
with `identify` (`#83`) and its wait for the page view, 1740 and 3417 earlier
on 2026-12-09 with the reset mark and the
queued reset of `#79`, 1695 and 3310 on 2026-12-08 with the
`googsrc` marker of `#151`,
and 1670 and 3259 on 2026-12-07, before the marker). The package's other entries (`dist/index.js`, `dist/browser.js`,
`dist/clicks.js` and `dist/react.js`) are not minified. The
script:

- sends a pageview on load and on client-side route changes, or sends
  nothing automatically in manual mode,
- exposes `track(name, props)`, `page()`, `reset()`,
  `identify(userId, proof)` (`#83`), `consent(granted)` (`#93`), and the name
  and `ids()` (`#54`), which gives a promise of the visitor id and the
  session id of the page's open session for checkout (see "The ids of a
  page"),
- sends no events before `consent(true)` when its tag carries
  `data-require-consent`, and nothing at all when the browser sends Global
  Privacy Control, unless its tag says `data-respect-gpc="false"` (`#93`, see
  "Consent in the script" below),
- cleans the page address and the referrer before anything leaves the page
  (see "The event", "What survives from an address"). It sends the origin, the
  path without path parameters and only the allowed query parameters, and a
  click id as the flag `click_id` with no value. It never reads the fragment,
- sends nothing on an excluded path, for a pageview, `track` or `page`, also
  after a client-side navigation into one (`#32`),
- installs its global as an own property of `window` and never throws into
  the host page.

The last three points come from a production site that had to build them
around its current tracker by hand.

**[Optional markup clicks](recipes/tag.md#optional-click-events) (`#567`)** use
a separate module. A passive listener on the document captures the click
before a router changes the source path. It reads only the nearest
`data-folkstats-event` and passes an approved name to the initialized
tracker. There is no new transport or server setting.

Design references checked on 2026-12-17 include
[Umami's event attribute](https://docs.umami.is/docs/track-events)
and [Plausible's classes](https://plausible.io/docs/custom-event-goals).
Plausible describes marked wrappers and editors that rewrite class names.
Folkstats uses a namespaced attribute and leaves child handlers intact.

**Settings** are `data-` attributes on the script's own tag. They are text
from the embedding page. The script never evaluates one, and uses an address
only after parsing it and finding `http` or `https`.

| Attribute | Meaning |
|---|---|
| `data-site` | The site's public key. Required. With none, or an empty one, the script does nothing at all |
| `data-endpoint` | Optional. Where events go. A relative value is resolved against the page's own origin, as a first party rewrite needs. The default is `/api/event` on the origin the script was loaded from |
| `data-manual` | Present means no automatic pageview, no route pageview and no restore pageview. `track` and `page` still work |
| `data-exclude` | Optional. Comma separated path patterns, each exact (`/thanks`) or ending in `/*` (`/admin/*`). On a path that matches, the script sends nothing at all. The rules are the ones in "The event". A site lists the same patterns in its settings, where the server enforces them too |
| `data-params` | Optional. Comma separated names of extra query parameters to send, in lower case, such as `plan,promo_code`. The server keeps a name only when the site's `allowed_params` setting lists it too, so a name here that the setting lacks is sent and then dropped. A click id name here changes nothing, because click ids are taken out first |
| `data-persistent` | Opt into a first-party visitor cookie for an Extended site on a same-origin HTTPS endpoint. See [Persistent identity](persistent-identity.md) |
| `data-require-consent` | Present, with any value, `false` included, means the script sends nothing until the page calls `consent(true)` (`#93`). A site whose `require_consent` setting is true needs it, because the server drops what arrives without the mark of consent |
| `data-respect-gpc` | Optional. Only the exact value `false` changes anything. With it the script sends even when the browser sends Global Privacy Control. Any other value, `FALSE` included, or none, means a browser that sends it gets nothing sent (`#93`). The script reads this attribute and never the site's `respect_gpc` setting, which is what the server does. So a site that turns `respect_gpc` off must also put this attribute on its tag, and a tag without it shows no drop, because the script sends nothing |

**What leaves the page** is the site key, the type, the name, the
properties, the page address and the referrer when there is one, both
cleaned, `click_id: true` when the page address held a click id, and
`consent: true` once the page has called `consent(true)`. Nothing else is
read from the page, besides `navigator.globalPrivacyControl` (`#93`), which
decides whether anything leaves at all and is never sent. The referrer is left out when it is on an
excluded path, and after a move from an excluded page the next page has no
referrer, so an excluded path never leaves as a referrer either. The script reads
no cookie and uses no `localStorage`, `sessionStorage` or IndexedDB, and
stores no visitor id by default. In persistent mode the page adds a
random nonce and the browser handles a host-only HttpOnly cookie. A property whose value is not a string, a
number or a boolean is left out, and the rest is sent. The script drops an
event whose body is over the payload cap of 8192 bytes. The server is the
authority for every other cap (see "The event").

**Delivery.** Every event goes out through a mechanism meant for requests
that outlive the page, because the event fired just before a navigation, a
form submit or a tab close is often the most valuable one, such as the click
on a buy button.

- A persistent tracker uses same-origin fetch and waits for each POST
  before the next request. It can lose a queued event on navigation.
- Otherwise `navigator.sendBeacon(endpoint, string)` is tried first. A string body
  goes out as `text/plain;charset=UTF-8`, which needs no CORS preflight.
- If the beacon is missing, throws or returns false, `fetch` is used with
  `method: "POST"`, a `text/plain` content type, `keepalive: true`,
  `mode: "no-cors"` and `credentials: "omit"`, and its rejection is
  swallowed.
- Never `XMLHttpRequest`, and never a request that needs a preflight.
  With the default tracker nothing has to complete a round trip before an event leaves, which is why
  `/api/event` takes `text/plain`.
- `track` and `page` return at once. A caller never has to delay a
  navigation to wait for an event, and a page should not try.

Checked 2026-12-06 on MDN, the Fetch standard and caniuse. `sendBeacon` is
"intended to be used for sending analytics data to a web server" and has
"been available across browsers since April 2018"
(https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon).
`keepalive` works across browsers only "Since November 2024"
(https://developer.mozilla.org/en-US/docs/Web/API/Request/keepalive), which
is why the beacon comes first and `keepalive` is its fallback. A beacon's
"total size of queued data is limited to 64 KiB" and "the body size for
keepalive requests is limited to 64 kibibytes"
(https://developer.mozilla.org/en-US/docs/Web/API/RequestInit), eight times
the payload cap. Whether that 64 KiB is shared by every request in flight is
unverified, because the text read did not say. A cross-origin POST needs no
preflight with a `text/plain`, `application/x-www-form-urlencoded` or
`multipart/form-data` content type (https://fetch.spec.whatwg.org/, the
CORS-safelisted request-header definition). Whether a beacon or a keepalive
request is throttled or dropped in a background tab, or when a mobile app is
closed, is unverified. Nothing on the pages read says so.

**What delivery does not promise.** Nothing is sent when the script is
blocked, for example by an extension, or when the device is offline. There is
no retry queue, because the script stores nothing on the device. A request
the browser accepted can still be lost on its way. Measured 2026-12-06 in
the Chromium the tests ran on, a plain request started in a click handler
was also received by a local server before the page went away, so the tests
tell the transports apart by whether the browser kept the connection until
the answer, and a real network is where the difference matters.

**Route changes.** The script wraps `history.pushState` and
`history.replaceState`. Each wrapper calls the original with the same `this`
and arguments, returns its result and lets its error through, and then checks
the path. A `popstate` handler covers the back and forward buttons. A change
of only the query or the fragment is not a new pageview, since neither
leaves the page, so a page view is sent only when origin plus path differ
from the last one sent. After a route change the referrer sent is the cleaned
page that was left, or none when that page was excluded. A library that wraps the same methods before or after the
script keeps working, since each wrapper calls the one it found. If the
methods cannot be replaced the script still works for the first load and for
`popstate`.

The Navigation API is not used yet. MDN calls it "Baseline 2026" and newly
available "Since January 2026"
(https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API), and
caniuse lists Firefox from 147 and Safari from 26.2
(https://caniuse.com/mdn-api_navigation), both checked 2026-12-06. The
History API works in every current browser.

**Prerendering and the cache.** No pageview is sent while `document.prerendering`
is true. The script sends it on `prerenderingchange`, when somebody sees the
page. MDN marks the property experimental and "not Baseline"
(https://developer.mozilla.org/en-US/docs/Web/API/Document/prerendering,
checked 2026-12-06), so where it is missing the script behaves as if the
page were not prerendering. A page restored from the back-forward cache runs
no script again, so a `pageshow` event with `persisted` set sends a pageview.
The script has no `unload` or `beforeunload` handler, which would keep the
page out of that cache, and needs none, because each event is sent when it is
fired. MDN calls the `visibilitychange` event the most reliable signal that a
page is going away and `unload` and `pagehide` unreliable, "especially on
mobile" (https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event,
checked 2026-12-06). A page that wants to report something as it is hidden
calls `track` in its own `visibilitychange` handler.

**The queue.** A page can call the API before the script has loaded, with
this snippet in the head.

```html
<script>window.folkstats=window.folkstats||function(){(folkstats.q=folkstats.q||[]).push(arguments)}</script>
```

Calls are written `folkstats("track", "signup", { plan: "pro" })`. When
the script loads, it replays them in order after its own first pageview and
replaces the global with its API. The API is a function that takes the same
arguments, and it also has the methods `folkstats.track(...)`,
`page`, `reset`, `identify`, `ids` and `consent`. The global is an own
property of `window`. A page that has an element with the id `folkstats`
makes `window.folkstats` that element, and the script installs itself
over it and still sends its pageview. `reset()` forgets what the script
carries between pages of one visit, which is the referrer, and puts
`reset: true` on the next event that leaves the page (`#79`). The server ends
the visitor's session there, and the events after it are in a new session
with no link to a user. A site calls it when a person signs out. An event
that is not sent (an excluded path, or a body over the cap) does not use up
the mark. An event the server refuses after it was sent (over a limit of the
site) does use it up, and then the session is not ended. A `reset` queued
before the script loaded is applied before the first pageview, so that
pageview carries the mark.

`identify(userId, proof)` sends the type `identify` with the user id and the
proof the site's backend put in the page, and nothing of the page (`#83`). It
goes out only after the page has sent a page view, so the session it links
exists. A call made before that, queued before the script loaded, while the
page is prerendering or in manual mode before `page()`, waits, and the last
one goes out once after the page view. See "`identify` has to be proven".

**Consent in the script** (`#93`, built 2026-12-10). With
`data-require-consent` on its tag, the script sends no analytics events until the page
calls `consent(true)`, and that holds for page views, events and identifies
alike. An event
tracked before that is dropped and not kept. The page view of the page the
visitor is on, and the last identify, wait in the page's memory and go out
when `consent(true)` comes on that page. `consent(false)`, or `consent` with
anything but `true`, stops it again. Once consent is given, everything the
script sends carries `consent: true`, also on a tag without the attribute.
`reset()` forgets a held identify, so the user of a page who signed out is
never linked after consent comes.

Calls the page queued before the script loaded are handled in two steps. The
last queued `consent` is applied before the first page view, as a queued
`reset` is, so it decides whether that page view goes out at once or waits.
Then the queue replays in its own order under the consent each entry would
have seen, which is none before its first `consent`. A `track` queued before
a queued `consent(true)` is dropped, as it is on a live page, and one queued
between a queued `consent(true)` and a queued `consent(false)` is sent. A
queued `identify` waits until a queued `consent(true)` lets it out. A first
page view that the last queued consent held waits for the next `consent(true)`
after the replay. So the same page code gives the same result whether the
script loads before or after the page's calls (review of `#93`).

**The script does not remember consent.** A persistent tracker can send
a deletion request even on a refusal before the first page. With the
waiting option, a new page holds events until the page calls
`consent` again. The site's own consent tool must call `consent(true)` on
every page load where the visitor has consented, and on `pageshow` when the
page comes back from the back-forward cache (`event.persisted` true). A
restored page forgets the decision on a tag with `data-require-consent`, and
its page view waits for that call, so without it a restored page is not
counted. The project brings no banner.

**Global Privacy Control.** When `navigator.globalPrivacyControl` is true the
script sends nothing at all, with or without `data-require-consent`, and
`consent(true)` does not change that. Only `data-respect-gpc="false"` on the
tag turns that off. A browser without the property sends as before. As
read on 2026-12-10, the specification is an Editor's Draft
(https://w3c.github.io/gpc/, `specStatus: 'ED'`). It defines
`navigator.globalPrivacyControl` as a read-only boolean on `Navigator` and
`WorkerNavigator`, false when no `Sec-GPC` header would be sent and true
otherwise, and a browser with the preference on sends the request header
`Sec-GPC: 1`. MDN
(https://developer.mozilla.org/en-US/docs/Web/API/Navigator/globalPrivacyControl,
page modified 2026-11-13) marks the property experimental and of limited
availability, not Baseline, which is why a missing property is read as no
signal. The browser compatibility table was not read. The browser tests
define the property in Chromium, which does not send it on its own.

**The tag and the setting.** The script reads its own tag and never the
site's `respect_gpc` setting. A site that turns `respect_gpc` off must also
put `data-respect-gpc="false"` on its tag. When the two disagree in that
direction the browser sends nothing, so no drop is counted and nothing shows
the mismatch.

**A change for existing installs.** `respect_gpc` is true on every site that
never set it, which is every site made before `#93`. After `#93`, a browser that
sends Global Privacy Control is not counted on any site, `require_consent`
false included, in the script and at the server, until the owner turns
`respect_gpc` off on the site and puts `data-respect-gpc="false"` on the tag.

**What the server checks.** The snippet decides what the script does, and
the site's settings decide what the server accepts. See "Consent at ingest"
under "Ingest path".

The mark lives in the page's memory only. On a site where signing out loads
a new page, a `reset()` called before the page unloads is lost with it.
Such a site does one of two things. It queues the reset on the page it loads
after the sign-out, before the script tag
(`folkstats("reset")` in the snippet's queue), so the first pageview of
that page carries the mark. Or it sends an event from the sign-out page
after `reset()` and before it leaves, so that event carries the mark.

**Tested.** The browser tests that need no stack are `e2e/delivery.spec.mjs`
and `e2e/tracker.spec.mjs`. They run in Chromium only. Firefox and WebKit are
not run. The delivery tests fire an event in a link click, a form submit and
a hidden page that is then closed, against a collector that works on each
request for two seconds and counts it only if the client is still connected
at the end. Hiding a page, prerendering and the back-forward restore are
simulated in them by setting the state and dispatching the event, because an
automated Chromium cannot be made to do them on request.

**Page properties (`#389`).** In the browser module `page(properties?)`
accepts one flat map. In manual mode a persistent React `PageView`
takes the committed pathname and its properties. It ignores superseded
renders, Strict Mode effect replay and query or fragment changes. This
keeps the ID and the path together without a second automatic view.
Pre-init calls snapshot the values and discard views from earlier
paths. Only the current manual view waits for consent or prerender
activation. The script tag and the automatic mode need no new settings.
The Next example's `/profiles` routes opt out of server page reports.
See the [SDK examples](../packages/web/README.md#stable-page-ids-389).

**The npm module and the component** (`#86`, built 2026-12-10).
`packages/web` ships the same core as an ES module,
`@folkstats/web/browser` (`init`, `track`, `page`, `identify` with the
traits of `#178`, `reset`, `consent` and `ids`), and a React component, `@folkstats/web/react`, for
the Next.js App Router. `init` takes the tag's settings as options, plus
`beforeSend`. The module installs no global, keeps the calls made before
`init` (at most 100 `track` and `page` calls, and every `consent`, `reset`
and `identify`) and replays them by the queue's rules, and on a server
does nothing and keeps nothing. The component starts the tracker once and
relies on the core's History API handling for route changes, so it needs
nothing from Next.js. `react` is an optional peer dependency that only the
component imports. A test runs one set of page flows through the script and
the module and compares every request (`packages/web/src/module.test.ts`),
and `e2e/next-app.spec.mjs` drives an example Next.js app in
`packages/web/example` with no Docker. Nothing is published (`#109`). The
package README is the reference, and it holds the first-party proxy recipe,
Next.js rewrites for the script and the endpoint (see "The client address"
for what such a proxy forwards).

The [three development recipes](../examples/recipes/README.md) (`#103`)
use one tracker per page, the site's consent tool and browser and server
exclusions. The App Router recipe uses a fixed same-origin POST handler
that drops unrelated headers and a fresh CSP nonce on each document.
Its optional page request report uses a separate public path, only
after permission from a trusted front. The CLI's existing `hostnames`
check verifies recent browser traffic. No installer edits the host app.

### Server side

Built by `#73`, 2026-12-09. `POST /v1/events` is how a site's own backend
reports what happens with no browser behind it, such as a sign-up through an
API, a job finishing or an AI agent acting for a customer. The Node SDK in
`packages/node` wraps it (see its `README.md`), and `folkstats events
send` sends one event from a shell.

**Who may send.** An API key with the `ingest` scope, in
`Authorization: Bearer`, or the owner's session with its CSRF token, as on
every `/v1` route. It is the first route that uses the `ingest` scope. A key
restricted to a site is refused with 403 when any event of the request names
another site key, whether that key names a site or not, so the answer tells
the key nothing about other sites. Nothing of such a request is written.

**The body** is `{ "events": [...] }`, 1 to 100 events, read up to 1 MiB.
One zod schema in `packages/core` (`serverEventsBodySchema`) defines it. Each
event is the custom event of `#15` (`site`, `name`, `url`, `properties`, with
the same caps), with `type` `event` only, and three more fields. One event is
also capped as a whole at 8192 bytes, the payload cap of `/api/event`
(`MAX_SERVER_EVENT_BYTES`, changed in review of `#73`), counted as the UTF-8
bytes of `JSON.stringify` of the event as the server read it, unknown keys
gone, so a character JSON writes as an escape counts as the escape. Without
it, an event with every field at its cap was about 90 kB, and 100 of them did
not fit in the body. 100 events at the cap are 819,200 bytes and the brackets
and commas, under the body cap.

| Field | Meaning |
|---|---|
| `user_id` | Required. The site's own id for the account the event is about, 1 to 256 characters, with no NUL and no lone surrogate. Untrusted text, stored as it came |
| `idempotency_key` | Required. 1 to 128 characters of letters, digits and `-`, `_`, `.` and `:` |
| `time` | Optional. An ISO time with a zone. See the window below |

`referrer`, `click_id` and `test` are not taken, and unknown keys are dropped
like at `/api/event`. One event that does not match the schema refuses the
whole request with the usual 400, which names schema fields only and never a
property key or a value, and nothing is written. Page requests from a server
are `#89`. The ids a page gets from `ids()` (`#54`) go with money to
`POST /v1/revenue`, and whether a server event may name them is `#253`. Nothing
here accepts an id the server did not make.

**The answer** is 202 with counts and nothing taken from the request.
`accepted` is the events written. `duplicates` is the events whose key the site
already held, and the repeats of a key within the request, which is written
once. `dropped` is the events on a site key that names no site, on an archived
site, or on a path the site excludes (`#32`). The page address is cleaned for
the site as at `/api/event`. Since `#196` two more fields count what the site's
tracking plan and its caps on names and keys did (see "Strict mode and the
caps for server events" below). `refused` counts the events that were not
written, by reason (`undeclared_event`, `event_name_cap`), and those are not
in `dropped`. `properties_removed` counts the stored events that lost a
property, once for each reason (`undeclared_property`, `property_type`,
`property_key_cap`, and since `#176` `property_key_reserved`, see "The event").
Each holds every reason, with 0 for none.

**Strict mode and the caps for server events (`#196`).** Built 2026-12-10. The
owner decided on 2026-12-10 that a server event is refused one at a time, in
the answer, and the rest of the request is stored. Each event whose
idempotency key the site does not hold is judged as a browser event is, in
the same order. On a site in strict mode (`#192`), an event whose name the plan
does not declare is not written, and a property the plan does not declare, or
whose value has another type, is removed and the event is stored without it.
Then the caps of `#180` look at the event as the plan left it. An event with a
name the site has not seen, at a site whose register holds `max_event_names`
names, is not written, and a key the site has not seen, at `max_property_keys`
keys, is removed. A name or key the plan declares is never refused by the
caps, in strict mode or not.

- The judging runs inside the transaction that writes the events, after the
  keys are claimed, so the store knows which keys are new. A duplicate is not
  judged and counts as a duplicate only, whatever it carries now.
- A refused event keeps no key. The store deletes the keys of the refused
  events in the same transaction, so a retry of the same key is judged again,
  and is stored once the plan declares it.
- The plans and the register are read from memory, as at ingest, so the route
  makes no query for each event. The register of a site is read once in each
  process, before its first server event is judged. A read that fails
  answers 500 and writes nothing, so the sender tries again.
- Each refusal and each event that lost a property is counted in the site's
  drop counters (`GET /v1/sites/{id}/drops`) by its reason, once the events
  are stored. A write that fails counts nothing. An event on an unknown site,
  an archived site or an excluded path is counted in `dropped` only, and not
  in the drop counters.
- The Node SDK reports the new counts through `onError` as `refused` and
  `properties_removed`, with the server's reason as `cause`, and `events
  send` prints them.

**A 202 means stored.** Server events are not given to the write buffer of
`#21`. They are written before the answer, in one transaction with their keys,
so a key is never stored without its event and an event the server answered
for is in the table. A failed write answers 500 and writes nothing, and the
sender may send the same keys again.

**Idempotency.** The keys live in their own table, `server_event_keys`, one
row for each site and key, because the events table is partitioned by month
and a unique index on it cannot hold a key across partitions. The insert of
the keys takes only the keys the site does not hold, under the table's
primary key, so two requests at once with one key write one event. The keys
are inserted sorted by site and then key, so two requests that hold the same
keys in another order lock them in the same order and one waits for the
other. In any order they deadlocked (changed in review of `#73`). A key is
kept 48 hours. After that a retry with the same key writes the event again.
Keys older than 48 hours are deleted every hour by the
`old_server_event_keys` job (`#63`, "Background jobs"). Before `#63` the route
deleted them lazily. With no server running jobs they are never deleted and
the table grows, and `GET /v1/jobs` shows the runner as `not_seen` or
`never_seen`. A key older than 48 hours that is still in the table counts as
free.

**The time.** The server sets the time of an event. A client `time` is kept
when it is no later than the server's clock and at most 24 hours before it,
both edges included. An older time, or one ahead of the clock, is replaced
by the time the server received the event, and the event is still written. A
`time` that is not an ISO time with a zone is refused by the schema. An event kept with a time from a month whose partition was
never made (the default partition of an older install) is written at the time
it was received instead, because Postgres cannot add the partition while the
default one holds rows of its month.

**What a server event is in the reports.** It has no visitor id and no
session id, and the visitor hash is never worked out for it, so the address
and user agent of the request are not read. Visitors, sessions, page views,
bounce rate, duration and every session dimension leave it out. It counts in
the `events` metric and in the breakdown by event name. A breakdown by a
visitor dimension may show it as a row with zero visitors, which the
dashboard hides as it hides any row with no visitors. It has `origin`
`server` and its `user_id`, which the actors API (`#68`) reads.

### Script-free collection

A site's own server can report the page requests it receives. The request
helper in the Node SDK passes the client's address and user agent along
under the secret key, the app computes the same visitor hash it would have
computed for a browser event, and drops the address.

This matters for two reasons. An AI agent that reads a site's pages and then
signs up through its API never runs a script, so this is the only way to see
its path. And a site that does not want a tracking script at all can still
count visits. Each actor carries a kind, described under "Bots and
scrapers" below.

**Built by `#89`, first part (2026-12-10).** The route, the SDK helper and the
CLI command, the rule against counting a page twice, a freshness kind, and
a stored latest time of each kind that the freshness of every query answer
reads. The report counts stayed the same. The change to the freshness
statement that every query route runs calls for another timing run (`#52`).
Since `#249` a reported page request takes its session's kind like any
other event. The site's backend can mark that session as an agent (`#250`).

**Next.js proxy (`#251`, 2026-12-12).** The recipe in
`packages/node/README.md` is run in `packages/web/example/proxy.ts`.
It reports GET page requests after the proxy returns, with `after` and
`event.waitUntil`, excluding assets, API calls and prefetches. It
also skips requests with `Sec-GPC: 1`, private pages and the section
whose consent choice is known only in the browser. The proxy and browser
both omit referrers from those sections. It uses the
configured public origin and the client address from `X-Real-IP`, which
the site's own reverse proxy must overwrite. The script's path must see
that same address and both must keep the original user agent. The recipe
lists the files checked in Next.js 16.5.0. The loopback test uses a
collector that never answers a report and feeds both arrivals through the
visitor resolver with an in-memory store.

- **The route.** `POST /v1/page-requests`, one page request a call, with an
  `ingest` key or the owner's session (`apps/server/src/page-requests.ts`).
  The body is `site`, `url` (the full address the request asked for),
  `referrer` (optional), `address` and `user_agent` (the browser's, as the
  backend received them, with the rules of `POST /v1/identify`), and
  optional `consent` and `gpc`. It is read up to 16 KiB and has no time, so
  the server sets it, as for a browser event. A key restricted to a site is
  refused with 403 for another site key, and an unknown or archived site is
  404. The answer is 202 with `outcome` (`stored`, `duplicate`, `bot`,
  `internal` for one a traffic rule of `#114` matched, or `dropped`) and
  `reason`, a drop reason or null. Nothing from the request
  is in it. A stored page request is in the write buffer, as a browser event
  is, so `stored` means the buffer took it and not that its row is written.
  The database can still refuse it alone a second later, and that is counted
  as `unstorable` and never answered. One the full buffer did not take is
  answered `dropped` with `buffer_full`, the reason it is counted under
  (`#320`). Before `#320` it was answered `stored`. The answer stays 202 with
  the reason, as for the limits on rate, so the Node SDK and the CLI pass the
  reason on. Its session does not count it and no mark is kept for it
  (`#343`), so a backend that sends it again counts the page once.
- **One pipeline.** After its site is found, a reported page request runs
  `acceptEvent` in `apps/server/src/ingest.ts`, the same code as a page view
  of `POST /api/event`. That is the cleaning of the address and the
  referrer, the host name, the excluded path, the declared bot check of `#57`
  on the user agent in the body (`count` or `drop`), the consent choices,
  the strict-mode plan, the site's token, the visitor and the session, and
  the buffer. A page request has no name and no properties, so the caps on
  names and keys have nothing to judge.
- **The visitor id.** The resolver hashes the address and the user agent of
  the body with the day's salt as it hashes a browser's, so the same
  browser on the same site and day is the same visitor and its page requests
  and script events share a session. It holds only when the site's backend
  sees the address the metrics server sees for the browser, so both need
  their proxies right (see "The client address"). The address goes to the
  one-address watch, and is then dropped. Neither it nor the user agent is
  stored or logged. The backend's own socket, `User-Agent`, `X-Forwarded-For`
  and `Sec-GPC` are never read.
- **Never twice, and the script's row is kept.** A page view from the
  script and a page request from the site's server are one page view when
  they are in the same session, on the same address with no query, and
  arrive within 60 seconds of each other. One row is stored for the page,
  and it is the script's, so the freshness of the script, the host names
  the script was seen on and the answer to "did the script run in this
  session" stay true.
  - The server first, which is the usual order, because the report goes
    out when the page is served and the script's beacon after the page has
    loaded. The script's page view takes the place of the request's row. It
    is handed to the buffer with the request's time and a mark, and the
    store turns the request row into a browser event in the same
    transaction (`origin` becomes `browser`, nothing else changes). The
    buffer writes in the order events were accepted and one batch at a
    time, so the request row is in the same batch or in one written before.
    When it is not there, because the database refused the request alone,
    the script's page view is written as a row of its own. Nothing is
    counted as a drop. A request the full buffer refused leaves no mark
    (`#343`), so the script's page view of it is not matched and is stored
    and counted as any page view.
  - Two writers at once (`#282`). One server process writes one batch at a
    time and uses a mark up once, so it never turns a row at the same time
    as another writer, and none of this happens today. For a second writer,
    the statement repeats `origin = 'request'` in its outer condition, so a
    writer that waited on another's lock never turns a row the other turned.
    A page view that turned nothing is tried once more in a new statement,
    which sees what the other writer committed and takes a request row that
    is left. So two or three writers that each reported their own request
    of one page, at the same time in one session, turn every row and write
    no extra one. The second statement runs in one process only for a page
    view whose request row was never stored, and it plans only its own
    partitions. Known limit. There is one more try and no loop. A third
    writer that starts after the first committed, and turns the next row
    before the second writer's retry reaches it, leaves the second writer's
    page view as a row of its own, so that page counts twice
    (`page-request-flip-race.itest.ts` shows that order). A deadlock between
    two writers, were one to happen, fails the flush, and the buffer tries
    the batch again and writes nothing twice.
  - The script first. The server's report is not stored, and is counted as
    `duplicate_page_view`. It passed every check and was matched, so it is
    handed to the buffer as an entry that writes no row and only raises the
    stored latest time of `request` (see "Where the time is kept"), in order
    with the buffer's writes. So the freshness of the server's reports is
    not blind when its reports land after the script's beacon. A report a
    check refused raises nothing. The entry is never counted again as
    `buffer_full` or `unstorable`. A full buffer refuses it, and the stored
    time is then not raised for it. The report is still answered
    `duplicate`, the one reason it was counted under (`#320`). A refusal by the database is still
    logged as `unstorable` with its code, and counted for no site (`#282`).
  - A row's origin changes only this once, from `request` to `browser`,
    within the 60 seconds, and only to the stronger evidence. A row from a
    browser is never changed, and a page request whose page the script
    never sent stays a `request` row.
  - The resolver keeps, for each open session in memory, up to 8 page views
    of the last 60 seconds that nothing matched yet, as a 32-bit hash of the
    address, the time and the origin, and an arriving page view matches the
    oldest one from the other origin. It keeps them only for the sites that
    have reported a page request since the process started, so a site that
    runs only the script hashes nothing and keeps nothing. A session's marks
    go when the session leaves memory or another session of the visitor
    takes its place.
  - Known limits. After a restart, a full session cache, or on the first
    page of a site's first report in a process, a page can count twice. So
    can a page whose two halves reach two server processes, because each
    keeps its own marks (see "The cache and one process"). A
    wrong proxy setting on either side gives two visitor ids for one
    browser, so nothing is matched and the page counts twice.
- **What it sees.** Every client that asks the site's server for a page,
  not only browsers that run a script. Declared crawlers are counted apart
  by `#57`. Automation that does not say what it is (HTTP libraries,
  scanners, headless browsers) is a visitor here until session scoring
  (`#113`), by the rule that unknown stays a person.
- **The limits, and what a page costs** (`#66`). The address's bucket is the
  address in the body, so each visitor behind one backend has its own, and
  the site's bucket is the site's, as for a browser event. The second of a
  matched pair gives back the token of its site's bucket and of its
  address's bucket that it took, so a page that the script sends and the
  server reports spends one token of each, as a page from only one of them
  does. Nothing else is ever given back. At the limit the second of a pair
  can be refused before it is matched. The page still counts once, and its
  row stays the one that arrived first.
- **The journey.** An agent's page requests make a session from its address
  and user agent. When the site's API handles its sign-up, the backend's
  identify (`#83`) with the same address and user agent links that session to
  the new account, so the page reads and the sign-up are one journey (`#74`).
  `page-requests.itest.ts` runs that path.

### The client address

The visitor hash is only as good as the address it is computed from. Behind
a reverse proxy, a CDN or a first-party rewrite, the socket address belongs
to the proxy, and then every visitor hashes to a handful of ids. Trusting a
forwarded header blindly lets anyone choose their own address.

Built by `#37`. One function, `clientAddress`, decides, and nothing else reads
an address from a request.

- **The address is the socket's peer.** An IPv4-mapped IPv6 address is
  reduced to its IPv4 form, and an IPv6 address has one spelling.
- **`METRICS_TRUSTED_PROXIES`** is a comma separated list of addresses and
  CIDR ranges. It is empty by default. A malformed entry stops the boot, and
  the message names the variable and never shows its value. A range that
  covers every address (`/0`) is refused, because it would trust every peer.
- **Only when the socket peer is on that list is `X-Forwarded-For` read.** The
  address is then the right-most entry that is not itself on the list. A
  proxy appends the address it saw on the right, so what stands to the left of
  a trusted proxy's entry can be written by the visitor and is never chosen.
  If every entry is a trusted proxy, or the header is missing, empty or has an
  entry that is not an address, the socket's address is used. A header from
  any other peer is ignored completely.
- **No other header is read for the address.** `Forwarded`, `X-Real-IP` and
  the like are ignored. A port or brackets on an entry are dropped.
- **The address and the user agent are local values.** They exist in the
  function that computes the hash and the count below. They are not put on the
  event, not stored, not logged and not part of any error. Since `#114` ingest
  also compares the client address, in memory, with the address rules of the
  site's traffic rules (see "Traffic rules"), and keeps only the name of the
  rule that matched.

**Optional /96 translation (`#329`).** `METRICS_TRANSLATION_PREFIXES`
is an operator setting next to `METRICS_TRUSTED_PROXIES`. The client is
selected before a site or API key may be known, so a site config, API
or CLI cannot change this. The default list is empty. The socket and
forwarded hops are checked for proxy trust in their original normalized
form. Only then is a selected address in a listed network reduced to
the IPv4 address in its last 32 bits. A reported browser address in a
backend page request or identify follows the same mapping. Native IPv4,
IPv4-mapped sockets and unrelated IPv6 clients are unchanged. The result
feeds visitor and session lookup, country, address rules, the address
watch and limits. It grants no authentication and changes no stored rows.

Checked 2026-12-17. [RFC 7915 §4.1](https://www.rfc-editor.org/rfc/rfc7915.html#section-4.1)
describes the source mapping. [RFC 6146 §1](https://www.rfc-editor.org/rfc/rfc6146.html#section-1)
discusses IPv4-initiated connections with static bindings.
[RFC 6052 §§2.2–2.3](https://www.rfc-editor.org/rfc/rfc6052.html#section-2.2)
places IPv4 in the final 32 bits only for /96. The reserved octet at
bits 64–71 must be zero. Do not use the well-known `64:ff9b::/96`
for non-global IPv4 addresses. [RFC 8215 §3](https://www.rfc-editor.org/rfc/rfc8215.html#section-3)
reserves `64:ff9b:1::/48` for local use without prescribing a layout.
Never infer a /96 from that block. Shorter prefixes, non-network addresses,
zones, `::/96` (which includes loopback) and the existing IPv4-mapped range
are refused at startup. See [operator setup](operations.md#ipv4-clients-on-an-ipv6-only-host).

With no mapping, two translated addresses in one public /96 still have
distinct full addresses for visitor hashing. They share the /64 ingest
bucket and /48 sign-in and webhook shares. The address watch can remain
clear while a busy client causes drops for others. A synthetic test with
50 different peers in one /96 confirmed a clear watch. The configured
test charged ten page requests against a burst of ten, refused the next
request from the equivalent IPv4 address and admitted a different client
in the same /96. These tests simulate the received addresses in process.
They cannot verify a provider's mapping, a proxy chain or a real network.

**What the socket address is behind the compose port.** Measured on
2026-12-06 with a container on a compose-style network and a port published
on `127.0.0.1`. A request from the host arrived with the socket address
`172.18.0.1`, which is the Docker network's gateway, and a forged
`X-Forwarded-For` header arrived untouched beside it. A request from another
container arrived with that container's own address. So on a local install
every visitor comes from one address, and with a reverse proxy on the host
(`#85`) the server still sees the gateway. The setting has to be able to name
that gateway. The stack test (`pnpm test:stack`) reads the gateway of its own
compose network and checks that it is stored nowhere. A private address such
as the gateway has no bucket of the ingest limits, so until the proxy is named
only each site's limit applies (`#66`, see "Ingest limits").

**The one-address warning.** The server keeps, in memory only, a keyed hash of
the address of each of the last 200 events, none older than 10 minutes. The
key is random, made when the process starts, and never stored or logged. One
function, `state` on the address watch, returns whether the warning is raised
and how many events it looked at. It is raised when at least 50 events are in
the window and at least 95 percent share one address. A change of state logs
one line, `one_address_raised` or `one_address_cleared`, with the number of
events looked at and nothing else. The warning does not block or relabel
anything. Since `#85`, `GET /v1/doctor/one-address` reads the watch of the
answering process, expiring old observations even when no new traffic
arrives. The owner or an install-wide `read` key gets just `status` with
`raised`, `clear`, `insufficient` or `unavailable`. The response disallows
caching. No count, address, hash or site identifier leaves the watch through
this API. The last two states make [doctor](doctor.md) blind. The sample
covers browser traffic and backend page requests at visitor resolution,
before duplicate and buffer checks. Test events bypass this step.

On a default local install every request comes from the bridge address, so the
warning is raised after 50 events. That is correct. It is the sign that the
visitor id on that install counts one visitor. It clears once the events are
spread over addresses again, for example after the proxy is named in
`METRICS_TRUSTED_PROXIES`. Its limits are in the pull request for `#37`. A proxy
that rotates its addresses is not seen, a real office where most visitors
share one address can raise it falsely, and a proxy change after the last
event leaves the state as it was until a newer event or ten minutes pass.

**A first-party proxy in Next.js** (`#86`). Checked 2026-12-10 in the source of
Next.js 16.5.0 (`next/dist/server/lib/router-utils/proxy-request.js`) and by
`e2e/next-app.spec.mjs` against `next start` on loopback, an external rewrite
passes the request's headers on as they came and adds `x-forwarded-host`. It
adds no `X-Forwarded-For`. Not listing the Next.js server collapses every
visitor into its address. From a globally routable address that puts the
whole site into one address bucket of the ingest limits, for events and for
identifies, so a busy site loses events (`address_rate`) and proven
identifies (`identify_address_rate`). From a private address there is no
address bucket and only the site's limits apply (see "Ingest limits"). The
one-address warning looks at the last 200 events of the whole install, so
one proxied site beside busier ones may never raise it in `doctor`. Listing it while the internet reaches it directly
lets a visitor write their own address. It is safe to list only behind a
reverse proxy that appends the address it saw, with Next.js reachable only
through it. What a hosting platform's rewrite forwards is unchecked and an
assumption (`#215`). The recipe is in `packages/web/README.md`.

**A proxy must forward `User-Agent` unchanged.** Anything between the browser
and `/api/event` (a first-party proxy, a rewrite of the tracker's endpoint, a
CDN) must pass the browser's `User-Agent` as it came. A request with none is
the declared bot `(empty user agent)` (`#57`, see "Declared bots"), so a proxy
that drops the header makes every person on the site a bot. They land in one
row of the bot counts, or in the drop count `declared_bot`, and the reports
show no one. In count and keep modes the [doctor check](doctor.md#declared-bots-219)
warns when five or more requests with no User-Agent make up at least half
of observed events over two UTC dates.

### The event

Built by `#15`, 2026-12-06. One zod schema in `packages/core`
(`eventSchema`) defines it. The script, the server and the OpenAPI document
read that one definition.

| Field | Meaning |
|---|---|
| `site` | The site's public key. Required. Not a secret and not authentication |
| `type` | `pageview`, `event` or `identify` (`#83`). Required |
| `name` | What happened, such as `signup`. Required for `event`. A `name` on a `pageview` is ignored |
| `url` | The page address. Required for `pageview`, optional for `event`. An absolute `http` or `https` address |
| `referrer` | Optional. An absolute `http` or `https` address, or an empty string |
| `properties` | Optional. A flat map of string, number or boolean values. A value that is an object, an array or null is refused, and a number must be finite |
| `click_id` | Optional. A boolean. The tracker script sets it to true when the page address held an ad click id, and removes the id from the address. A caller that sends a full address needs no `click_id`, because the server finds the click id itself. The two are joined with "or" |
| `user_id` | Required for `identify`, and only there (`#83`). The site's own id for the signed-in account, 1 to 256 characters with no control character |
| `proof` | Optional, for `identify` only (`#83`). At most 128 characters. Made by the site's backend, see "`identify` has to be proven". Without one that checks, the identify links nothing and is counted. Never stored |
| `traits` | Optional, for `identify` only (`#178`). A flat map of string, number or boolean values, at most 20, keys up to 64 characters and strings up to 200. The visitor can write them. Kept only for the keys the site names and only when the identify links its session, see "Traits" |
| `reset` | Optional. A boolean (`#79`). The tracker script sets it to true on the first event it sends after `reset()`. The server ends the visitor's open session, and the event starts a new one with no link to a user (see "The account is the root"). It is read at ingest and never stored. Anyone can send it, and it ends only the session of the sender's own visitor id, so it can split sessions and never joins any |
| `consent` | Optional, on every type (`#93`). A boolean. The tracker script sets it to true on everything it sends after the page called `consent(true)`. A site whose `require_consent` is true drops a browser event or identify without it (see "Consent at ingest"). It is read at ingest and never stored. It is a claim from the browser, not a proof |

An `identify` holds only `site`, `type`, `user_id`, `proof`, `traits` and
`consent`. It is not stored as an event. The server links the sender's open session with it or
drops it, and answers 202 either way.

The server sets the time. A time in a body is not a field, so it is dropped
like any other unknown key. Unknown keys are dropped and never stored.

A server event (`#73`) is this event restricted to `type` `event`, without
`referrer`, `click_id`, `test`, `reset` and `consent`, and with `user_id`, `idempotency_key` and a
`time` the server may keep. Its schema is `serverEventSchema`, built from this
one, so the caps are the same, and one server event is also capped at 8192
bytes of JSON as a whole. See "Server side" above.

**The caps** are constants beside the schema, and an event over one is
refused by the schema itself. Lengths count UTF-16 code units, which is what
`String.length` counts.

| Cap | Value | Reason |
|---|---|---|
| Payload | 8192 bytes | As proposed in the issue. Thirty properties at their caps could be larger, so this is the tighter limit. The server stops reading at the cap |
| Properties | 30 | As proposed in the issue |
| Property key | 64 characters | As proposed in the issue |
| Property value | 500 characters, for a string | As proposed in the issue. A number or a boolean has no length |
| Event name | 120 characters | A name is a short label such as `checkout_started`. A choice of this issue, not copied from another tool |
| URL | 2000 characters | The length browsers, proxies and most servers still handle |
| Referrer | 2000 characters | The same |
| Site key | 64 characters | Keys are 35 characters. The cap leaves room and keeps a lookup key short |

A name cannot hold a control character, because it reaches pages, emails and
logs.

**Text the database cannot store (`#142`).** Postgres refuses a NUL in a `text`
column and in `jsonb`, and refuses a lone surrogate in `jsonb` (error `22P05`),
and JSON can carry both (`"\u0000"`, `"\ud800"`). One function in
`packages/core`, `isStorableText`, is false for a string that holds either.
The schema applies it to the site key, the name, every property key and every
property string value, and an event that fails it is refused like any other
invalid one. The `EVENT_FIELD_STORAGE` list beside the schema names every field
of an event and says whether it is checked or exempt, with the reason. The
address and the referrer are exempt because only cleaned parts of them are
stored. A test holds the list against the schema's fields, so a field added
without an entry fails it. Nothing else about what a valid event may hold
changed. The schema will not foresee every value a database refuses, so the
write buffer does not rely on it (see "Storage").

An event the schema refuses is dropped and counted with a reason named by
the field that failed (`#66`): `too_many_properties`, `property_key_too_long`,
`property_value_too_long`, `name_too_long`, `name_invalid`, and
`invalid_event` for any other shape. The reason is chosen from the schema's
own field names and the kind of failure, never from a value or a property key
the sender wrote. The limits that need memory (rates), the host name check
and the counters are under "Ingest limits". The caps on how many distinct
names and keys a site may create are under "The register of names and keys"
there (`#180`).

**A property named `__proto__` (`#176`).** Decided 2026-12-10. It is removed
from every event, a page view, a custom event and a server event, on every
site, whatever its value. The event is kept with its other properties, and
the removal is counted once for the event as `property_key_reserved`, in the
site's drop counters and, for a server event, in the answer's
`properties_removed`. It is refused on purpose rather than kept, as the trait
key of `#178` is, because the name is a hazard for every JavaScript reader of
the data. A reader that builds an object from the stored properties by
assignment would change its prototype instead of adding a property. Before
`#176` the key was lost without a count. `JSON.parse` makes it an own key of
the body, but the schema's record leaves it out of what it gives back without
a refusal, and does not check its value. So the server looks for it in the
body as parsed, with `holdsReservedPropertyKey` and the list
`RESERVED_PROPERTY_KEYS` in `packages/core`, reading own keys only. For a
server event the body is parsed a second time for this. The key never reaches
the tracking plan or the register of keys, so it is never counted as
`undeclared_property`, never takes a place under `max_property_keys` and does
not count towards the 30 properties of an event. A test event is never
stored, so it loses nothing and is not counted. The Node SDK and
`folkstats events send` still send the key, and report the removal from
the answer as `properties_removed` with the cause `property_key_reserved`.

**The endpoint** is `POST /api/event`. It reads at most the payload cap, as
`text/plain` or `application/json`, for at most 5 seconds, and answers 202
with an empty body in every case: a good event, a malformed body, a wrong
content type, an event over a cap, a site key that does not exist, an
archived site, a drop for any reason of "Ingest limits" and a failed write. Since `#21` a 202 for a good event means it was accepted into a write
buffer in memory, not that it is stored yet (see "Storage"). Status, headers and body are the same for a known and an unknown key,
and nothing from the request appears in any header or body. A body that
parses always costs one site lookup, so a known and an unknown key do the
same work. A failed lookup drops the event before buffering. Ingest counts
`site_lookup_failed` for the install and logs the same name with the error
class and code only (`#206`). A failed write happens later, in the buffer, and is
logged there (see "Storage").

**What is stored today.** The site, the type, the name of a custom event, its
properties, the time the server received it, a visitor id and a session
(`#37`), and from the page address the host name, the path, the values of the
allowed query parameters and whether a click id was present (`#32`, migration
`0006`). The server uses the address and user agent for the visitor id
(see "Identity"). It keeps only coarse device information from the agent
(see "Sessions and sources"). It stores neither raw input. The referrer is cleaned the same
way, and only its host name is kept, on the session (`#43`, migration `0007`,
see "Sessions and sources"). Not stored, ever: the query except the allowlist, the fragment, a user name,
a password, a port, a path parameter, the value of a click id, and the path
and query of a referrer. The
properties are stored since `#21`, as one JSON object, so a breakdown by one
property can read them. A key or a value is text a visitor wrote and is only
ever a bound parameter, never SQL or a path built by hand. An event for an archived site is dropped, and a restored
site accepts events again.

Since `#73` (migration `0014`) an event also has an `origin`, `browser` for every
event that came through `/api/event` and `server` for one from
`POST /v1/events`, and a `user_id`, which only a server event has.

**CORS.** A browser sends a `text/plain` beacon with no preflight and never
waits for a CORS answer, so CORS is not a filter on what is stored. A good
site key is stored whatever the `Origin` says. Ingest checks the host of the
page address in the body against the site's list (`#66`, see "Ingest limits"),
and never the `Origin`. What CORS decides is only whether a page may read
the answer, and whether a `fetch` with a `content-type` header may pass its
preflight.

- A request with an `Origin` whose host is on the host name list of a site
  that is not archived gets `Access-Control-Allow-Origin` and `Vary: Origin`.
  The host is parsed, lower cased and has one trailing dot dropped. The
  header is built from the parsed scheme, the host name stored on the site
  and the parsed port. It is never the text the client sent.
- Any other origin gets no CORS header at all: a host on no list, the host
  of an archived site, `null`, a malformed value, an address, a path or a
  list. A request with no `Origin` gets none either.
- `OPTIONS /api/event` answers 204 with an empty body to every request.
  For an allowed origin it adds `Access-Control-Allow-Methods: POST`,
  `Access-Control-Allow-Headers: content-type` and
  `Access-Control-Max-Age: 600`. A preflight has no body and so no site key,
  and the site is found by the origin's host name, which belongs to one site
  only.
- Credentials are never allowed.

#### What survives from an address (`#32`)

Built 2026-12-06. One pure function, `cleanUrl` in `packages/core`, decides
it. The server uses it for the page address and the referrer of every event,
for the site the key resolved to, and the npm module (`#86`) will use it too.
The script cannot import it, so the script holds a small copy of the rules
that matter for what leaves the page. The server cleans again, so what is
stored never depends on the script. `apps/server/src/script-parity.test.ts`
runs one table of addresses through the built script and through `cleanUrl`
and checks that what the script sends, cleaned by the server, gives what the
server gives for the original address, that the script sends nothing for an
excluded path and sends nothing but allowed parts otherwise.

Parsing. Both the server and the script use the URL standard's parser
(`new URL`). Checked 2026-12-06, a table of 29 odd addresses gave the same
origin, path, query, fragment, user name and parameter list in Node 26.14.0
and in Chromium 158. Firefox and Safari were not run. Backslashes become
slashes, dot segments resolve (also `%2e%2e`), a path parameter stays in the
path, a host name keeps a trailing dot, a name keeps its case, a name can
repeat and `+` reads as a space. The rules below deal with the parts the
parser leaves alone.

| Rule | Decision |
|---|---|
| Scheme | Only `http` and `https`. Anything else gives no address, and the schema already refuses it |
| Host | Lower case, one or more trailing dots dropped, no port, no user name, no password. An IP address is a host like any other, because a site can be served on one. The stored `hostname` is that host |
| Fragment | Always dropped. The script never reads it |
| Query | Dropped except `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `ref` and `source`, and the extra names in the site's `allowed_params` |
| Parameter names | Matched without regard to case and stored in lower case. A name is never stored from the visitor, only one of the allowed names, so a key can never be one the visitor chose |
| Repeated name | The first occurrence counts, also when its value ends up dropped |
| Value | Decoded by the parser, so `+` and `%20` are spaces. Trimmed. Dropped when empty or when it holds a control character (Unicode category Cc). Capped at 100 characters (`MAX_PARAM_VALUE_LENGTH`), without leaving half of a surrogate pair. A campaign, a medium or a referring site is a short label, and a cap bounds what a page can make the collector store. The value is text, never markup and never a key |
| Marker `googsrc` | Kept only when its value is exactly `ai-uk`, in lower case, with nothing trimmed, and returned as that constant. Any other value, an empty one, a long one, one with a control character and one in a different case is dropped. It holds whether or not a site lists the name in `allowed_params`, so nothing a visitor chose is ever stored under it. The first occurrence counts. It is stored in `params` like any kept parameter, so it needs no column. Google documents it for clicks from its AI features by users in the United Kingdom (read on 2026-12-07) |
| Click id | `gclid`, `fbclid`, `msclkid` and `ttclid`, in any case, set the flag and are never returned, stored or logged. A site cannot list one in `allowed_params` |
| Path parameter | Everything from a `;` up to the next `/`, in every segment, is dropped. The path is parsed again afterwards, so `/a/..;x/b` is `/b`. An encoded `%3B` is not a path parameter |
| Path | Dot segments resolved by the parser. Escapes of letters, digits and `-._~` are decoded, and the rest get upper case hex, so `%61dmin` is stored as `admin`. Capped at 512 characters (`MAX_PATH_LENGTH`), the same cap as a session's entry and exit page, and never ends in half an escape. Case is kept |

**Excluded paths.** A site lists patterns in `excluded_paths`. A pattern is
an exact path or a prefix that ends in `/*`. The path and each pattern are
compared in one form, which is the path after the rules above with every
escape decoded as a byte, each run of slashes made one slash and a trailing
slash dropped. This form is compared only, never stored. Case is kept.

| Pattern | Matches | Does not match |
|---|---|---|
| `/thanks` | `/thanks`, `/thanks/`, `/%74hanks`, `/x/../thanks`, `/thanks;sid=1` | `/thanks/x`, `/thanks-a-lot`, `/Thanks` |
| `/admin/*` | `/admin`, `/admin/`, `/admin/x/y`, `//admin//x`, `/admin%2Fx`, `/admin;x=1/y`, `/a/..;x/admin/y` | `/administrator`, `/x/admin`, `/ADMIN/x` |
| `/*` | every path | none |
| `/` | the root | every other path |

A pattern must start with `/`, may hold only characters that are valid in a
path, may have `*` only as the final `/*`, and may not hold `;`, `?`, `#`, a
space, an empty segment or a dot segment. A pattern that is not valid never
matches. Paths are case sensitive, so a site that serves `/Admin` and `/admin`
lists both. The query is not part of the path, so `/thanks?x=1` is excluded.

An event on an excluded path is dropped by the server before a visitor, a
session or the buffer is touched. Nothing is stored, the answer is still 202
with an empty body, and a counter goes up (`createExcludedCounter` in
`apps/server/src/address.ts`, read with `count()`). The server logs the
number as `event_excluded` with a `count`, at most one line a second and never
a path. Since `#66` each such drop is also counted as `excluded_path` with the
other drop reasons (see "Ingest limits"). A custom event that carries an address on an excluded path is dropped
too. One without an address is never excluded.

**The site's settings** are seven keys of `settings` on the site (API
`POST` and `PATCH` under `/v1/sites`). `stale_after_minutes` is described in
"Freshness", and the four limits on rate in "Ingest limits". `excluded_paths` holds at most 50
patterns of at most 200 characters. `allowed_params` holds at most 20 names of
at most 32 characters, each starting with a lower case letter and holding
lower case letters, digits and underscores, and never a click id. A list
replaces the whole list. A key left out of a `PATCH` keeps its value. Any
other key in `settings` is refused. The config file declares the same
settings (`#82`), and the script's `data-exclude` and `data-params` mirror them.

**What the script does differently.** It does not trim, cap or deduplicate
values, and it does not cap the path. The one exception is `googsrc`, which it
sends only when its value is exactly `ai-uk` and only the first of its name,
as the server keeps it. The server does, on the cleaned
address. When the cleaned address would be over the 2000 characters of the
schema, the script sends the host and the path without the parameters, so the
event is not refused. The script finds an excluded path with the same rule, so
it sends nothing exactly where the server would drop.

#### `beforeSend`

The npm module (`#86`) takes an option named `beforeSend`. It is a function
`(event) => event | null | undefined`. It receives the event about to be sent,
as the object the module would put in the body: `site`, `type`, `name`,
`url`, `referrer`, `properties` and `click_id`, with `url` and `referrer`
already cleaned by `cleanUrl`. It may return the same event, a changed copy,
or nothing (`null` or `undefined`), and returning nothing drops the event.
It runs after cleaning. It may rewrite what the event holds and drop the
event, and it may not add a field the event did not have (review of `#86`).
The module cleans again
after it, so a hook that puts a query string or a fragment back changes
nothing, and the server cleans a third time. It must not throw into the page.
The module catches a throw, drops that one event and carries on. A hook that
returns a promise is not awaited and counts as returning nothing, so a page
is never slowed down by it. `#32` fixes the name and the shape here, and `#86`
implements it. As built (`#86`), it sees page views and custom events and not
an identify. A `referrer`, `properties` or `click_id` is taken from what it
returns only when the event had one. On page views (`#389`) a hook can
rewrite or remove a key only if the caller supplied it and it survived
cleaning. Custom events retain the original property rewrite behavior.
The site and the type stay as the module set them, anything
that is not an object drops the event, and the marks `reset` and `consent`
are added after it, so a dropped event uses up neither. The served script
has no `beforeSend` and its code is not in the file.

### Ingest path

The order is fixed (`apps/server/src/ingest.ts`). Read the body within its
cap and its time limit, parse it, look at the bucket of the client address
for the site key it names, find the site and take a token of that bucket,
count a body the schema refused (see "The event" above), then the checks that
cost nothing: the site's state, the page's host name, the cleaned address and
an excluded event (`#32`), a traffic rule (`#114`, see "Traffic rules" below,
which ends there for a match), a declared bot (`#57`, see "Declared bots" below,
which ends there for one), the consent choices (`#93`), the strict-mode plan, and
the cap on event names (`#180`), on the event as the plan leaves it, after the
one read of the site's register when this process has not read it yet. Then
take a token of the site's bucket, remove the properties the plan does not
declare and then the keys past the cap on keys and count each reason, admit
the event's name and keys to the register in memory, with nothing awaited
since the cap was checked, end here for a test event (`#38`, see "Freshness"),
which the caps do not judge and which adds nothing, resolve the
visitor and the session (built by `#37`, in `apps/server/src/visitors.ts`, where
a reset mark ends the open session, `#79`), classify the source, write. A
browser identify (`#83`) is refused without a proof or with text that is not a
proof by its shape before it takes its site's token, and then goes to the
identifier. The consent choices come before those two checks for an
identify.

**Consent at ingest** (`#93`, built 2026-12-10). The site's settings decide what
the server accepts from a browser, on `POST /api/event`.

- **`require_consent` true.** A page view, an event or an identify without
  `consent: true` is dropped and counted as `consent_missing`.
- **`respect_gpc` true**, the default. A request that carries the header
  `Sec-GPC: 1` is dropped and counted as `gpc`, with or without the mark of
  consent. Only the value `1` is the signal. The header is read and never
  stored or logged.
- **`require_consent` null**, which means nobody decided, takes events as
  false does, by the owner's decision of 2026-12-10. `doctor` fails its
  `consent` check for such a site.
- **The order.** Both run with the checks that cost nothing, after the host
  name, the excluded path, a traffic rule (`#114`) and a declared bot (`#57`), so
  they spend no token of
  the site. Global Privacy Control is looked at first.
- **What this catches.** A snippet without `data-require-consent` on a site
  whose setting requires consent loses its events before `consent(true)`,
  in a count the owner can see. It does not collect them in silence.
- **What this does not do.** `consent: true` is a claim from the browser, not
  a proof. It catches a script that did not wait. It does not stop a request
  someone writes by hand, which can carry the mark, and nothing at the server
  can tell a person's consent from that.
- **Server events** (`POST /v1/events`) come from the site's own backend, not
  from a browser, so neither check applies to them. Consent for a server
  event, and for an identify from the backend (`POST /v1/identify`), is the
  site's own duty.
- **A page request a site's server reports** (`POST /v1/page-requests`,
  `#89`) makes the same visitor id from the same address as a browser event,
  so both checks apply to it, from fields the backend fills. A page request
  without `consent: true` is dropped as `consent_missing` on a site that
  requires consent, and one with `gpc: true` is dropped as `gpc` on a site
  that respects Global Privacy Control. Both are the backend's claims and
  the server cannot check them. The Node SDK sets `gpc` from the request's
  `Sec-GPC` header and `consent` from the caller's own record.
- **A test event** (`#38`) is about no visitor, so neither check applies to it,
  and `doctor`'s round trip works on a site that requires consent.
Writes are batched in memory for at most one second and drained on shutdown.
The tracking plan is real since `#192` (see "Strict mode" below), and an event
that keeps its site's token loses there the properties the plan does not
declare before it is stored. The caps on distinct names and keys are real
since `#180` (see "The register of names and keys" below). Declared bots are
real since `#57` (see "Bots and scrapers"). Every drop is counted by reason, as
below, and `doctor` (`#97`) reads the counts.

### Ingest limits (`#66`)

Built 2026-12-09. `POST /api/event` is public by nature, so a stranger can
flood it, stall it or send junk. Each such request is dropped, and every drop
has a reason, a fixed word from the closed list `DROP_REASONS` in
`packages/core/src/drops.ts`, and a stored counter. The answer is the same 202
with an empty body whatever the reason, and never says why.

| Reason | Counted for | When |
|---|---|---|
| `body_too_large` | the install | Over 8192 bytes, by the declared length or as it is read |
| `body_too_slow` | the install | The body did not arrive within 5 seconds of the request's headers |
| `bad_content_type` | the install | Neither `text/plain` nor `application/json`, or no body |
| `not_json` | the install | Not UTF-8, or not JSON |
| `too_many_properties`, `property_key_too_long`, `property_value_too_long`, `name_too_long`, `name_invalid`, `invalid_event` | the site the body names, else the install | The schema refused it, see "The event" |
| `unknown_site` | the install | No site has the key |
| `site_lookup_failed` | the install | The lookup threw, so ingest could not tell whether the key belonged to a site |
| `archived_site` | the site | The site is archived |
| `site_rate`, `address_rate` | the site | Past the site's limits on rate, below |
| `identify_site_rate`, `identify_address_rate` | the site | A browser identify past its limits, below |
| `ids_site_rate`, `ids_address_rate` | the site | A request for the ids of a page, `GET /api/event`, past its limits (`#54`, see "The ids of a page") |
| `ids_origin_refused` | the site | A request for the ids of a page refused because it did not come from the site's own pages (review of `#54`): an `Origin` off the site's list or one that cannot be read, or no `Origin` with fetch metadata that is not `same-origin`. A stranger's page, a translation proxy, an archive or a typed address makes it, and so does a page whose host name is missing from the site's list, which the server cannot tell apart. Until `#268` it also held the refusals now counted as `ids_setup_refused`, so a day before that change can hold both. The `ids` check of `doctor` shows it and never judges it |
| `ids_setup_refused` | the site, else the install | A request for the ids of a page refused by the server's own setup (`#268`): a `Host` that is not a name the server takes (the 403), a trusted proxy that sends no forwarded host or one off the site's list, or a page's same-origin fetch with no `Origin` that did not come through a trusted proxy, which is a first-party proxy that `METRICS_TRUSTED_PROXIES` does not name. For a key that names no site only a refused `Host` is counted, for the install. A stranger's page in a browser cannot make it, unless the server answers plain HTTP for any host name, or a proxy it trusts serves another site. A request written by hand can. The `ids` check of `doctor` warns on it |
| `hostname_not_allowed` | the site | The page is on a host name that is not on the site's list |
| `excluded_path` | the site | The page is on a path the site excludes (`#32`) |
| `consent_missing` | the site | The site requires consent and a browser event or identify, or a reported page request (`#89`), did not carry `consent: true` (`#93`) |
| `gpc` | the site | The request carried `Sec-GPC: 1`, or a reported page request said so with `gpc: true` (`#89`), and the site respects Global Privacy Control (`#93`) |
| `undeclared_event` | the site | Strict mode (`#192`). A custom event whose name the site's tracking plan does not declare. Dropped whole. A server event refused this way is counted too (`#196`) |
| `undeclared_property`, `property_type` | the site | Strict mode (`#192`). An event that lost a property the plan does not declare, or a declared one whose value had another type. The event is stored without it and counted once for each reason. Server events too (`#196`) |
| `event_name_cap` | the site | A custom event with a name the site has not seen, at the site's `max_event_names` (`#180`). Dropped whole. Server events too (`#196`) |
| `property_key_cap` | the site | An event that lost a key the site has not seen, at the site's `max_property_keys` (`#180`). The event is stored without it and counted once. Server events too (`#196`) |
| `register_unavailable` | the site | A browser event the caps had to judge while the site's register of names and keys could not be read (`#180`). Dropped whole. A page view with no properties never needs the register |
| `property_key_reserved` | the site | An event that lost a property named `__proto__` (`#176`), whatever its value, on any site. The event is stored without it and counted once. Server events too, in `properties_removed`. See "The event" |
| `identify_unsigned`, `identify_bad_proof`, `identify_expired`, `identify_ahead`, `identify_no_secret` | the site | A browser identify whose proof was refused (`#83`) |
| `identify_no_session`, `identify_session_ended`, `identify_session_not_stored`, `identify_shared_visitor`, `identify_invalid_user_id` | the site | A browser identify whose proof checked and that linked nothing |
| `trait_not_allowed`, `trait_email` | the site | A trait of an identify, from the browser or the backend, whose key the site's `trait_keys` does not name, or whose value holds an email address on a site whose `traits_allow_email` is false (`#178`). The trait is dropped, counted once each, and the identify goes on |
| `duplicate_page_view` | the site | A page view the session already counted from the other origin, a page request the site's server reported (`#89`) and the same page from the script within 60 seconds. The second to arrive is not stored. The rule doing its work, not an error (see "Script-free collection") |
| `duplicate_marked_page_view` | the site | The one duplicate of `#89` that is a mistake of setup (`#289`). A browser page view whose marker a marker rule of the site holds, dropped as the duplicate of the same page that the site's server reported first without the marker and that was stored as a visit. Counted instead of `duplicate_page_view` for exactly that drop. Read by the `marker_rules` check of `doctor` (see "Traffic rules") |
| `buffer_full`, `unstorable` | the site | The write buffer had no room, or the database refused the event alone (see "Storage"). Counted only for an event that would write a row. A page request already counted as `duplicate_page_view` is not counted here again (`#282`). A page request the full buffer refused is answered `dropped` with `buffer_full` (`#320`). One the database refused was answered `stored` before the write, and only the count records it |
| `stripe_busy`, `stripe_address_busy`, `stripe_unreadable`, `stripe_too_large`, `stripe_unknown_site` | the install | A delivery to the Stripe webhook refused before its site was known, or for a site that does not exist (`#29`, see "Stripe adapter") |
| `stripe_archived_site`, `stripe_no_secret`, `stripe_bad_header`, `stripe_bad_signature`, `stripe_expired`, `stripe_not_event`, `stripe_mode_mismatch`, `stripe_unsupported`, `stripe_conflict`, `stripe_ignored` | the site the path names | A delivery to the Stripe webhook that was refused, a row of it that contradicted a stored row, or a verified event no handler takes (`#29`). Anyone who knows a site's id can raise the counts of the reasons before the signature. A stranger can add rows only for sites that exist and for the install, at most one for each reason and day |
| `stripe_unpaid`, `stripe_payment_failed`, `stripe_no_money`, `stripe_other_site`, `stripe_untagged`, `stripe_unmappable`, `stripe_currency_unclear` | the site whose secret verified the event | A verified event of a type a handler takes that wrote nothing (`#36`). It was a checkout not paid yet, a delayed payment that failed, a checkout that moves no money of its own, one for another site or without the tag the site requires, a field the row cannot take, or a currency Stripe does not write clearly. Only Stripe, or whoever holds the site's signing secret, can raise them. Every `stripe_*` count is a count of deliveries |
| `stripe_not_subscription_invoice`, `stripe_unmapped_invoice_reason`, `stripe_other_product`, `stripe_subscription_checkout` | the site whose secret verified the event | A verified event of `#264` that wrote nothing. A paid invoice with no subscription parent, a subscription's invoice whose billing reason is `manual`, `quote_accept` or `automatic_pending_invoice_item_invoice` (real money not mapped yet), an untagged invoice none of whose lines names the site's products, or a subscription checkout, which moves no money and keeps what it said for its first invoice |
| `stripe_invoice_payment` | the site whose secret verified the event | A paid payment intent linked to an invoice, including a repeat. The link can release held refunds and dispute movements (`#336`) |
| `stripe_dispute_inquiry`, `stripe_dispute_reinstated_unclear`, `stripe_dispute_other_site` | the site whose secret verified the event | An inquiry, an uncertain return on a dispute that was not won, or a movement of another site's payment, including one held before the checkout or invoice link arrived (`#337`) |
| `stripe_refund_not_succeeded`, `stripe_refund_failed`, `stripe_refund_other_site` | the site whose secret verified the event | A verified refund event of `#265` that wrote nothing. A refund that is pending or needs action, one that failed or was canceled before `#338` (historical counts only), or a refund of a payment this site counted as another site's or untagged and does not store, including one held before that checkout came |
| `revenue_held_refund_stored` | the site | A refund held for its payment's figures (`#265`) left the wait because a row of the same refund was stored through another door, such as `POST /v1/revenue`, which carries the money |
| `stripe_user_id_unusable`, `stripe_user_id_from_link`, `stripe_user_id_from_page`, `stripe_checkout_ids_unusable` | the site whose secret verified the event | A note, never an outcome of its own, counted only when the delivery stored, filled or found its row, or kept a subscription checkout's link (`#264`). The account id or the checkout ids could not be used, or the account id was in a Payment Link's URL or a subscription checkout's `client_reference_id`, and they were left off |

A body the schema refuses is counted for the site its `site` names when that
is a key the install holds, so the owner sees what their own tracker or
backend sends wrong. That costs one site lookup, the same as a valid event,
and a token of its address's bucket, so a flood of such bodies from one
address stops costing lookups once the bucket is empty. **The counts can be
inflated by anyone who has the public site key**, with any reason a sender
can cause, within the limits on rate below. They say what reached the
endpoint, not who sent it.

**The limits on rate.** Token buckets, held in memory by each server process
and full again after a restart. A bucket holds at most its burst and refills
at its rate. There are two for events and two, tighter, for the browser
identify, because each identify costs a read of the site's identify secret,
up to two decryptions and a transaction. Two more, as tight as the
identify's, are for the ids of a page (`#54`, see "The ids of a page"). They
are taken at two points (the review of `#66`).

- *The address's bucket*, one for each client address on each site key. It is
  looked at before the site is looked up, and a request that finds it empty
  is dropped as `address_rate` (or `identify_address_rate`) with no lookup,
  counted for the site the bucket was made for at an earlier lookup. Every
  request that does cost a lookup, valid or not, takes a token, so one
  address cannot make lookups faster than its rate. A key no site has gets the
  default limits.
- *The site's bucket*, one for each site. Only an event that passed every
  check that costs nothing takes a token: the site's state, the host name,
  the excluded paths, the strict-mode plan, and for an identify a proof that
  is there and is one by its shape. So events that are refused anyway spend
  nothing of what the site's real visitors need. An event that finds it empty
  is dropped as `site_rate` (or `identify_site_rate`).

**Whose address has a bucket.** Only an address that is globally routable. An
address of a private network (`10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16`), loopback, link-local, carrier NAT (`100.64.0.0/10`), the
unspecified address, `0.0.0.0/8` or an IPv6 unique-local address
(`fc00::/7`), and an IPv4-mapped form of any of them, is a hop or a network
many people share and not one visitor. It is limited by its site's bucket
alone. **Without `METRICS_TRUSTED_PROXIES`, an install behind a proxy sees
every request from the proxy's address, and the limit for each address does
not apply at all** (see "The client address"). An IPv6 address is keyed by
its /64, which one subscriber usually holds whole, so rotating through a /64
does not make new buckets. An IPv4-mapped IPv6 address is keyed as IPv4.

**The site's bucket is a cap a stranger can fill.** Someone who controls many
addresses (a botnet, or many /64s) can send valid events from each of them,
each within its own address's limit, until the site's bucket is empty. Real
events of that site are then dropped as `site_rate` until it refills. That is
the trade made so that a flood never writes without limit. The drops are
counted, so the owner sees it, and a busy site can raise its limit.

| Limit | Default | Why this number |
|---|---|---|
| Events of one site | 6000 a minute, burst 3000 | The busiest site of the owner averages about 0.15 events a second (400,000 a month). This is 100 a second, over 600 times that, so a front-page spike passes, and it bounds a flood from many addresses to 8.6 million events a day for one site |
| Events of one address on a site | 600 a minute, burst 300 | Ten a second. Many people share an address behind an office or a mobile carrier, and a page can send dozens of custom events at load. A test sends 100 at once and none is dropped. Carrier NAT and private addresses have no bucket, above |
| Browser identifies of one site | 600 a minute, burst 200 | A sign-in is rare next to page views. This is far over the sign-ins of the target size and bounds the reads and transactions a flood can cause |
| Browser identifies of one address on a site | 30 a minute, burst 10 | One person signs in once. Ten at once covers a page that calls `identify` on each load and an office signing in together |

These are choices, not measurements of real traffic. The four limits of
events are site settings (`site_events_per_minute`, `site_event_burst`,
`address_events_per_minute`, `address_event_burst`), each a whole number
inside its bounds, shown on the site resource with the value in force, so a
busier site can raise them. A change applies to the next event. The limits of
the identify are fixed. `#82` declares the settings in `metrics.config.json`.

| Setting | Bounds |
|---|---|
| `site_events_per_minute` | 60 to 600,000 |
| `site_event_burst` | 10 to 100,000 |
| `address_events_per_minute` | 60 to 60,000 |
| `address_event_burst` | 10 to 3,600 |

The bounds of the two limits of an address keep the time a bucket can live
short, below.

**The address is hashed at once and never kept** (`apps/server/src/ingest-limits.ts`).
The key of a bucket is the first 16 bytes of an HMAC-SHA-256 of the site key
and the address (its /64 for IPv6), under a key of 32 random bytes made at
process start and never written anywhere, as the attempt limit of `#164` does.
The site key is in it, so one address on two sites is two buckets with
nothing in common. No address and no hash is stored, logged or put in an
answer. A bucket that has refilled to its burst is the same as no bucket, so
the maps forget it at the next sweep, every 10 seconds, and once a second
while a map is full. A bucket refills in its burst divided by its rate, 30
seconds at the defaults and at most one hour within the bounds above, so a
hashed address is held for at most an hour and 10 seconds after its last
request. Each map holds at most 100,000 buckets. When one is full a new
address is limited by its site's bucket alone and the map does not grow.

*Measured 2026-12-09, in Node 26.14.0, on a synthetic run, and again after
the review with the order above.* A bucket costs about 160 bytes of heap, so
both maps full (200,000 buckets) are about 31 MB. Seven simulated days of four
events a second over 24 sites, with one hour a day of a flood of 2,000 events
a second from rotating addresses, peaked at about 20,000 buckets and 2.7 MB,
and fell back to 40 buckets within the hour after each flood. Every request
that costs a lookup makes a bucket for a new address, so the number of
buckets follows the rate of new addresses times the sweep interval. Nothing
was measured on a real server under load.

**The body time limit.** A body must arrive within 5 seconds of the request's
headers. The longest body is 8192 bytes, which takes under 2 seconds even at
50 kilobits a second. A body that is slower, or over the cap while it is
still arriving, is cut off, counted, answered 202 with `connection: close`,
and its connection is closed, so it no longer holds a connection for Node's
own limit of five minutes. The limit on the headers themselves is Node's
default of 60 seconds, which this issue does not change.

**The host name check.** An event whose page address is on a host name that
is not on the site's list is dropped as `hostname_not_allowed`. The host is
compared after the address is parsed, so case, a port and a trailing dot do
not matter, and a subdomain needs its own entry. A page on an IP address never
passes, because a site's host names cannot be addresses. It stops accidents, such as
a snippet copied to another site or a developer's `localhost`, and it is not
authentication: anyone can send any host name with the public site key. A
custom event with no page address is not checked, as there is nothing to
compare, and nothing about a page is stored for it. A page view always has
one. The check comes before the excluded paths, so an event on another host
is counted as that even when its path is excluded.

**Strict mode (`#192`).** Built 2026-12-10. A site's tracking plan declares
every custom event it sends, with a description, and the properties of each
event and of page views, with a type (`string`, `number` or `boolean`) and a
description. The plan comes from `metrics.config.json` or from
`PUT /v1/sites/{id}/tracking-plan` (see "The config file (`#82`)"), and is
stored in its own tables (see "Storage"). The API and config commands refuse
the entire plan when `__proto__` names an event, a page property or an event
property (`#241`). They check before parsing each declaration map to avoid
silently losing a key in a replacement. Nothing a visitor sends ever reaches
it. Whether ingest holds events to it is the site's `strict` setting, false
by default. On a site with `strict` true, for an event from the browser:

- an event whose name the plan does not declare is dropped whole and counted
  as `undeclared_event`. It spends no token of the site's bucket;
- a property the plan does not declare for that event is removed, and the
  event is stored without it and counted once as `undeclared_property`;
- a declared property whose value has another type is removed the same way
  and counted once as `property_type`;
- a page view is always declared, and its properties are checked against
  the plan's `page_properties`. For a stable resource key such as `page_id`
  declare the key here and on each custom event that sends it (`#389`).
  The `event_property` filter reads the supplied key across URLs. A key
  in browser data confers no authority to read a resource;
- a test event (`#38`) is not judged, because it is never stored, so the round
  trip of `doctor` works on a site in strict mode.

A site with `strict` false stores everything, whatever its plan says. **A site
in strict mode with no plan declares no event and no property**, so it drops
every custom event and keeps page views without their properties. `apply`
prints a warning on standard error for a file that turns strict mode on with
no events. The check sits where `#66` put it, after the host name and excluded
path checks and before the site's rate token. The counts carry the reason and
nothing else, so no name from the plan or from the event is stored with them.
Server events (`POST /v1/events`) are held to the plan the same way since
`#196`, and the answer counts what was refused or removed (see "Strict mode and
the caps for server events").

**How a change reaches ingest.** The check is synchronous, so each server
process holds the plans of the sites in strict mode in memory (names, keys and
types, and no description), read in one statement. A route that changes a
plan or a site's `strict` setting reloads that site in the same process
before it answers, so the change is in force for the next event. A timer
reloads every site every 30 seconds, for a server that runs more than one
process or a change made by hand in the database, so a change reaches every
process within 30 seconds. Reloads run one at a time in the order asked. A
reload that fails keeps the last plans and logs `tracking_plans_reload_failed`
with the class and the code of the error and nothing else. The plans are read
once before the server listens, and when that first read fails no event is
held to a plan until a later one works. The shutdown hook stops the timer.

**The register of names and keys (`#180`).** Built 2026-12-10. The endpoint is
public, so a stranger can invent names and keys and flood the Events page
(`#59`) with them. Each site therefore has a register, every custom event name
and every property key its stored events carry, with the time each was first
seen, in `event_names` and `property_keys` (migration 0019, see "Storage").
It holds names and keys only, never a value. The store adds a new name or key
in the transaction of the events that carry it, browser and server events
alike, so the register holds exactly what is stored and survives a restart.
The migration filled it from the events already stored. The Events report (`#59`)
reads filtered events. It does not expose a site-wide register through the API.

Two site settings cap what a site's events may create. `max_event_names`,
500 by default, and `max_property_keys`, 1000 by default, are whole numbers
from 1 to 10000. The defaults are the project's own choice. They are far more
than the tracking plan of a real site declares, and few enough that a flood
stays small. For a browser event, on `POST /api/event`, the rules are these.

- a custom event with a name the site has not seen, at a site whose register
  holds `max_event_names` names, is dropped whole and counted as
  `event_name_cap`. It spends no token of the site's bucket;
- a key the site has not seen, at a site whose register holds
  `max_property_keys` keys, is removed, and the event is stored without it
  and counted once as `property_key_cap`. Keys of page views count too;
- every name and key the site has seen keeps working at the cap, and a page
  view, which has no name, is never refused by the cap on names;
- a name or key the site's tracking plan declares (`#192`) is never refused,
  in strict mode or not. It is added to the register when an event carries
  it, so a plan can hold a register past its cap;
- the caps look at the event after strict mode, so in strict mode only
  declared names and keys reach them, and they never refuse anything there;
- a test event (`#38`) is not judged and adds nothing.

Server events (`POST /v1/events`) are held to the same caps since `#196`. An
event with a new name at the cap is not written, a new key at the cap is
removed, and the answer counts each (see "Strict mode and the caps for server
events"). A name or key a server event stored is in the register, so the
browser may use it. Before `#196` server events were never capped, so a
register stored then can hold more than its cap. Lowering a cap below what a
register holds removes nothing. Every name already there keeps working and
nothing new is admitted.

**How the caps cost no query.** Each server process holds the register of
each site in memory, read in one statement on the site's first event that
reaches the caps, while the events that arrive meanwhile wait for that one
read. An event with no name and no properties, such as a plain page view,
keeps everything whatever the register holds, so it neither waits for the read
nor needs it. A read that fails is not kept. The event that needed it is
dropped and counted as `register_unavailable`, the failure is logged as
`name_register_read_failed` with the class and the code of the error, and the
next event of the site reads again. It is not let through unjudged, because a
flood would then pass the cap for as long as the database is away. The check reads memory
only, and the name and keys of an accepted event are added with nothing
awaited between the check and the addition, so two events never both take the
last place under a cap. A server event is checked and added in the same way,
inside the transaction that writes it, and a duplicate is not checked and
adds nothing. A name added for an event whose transaction then fails is held
until the process ends, as one whose browser event the buffer could not store. The names
and keys the plan of every site declares are held beside the strict-mode
plans, and reload with them. A reload whose read of them fails keeps the last
ones and still takes the strict-mode plans. Events grow a site's register
in memory up to its caps and no further. A stored register that already holds
more is held whole. At the largest caps one site holds 10000
names of at most 120 characters and 10000 keys of at most 64. There is one
entry for each site that has had an event since the process started, and none
is ever evicted. Since `#196` server events are capped too, so no event grows an
entry past its caps.

The memory was measured on 2026-12-10 with Node 26.14, by filling sets of
names and keys of the longest length and reading the heap. A site
flooded to the default caps holds about 0.2 MiB with names and keys in ASCII,
and about 0.6 MiB with characters of four bytes in UTF-8, the widest a name
can take. A site flooded to the largest caps, 10000 of each, holds about
2.7 MiB in ASCII and about 8.3 MiB with characters of four bytes. An install
with 100 sites all flooded to the largest caps would hold up to about
830 MiB, so an operator who raises the caps on many sites should leave the
server's memory room for it. Like
the limits on rate, the register in memory belongs to one process, so two
server processes would each admit up to the cap, and a name admitted for an
event the write buffer then could not store is held in memory until the
process ends and is not in the stored register.

**The counters.** Each drop is added in memory to a count for its site (or
none), its UTC day and its reason, and about once a second one statement adds
the counts to `ingest_drops` (see "Storage"). A failed write keeps its counts
for the next one, up to 10,000 rows. A drop that finds no room is lost. The
shutdown hook drains the counter after the write buffer, whose own drain can
still drop an event it cannot store. `GET /v1/sites/{id}/drops` (the `read`
scope, a key restricted to another site gets 404) and `GET /v1/drops` (the
install's drops, for the owner or a `read` key that is not restricted to a
site) answer the counts over a range of UTC days in the years 2000 to 2100,
the last 30 by default and 366 at most, by reason and by day. The CLI has
`sites drops` and `drops`. A declared bot on a site set to `drop` (`#57`) is a
drop with the reason `declared_bot`. On a site set to `count` it is not a
drop and is counted apart, in `GET /v1/sites/{id}/bots`.

**Healthy and blind do not look the same.** Each answer carries `counter`,
what the counter of the process that answered knows of itself since it
started: `failing` (the last write failed and none has worked since),
`failed_writes`, `last_failed_at`, `lost` (drops in no count) and `complete`,
true only when nothing was lost and the last write went through. It is null
when the process keeps no counter. The CLI prints "Nothing was dropped in this
range." only when the counts are complete, and otherwise says they are
incomplete and why. The log has `drop_counts_failed` and `drop_counts_full`,
each at most once a minute on a limit of its own, with a lost count carried to
the next line until one names it, and `drop_counts_unwritten` once at shutdown
for what the drain could not write. With more than one process each answers
for its own counter.

### Freshness

A number without its age is a guess, and a site whose tracker broke shows
zeros that look like a quiet day (`#38`). Every answer of the three query routes
carries one `freshness` block, so there is no second place to read it.

```
"freshness": {
  "state": "fresh",
  "as_of": "2026-12-07T12:00:00.000Z",
  "stale_after_minutes": 2880,
  "last_event_at": "2026-12-07T11:58:00.000Z",
  "last_test_event_at": null,
  "kinds": {
    "browser": { "state": "fresh", "last_event_at": "2026-12-07T11:58:00.000Z" },
    "server": { "state": "never", "last_event_at": null },
    "request": { "state": "never", "last_event_at": null },
    "stripe": { "state": "never", "last_event_at": null }
  }
}
```

**The states** are fixed words, `fresh`, `stale` and `never`. A kind is
`fresh` when its latest event is no older than `stale_after_minutes`, `stale`
when it is older, and `never` when no event of that kind was ever received. A
site that has not sent its first event is being set up and a site that stopped
is broken, so `never` is not `stale`. The site as a whole is `fresh` when any
kind is fresh, `stale` when a kind has reported and none is fresh, and
`never` when no kind has reported. `last_event_at` is the latest of the kinds.
An event time ahead of the clock is read as fresh.

**The kinds** are an object with one key for each kind of source that exists.
It holds `browser`, the events of `/api/event`, since `#73` `server`, the
events of `POST /v1/events`, and since `#89` `request`, the page requests of
`POST /v1/page-requests`, told apart by the `origin` of each stored event.
`server` and `request` are `never` until a site's backend sends its first.
So a site whose script stopped while its server still reports stays
`fresh`, and `browser` says the script went quiet.

**Live Stripe deliveries (`#212`).** A site with a live Stripe signing
secret has a fourth kind, `stripe`. It is absent without one, even if a
test endpoint is connected. It is `never` until a live delivery to the
current endpoint passes verification, finishes handling and is answered
200. Replacing the secret starts that wait again. The time is the server's
receipt time from `#42`, independent of the Stripe event's date or the
report's range and revenue mode. A verified delivery that writes no
revenue still counts. A rejected signature, wrong mode, failed handler
or test delivery cannot update it. Use `stripe show` or `doctor` for the
separate test endpoint.

The live time participates in the site's latest time and the summary's
`last_event` sort. A fresh tracker can mask stale deliveries and a fresh
delivery can mask a stale tracker in the site state. Check each kind
when diagnosing a gap. A quiet shop may have nothing to deliver, so
`stale` alone does not establish a fault at Stripe.

**The clock** is passed in. `computeFreshness` in `apps/server/src/freshness.ts`
reads no clock of its own, and the route passes the server's clock, so a test
reaches the stale state by moving the clock. `as_of` says which time the
states were worked out at.

**The threshold** is the site setting `stale_after_minutes`, set through the
sites API. It is a whole number from 5 to 43200 (thirty days). The default is
2880, two days. A site that gets one visit a day has gaps near 24 hours and
must not look broken because of a slow weekend, so the default is above a
day. It still flags a tracker that broke on a site of any size after two
days. The owner of a busy site is expected to lower it, and the owner of a
site with a visit a week to raise it. Below five minutes a pause between two
visits is not a fault, and past thirty days the setting says nothing a person
could act on. The default is not stored with a site, so changing it moves
every site that did not choose.

**Where the time is kept.** Since `#89` each event origin has a latest time in a
stored row, `site_latest_events` (migration `0028`), one for each site and
kind. Retained declared crawler events (`#213`) do not raise these times,
establish that a site runs the script for scoring, satisfy the hostname
check or count toward silence history. A site with only those events
can show `never` even when its crawler report has rows. The store raises
each time, and never lowers it, in the transaction that
writes the events (`raiseLatest` in `store/pg-event-store.ts`, for the
batches of the buffer and for server events), so it is never ahead of or
behind what is stored. The same read takes only the site id and
`last_verified_at` of the live row in `stripe_webhook_secrets` (`#42`).
The stored time may lag by up to a minute because `#42` limits writes.
No new field, payload, event id or write is needed. The time of the
latest event of any kind is the latest of those rows. One statement
reads the rows of every site asked for,
so the cost is one row a site and a kind, whatever a site's history holds.

Before `#89` the time was read from the events. The latest of any kind was
`max(received_at)` for the site, and the latest browser event of a site whose
latest event was from its server was found by walking its events from the
newest down to the first one from a browser. A site with no script, which
script-free collection makes a headline case, has no browser event to find,
so that walk read its whole history on every query answer and every load of
the Sites page (seen in review of `#271`, 400,000 page requests of one site,
400,000 rows removed by the filter, 100 to 220 ms). The docs had named the
change for that bound, a stored time for each kind. `max(received_at)` was
also seen to walk a whole index of one site when the statistics were stale.
`store/freshness-plan.itest.ts` reads the freshness of a site with only
server events, of one with every kind, of one with 30,000 page requests and
no script, and of one whose script went quiet behind 30,000 page requests,
and fails when the statements remove or read more than 100 rows. It failed on
the walk.

**What it costs.** One more statement in each write of the buffer and of
server events, an insert of one row for each site and kind of the batch with
`on conflict do update`, sorted by site and kind so two writers never
deadlock. The rows are few and stay in memory. A deleted site takes its rows
with it. Deleting events never lowers a stored time, so a time can name an
event that a later delete removed. Both individual deletion (`#104`) and retention (`#102`) preserve these
site-level clocks.

**The synthetic test event.** `doctor` (`#97`) sends an event to see
that the pipe from a page to the server works. The event schema has an
optional boolean `test` for it. The tracker never sends it. A test event is
checked like any other, with the same site key, schema, caps and excluded
path rules, and a host name check when `#66` adds it. It is answered 202 like
any event. Then it ends. It is not given to the write buffer, so it is not in
the events table, makes no visitor and no salt and no session, and is in no
report. Only the time of the site's latest one is kept, as
`sites.last_test_event_at`, and the freshness block shows it as
`last_test_event_at`, apart from the kinds, so that `doctor` can see that its
event arrived and so that it can never be read as fresh data. The time is
written the way events are. Ingest notes it in memory and a writer sends one
statement a second at most for every site that had one, and drains it on
shutdown (`apps/server/src/test-event-marks.ts`). A request never waits for
it. The site key is public, so anyone can send a test event for a site. All
that does is move `last_test_event_at`, and it cannot make a site look fresh.

**What it cannot see.** A kind that has never reported is `never` and is not
checked further. A tracker that stops while another kind keeps reporting
leaves the site `fresh`, and only the kind says which one went quiet. Bot
traffic that keeps reaching a site whose real visitors are gone keeps it
`fresh`, because the state counts events and not people, and bot labels (`#57`)
are not an input. Events that were accepted and lost before the flush (the
buffer is full, or the process stops before it drains) are not seen, because
the time is read from what was stored. A server event is stored before its
answer, so the `server` kind has no such gap. A server event sent with a past
`time` is read at that time, so a backend that sends only old events may
leave its kind `stale` while it is working. A wrong clock on the server shifts
every age by the same amount, and the block cannot know. A wrong clock in a
visitor's browser changes nothing, because the time of an event is the time
the server received it. A site that is archived is read like any other, and
its state is whatever its last event says. Counts of events dropped by the
server (an excluded path, a full buffer) are not part of the block.

## Bots and scrapers

A count of visitors is only worth reading if it is mostly people. The tool
tries to tell them apart, shows its reasons, and never claims to catch
everything. Every actor has one of four kinds.

| Kind | What it is | How it is decided |
|---|---|---|
| `person` | Someone in a browser. Also what anything is until evidence says otherwise | Nothing speaks against it |
| `agent` | An AI agent acting for a customer | The site says so on a server event |
| `crawler` | A bot that says who it is: a search engine, an AI crawler, a monitor | Its user agent is on a maintained list |
| `bot` | Automation that does not say so: a scraper, a headless browser | Signs from the browser and from behaviour, weighed by a rules file |

The evidence comes in layers, cheapest first:

1. **Declared crawlers**, by user agent. By default they are counted by
   name, day and page, and no events are stored for them. That answers
   "which crawlers read which pages", AI crawlers included.
2. **Signs of automation from the tracker.** A few yes or no answers, such
   as whether the browser reports that it is automated. Never a device
   fingerprint: nothing that tells one ordinary device from another.
3. **Behaviour.** More pages in a minute than a person can read, evenly
   spaced requests, many pages seen once each with no time between, page
   requests that never run the site's script, a burst of sessions from one
   visitor hash.
4. **The operator's own rules.** Their team's traffic, an uptime monitor,
   a load test. And an override for one actor: this is a person, this is a
   bot.

The rules that hold it together:

- **Unknown stays a person.** A wrong bot label hides a real visitor from
  every report, which is worse than a bot counted as a person.
- **A label comes with its reasons**, in plain sentences, and with the
  version of the rules that gave it. It is fixed when the session closes.
- **Evidence of a real customer wins.** A session with a proven `identify`,
  or one that led to a payment, is never a bot.
- **Labelled sessions are kept**, so someone can look and disagree.
- **A marker from a browser is written by a stranger.** It can mark traffic
  as internal or as a bot. It can never make something a person.
- **The tool measures. It does not block.** No challenges, no captchas,
  nothing in front of the site.
- **Reports show people by default.** Which kinds a site shows by default
  is a setting, so a site whose customers are agents can show both.

A bench runs real automation and recorded human sessions against a test
site and writes what was caught, missed and wrongly flagged into
`docs/bot-detection.md`. One miss is known in advance: a slow scraper on a
real browser, with its automation signs hidden, from a home network.

Nothing here was researched before it was planned. Which signs of
automation still mean something, and what other tools use, are questions
the issues answer first. Network ranges, verified crawler addresses and
honeypot links are in Later.

### Signs from the browser (`#112`)

Built 2026-12-12. No fingerprinting. Each test answers a yes or no about
automation. Nothing may distinguish one ordinary device from another.
No canvas, fonts, audio, plugin lists, screen measurements or versions.

Checked 2026-12-12 against browser documentation and the Playwright browser
in this repository. These are the only two tests.

- `webdriver` means `navigator.webdriver === true`. The browser reports
  cooperative control. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/webdriver)
  lists the Chrome launch options and Firefox Marionette. A visible
  automated browser can report it too.
- `headless` means the user agent includes `HeadlessChrome/`.
  [Chrome's current headless mode](https://developer.chrome.com/docs/automation-and-testing/headless)
  shares the regular browser implementation. [Chromium's user agent code](https://github.com/chromium/chromium/blob/main/components/embedder_support/user_agent_utils.cc)
  still prefixes the product with `Headless` in that mode.
  [Playwright](https://playwright.dev/docs/api/class-browser#browser-new-context)
  can supply a different user agent. The token can disappear.

Our Playwright Chromium reported both. A site test can look exactly like
a scraper. A sender can hide either sign or forge the entire event.
Neither a positive sign nor silence decides a session's kind (`#113`).

The script and module wait for the first page view or custom event that
can go out on a page load. Consent, Global Privacy Control, path exclusions,
`beforeSend` and the size check all run first. They read each sign once
and send the names of positive signs in `automation`, for example
`["webdriver"]`. They omit the field if neither is set or it would push
the event past 8192 bytes. They add no raw browser values to the event.
A field other than an array of one or two distinct known names drops the
event and counts `invalid_event` for its site.

Migration `0040` adds `sessions.automation`, a small integer. The flags
are 1 for `webdriver` and 2 for `headless`. A bitwise OR within a batch and
on every upsert keeps both across concurrent writes. Old rows start at
zero. Journey session headers (`#74`) list the names in `automation`, empty
when none. This is the session's evidence at read time. A continued page
can show another sign learned since the first page, even though its steps
still stop at `as_of`.

### Scoring an open session (`#113`)

[The version 1 rules and synthetic cases](bot-detection.md) give the six
signs, threshold limits, prior work and known misses. The server uses
only the flags of `#112` and existing activity. Two signs must agree. A
single visit in an automated browser stays a person. The `internal`
rules of `#114` run before session creation. A kind rule (`#255`) can label an accepted visit without waiting for two signs.

Migration `0041` adds a rules version, the actual reason sentences, a
protection flag and whether a browser event was seen. Sessions with no
version predate scoring or came through a path outside it. No backfill,
periodic rescore or read-time decision. An accepted visit supplies the
site's threshold overrides to the buffer. A flush upserts sessions in UUID
order and holds their locks while writing events and matching the two
halves of a page view (`#89`). Sessions that cannot reach two signs skip
the evidence query. For the other candidates one query reads up to 240
recent page views per session and counts up to 100 sessions per visitor
on that site. A decision and the rewrite of that session's events commit
together, using the locked visitor and time bounds below.

Only a new accepted event can supply evidence. The resolver ends a session
after 30 minutes idle or on reset. A delayed write over 30 minutes old
cannot score it. Once labelled, later ordinary traffic leaves its reasons
and version in place. A later rules edit cannot rewrite a closed decision.
A valid account link or a live checkout or payment touch can still correct
a false positive, even after close. The correction clears the reasons,
protects that session permanently and rewrites its events. A backend agent
mark takes precedence. Test money, held checkout IDs and refunds do not
protect a session. The money writer takes session locks in UUID order after
money and customer locks. An identity link protects just its session in
the link transaction.

`traffic.bots` defaults to `keep`. With `stop`, ingest checks a continuing
session's stored kind before accepting the next event, including a reset.
A matching event is counted as `scored_bot` and advances no session state.
Events already accepted before the decision remain. Proof and payments
still work but they cannot recover skipped events. A later session gets
its own evidence.

The journey header has `actor_kind`, `bot_rules_version` and
`bot_reasons`. A bot actor's `bot_reasons` combines the distinct sentences
of its bot sessions in the range. These reflect current decisions, so
restart pagination if a kind changes.

### Operator decisions for an actor (`#254`)

Migration `0042` stores a site's current decision by actor type and id.
The actor is the one in a journey. A user owns linked sessions and their
server events. A visitor owns only unlinked sessions with that exact
daily id. Someone looking at an anonymous bot can correct it without
identifying a person across days. They might also change the apparent
kind of another person sharing the daily id. A session crossing midnight
keeps the id on its row. Linking it later removes it from the visitor's
decision and applies the user's, all in the link transaction.

At `/v1/sites/{id}/traffic-override`, POST reads with `read`. PUT and
DELETE require `manage`. A PUT sets or replaces the decision and stores
the database clock and the public key id or the owner designation. A
DELETE removes the whole decision. The API returns null after a clear.
There is no history of earlier decisions and no session credential, email
of the owner or copy of the key. An override may precede the first visit.

The decision applies to closed sessions too, so an operator can correct
an old report. It wins over an automatic label, including an agent mark.
The effective kind stays in the indexed columns. While overridden, a
session keeps its underlying kind separately. Scoring, proof, live money
and agent marks still update that underlying decision and its evidence.
A sessionless server event keeps its own kind underneath. On clear the
latest underlying kinds become effective in the same commit. A forced
bot shows the operator decision as its reason. The stop check sees the
effective kind. An edit changes no revenue, never recreates refused
events, and cannot undo the internal rule that prevented storage.

New sessions and server events take shared transaction advisory locks for
their actors. A new link takes both visitor and account locks. An edit
takes the matching exclusive lock, including the site and type in the
hash. Locks are taken in numeric order before the session rows. Exact
actor ids are checked in a fresh statement after waiting, so a collision
only adds a wait. This covers new rows a scan alone could miss. Ordinary
writers share these locks. Each batch adds a lock query and one lookup.
An edit locks only the matching sessions in UUID order and updates the
events of each by site, visitor, session and locked time bounds. The user
case also updates server events by site and user. Cost grows with the
actor's stored rows. A large account can keep writers waiting until the
transaction ends. Restart pagination after an edit.

### Where the kind lives (`#249`)

Built 2026-12-11. Every stored event and every session has a kind, `person`,
`agent`, `bot` or `crawler`, and every report counts people unless it is
asked for other kinds. The site's backend can mark an agent (`#250`).
Session scoring sets `bot` (`#113`). `crawler` is `#213` and an override is `#254`. Every
row stored before migration `0036` is a person, because a declared bot of
`#57` and an event a traffic rule of `#114` marks `internal` were never stored.

**The decision, with what each option costs.**

| Option | The write | The reports | `#113` (open, then fixed at close) | `#213` (crawler events) | `#254` (an override) |
|---|---|---|---|---|---|
| A kind on `sessions` only, read by a join | nothing on events | every event statement joins sessions, which `#158` took out to make them fast, and a server event has no session to read a kind from | one row | needs a session | the actor's session rows |
| A kind on `events` only | one column | the session metrics and the count of visitors from session rows read `sessions` alone and would need the events | every event of the session | fits | the actor's events |
| **Both, the session row decides** (built) | one column on each | each statement reads the kind from the table it already reads, and no join is added | the session row and its events, in one transaction | a session of its own, or none | the actor's session rows, their events and a user's server events |
| Rows of other kinds in tables of their own | none on the hot path | unchanged | rows move between tables | fits | rows move |

The last one keeps the reports as they were, and costs every reader that is
not a report (the journey, the actors list, the identity links, attribution,
the checks of `doctor`) a second table, and a move of rows each time a kind
changes. The owner can overrule the choice.

**The session row is the one place a session's kind is decided.**
`insertBatch` writes the sessions of a batch first, with an upsert that
returns the kind each stored row holds, and gives every event of a session
that kind, under the lock the upsert holds on the row until the batch
commits. The upsert writes a kind when it makes a row and never changes one.
So a kind that `#113` or `#254` later changes on the row is copied to every event
written after the change, and a batch that waited for the change's lock sees
it. An event with no session, such as a server event, carries a kind of its
own, `person` unless the writer says otherwise. This adds no statement to a
flush from ingest or the demo seed, whose events always carry their session.
An event may also name a session without carrying it, as the race test of
`#282` does, so its batch writes no row for it. Its kind is then read from its
session's stored row of the same site, a read that takes no lock, and an
event whose session has no such row keeps its own kind, as it did before.

That makes a fourth thing the count of visitors from session rows rests on,
beside the three of "The query surface": an event of a session has its
session's kind. The write path holds it by construction, and
`store/kinds.itest.ts` holds the write path, a change of the row between two
batches included. Whatever changes a kind later changes the session row and
then its events, in one transaction. A check of it in `doctor`, beside the
session invariants of `#185`, is `#297`.

**The contract for the issues that change a kind.** Every change of a
session's kind locks the session row first, then rewrites that session's
events in the same transaction. The events are found through
`events_site_visitor_time` with the session's visitor id and its time
bounds as the locked row holds them, read in the statement that changes
the row (`update sessions ... returning visitor_id, started_at,
last_activity_at`), so a batch that widened the session just before cannot
leave an event outside the rewrite. Each is a non-HOT update that moves the
event's entries from the people indexes to the twins or back (see "The
indexes" below), so the cost is linear in the session's events. `#213` bypasses
the resolver entirely and sets the kind on sessionless events.
Until `#297` exists, nothing but this convention, and the write path's own
copy, holds that an event has its session's kind.

**Where an agent mark lives (`#250`, 2026-12-12).** An account can belong
to an agent at signup and a person at payment. A permanent account label
would move one of those visits into the wrong report. The backend marks
the activity it can vouch for, using the existing kind columns.

- `POST /v1/identify` with `kind: "agent"` marks the open session it links
  to that account, including all earlier page requests. The session keeps
  its kind through later flushes, browser events and unmarked identifies.
- A signup with no visit has no session. Each `POST /v1/events` item can
  carry its own `kind: "agent"`. Retrying an idempotency key leaves its
  stored kind alone. The server event and the session are independent,
  so send both marks when both happened.
- A reported page request by itself has no account. A separate route
  would need to find the session again after the link, and could find
  another one. Neither path takes a mark. A browser claim has no effect.
- A new unmarked session or event without a session defaults to `person`.
  The actors list counts only the requested kinds. An account with both
  kinds is a person for a combined query and an agent for an agent-only
  query. Its journey still shows both. No revenue row changes.

**What the later issues do with it.**
- `#113` changes an open session's kind by updating the session row and then
  its events, which are found by the site, the visitor id and the time
  (`events_site_visitor_time`), one session's rows. Scoring ends at close. Later proof or live money can still correct it.
- `#213` keeps declared crawlers outside all sessions, with kind `crawler`.
- The page a site's server reports (`#89`) gets its session's kind like any
  event, and the flip of `#271`, which turns the reported row into the
  script's, changes its origin and not its kind, since both halves are in
  one session.
- `#255` keeps `internal` outside the event and session tables.

**The indexes, and the second decision.** Every index a report reads with a
kind is split in two (migration `0036`): the people index, in the shape it
had before the kind, with `where kind = 'person'`, and a twin named
`_other` with the kind after the site and `where kind <> 'person'`, which
holds every other kind, including marked agent activity. Two layouts were measured on
2026-12-11 on three databases from one seed of 1,980,247 demo events
(Postgres held to one core and 1 GiB, an Overview load as the timing run
asks it, the median of 13 after 3 to warm up, after a restart, in two
rounds that took turns between the three):

| Layout | The indexes the reports read | Pages one Overview statement reads | The Overview, 30 and 90 days |
|---|---|---|---|
| Before the kind (`main`) | as built | as before | 308 and 303 ms, 478 and 466 ms |
| The kind as the second key column of every report index (the first build of `#249`) | 6 to 16 percent larger, about 9 bytes an entry | 7 to 11 percent more | 306 and 303 ms, 509 and 514 ms |
| **People indexes and twins** (built) | the same size as before | the same pages as before | 208 and 229 ms, 432 and 461 ms |

The 30 day load is faster than `main`'s on the built layout because of a
second fix: the count of visitors from session rows read the events of the
sessions a range cuts through a hash of every event of the range, read a
second time, a fault `main` has too, and now reads them one session at a
time by visitor id. Without that fix the built layout reads exactly
`main`'s pages in every statement of an Overview.

The second layout made every report of people read the bytes of the kind
in every entry, for good, on every install, and the review of `#249` measured
the Overview about 7 percent slower at 5 million events. The built one
keeps people at the bytes they had. Its costs:

- **A statement names the kind as a literal.** A partial index is read only
  when the planner sees that its condition holds, and a kind bound as a
  value would let it see that only for a plan made for that value. One
  pooler or driver that keeps a generic plan would then read the events
  table whole on every report. So `ofKinds` in `store/pg-query.ts`, the one
  place a statement chooses its rows by kind, writes each kind as a literal
  taken from `ACTOR_KINDS`, after a request's kind was checked against that
  list. `kinds-plan.itest.ts` holds the people index and the twins under a
  generic plan, and fails when the kind is bound as a value.
- **People and other kinds together are two branches.** A request for
  `person` and another kind reads people through their indexes and the rest
  through the twins, as one relation (`union all`), so a distinct count over
  it counts a visitor once whichever branch its rows came from. Every
  statement form reads its rows through `ofKinds`, so this is written once.
  The equivalence test compares five sets of kinds against the reference for
  every form.
- **A set with no person** reads only the twins, with the kind after the
  site, one range for each kind, which is what the first layout read for
  every kind. On a site of many crawlers a report of crawlers reads the
  crawlers' rows and nothing of the people's.
- **Writes are the same.** A person's event writes the same number of index
  entries as before the kind (100 events in 25 sessions: 650 entries on
  `main` and 650 here), into the people indexes and never the twins, and a
  crawler's writes the same number into the twins.
- **The migration builds more indexes**, seven people indexes and seven
  twins where the first layout built nine, and every build reads each
  partition once. On the same 1,980,247 events it took 20.5 s against 17.8 s
  (see "Storage").

Of the indexes the reports read, seven are split: `events_site_time_cover`,
`events_site_path_visitor`, `events_site_name_time`,
`events_site_time_no_session`, `sessions_site_started_cover`,
`sessions_site_landing_page` and `sessions_site_exit_page`. Two are not
changed, because each row they give is read from the table anyway, so the
kind is checked on a row already read: `events_site_server_time` (the
actors list reads a server event's user id from the table) and
`sessions_site_long` (the few sessions that last a day are read for their
dimension). `kinds-plan.itest.ts` names both. A statement that reads every
kind on purpose (the session invariants, the count a traffic rule's share is
measured against, the demo seed's check for sites with events) reads the
indexes that hold every kind, as before. The latest browser event of a host
name for `doctor`, and the first event of a site for late resolution, probe
once for each kind, each with its kind as a literal, so people are read
through theirs and the rest through the twins.

The owner can overrule this decision. The numbers above are the case for
it.

**What a report counts.** The query routes and the actors list take the kind
as a filter (see "The query surface"). The live count takes kinds (`#116`). The sites summary counts people. A journey shows every session of its actor, whatever its kind,
because it is the actor's own story. Freshness reads `site_latest_events`,
which any stored event raises, whatever its kind.

### Declared bots (`#57`)

Built 2026-12-10. The first layer, and the only one built so far.

**What counts as one.** A browser event whose user agent holds a token of the
rules file `apps/server/src/bots/rules.ts`, or that has no user agent, or one
of spaces and tabs only. A browser always sends a user agent, so an event
without one was written by hand, and the issue says it is never treated as a
person. The file (version 3) names 78 bots (23 of them AI), each with a
name, a group and one or more literal tokens. The groups are `search`, `ai` (AI crawlers, and fetchers that
read a page for an assistant or an agent), `preview` (link previews), `seo`,
`monitor`, `archive`, `feed`, `ads`, and `empty` for no user agent. Anything
else is a person, because a wrong label hides a real visitor from every
report. Tools that are not crawlers, such as curl, HTTP libraries and
headless browsers, are not in the file. An operator can name their own tools
with the traffic rules of `#114` (see "Traffic rules"), and the rest is for the
scoring of `#113`.

**Alternate forms (`#234`).** Version 3 recognizes the Feedly poller
URL, the complete FeedlyApp/1.0 form with its domain, and two observed
Mastodon versions (4.3.8 and 4.7.6) followed by the HTTP.rb library.
These literal tokens deliberately miss unverified versions. Mastodon
4.2.1 used the opposite order, already covered. Bare Diffbot/0.1 and
FeedlyApp/1.0 and the `(compatible; Mastodon/` form remain unconfirmed.
[The rules file](../apps/server/src/bots/rules.ts) records the dated
sources checked on 2026-12-17. This change affects new events only.

**How it matches.** One function, `classifyUserAgent` in
`apps/server/src/bots/classify.ts`, for every collection path. The browser
and script-free paths both call it.
The user agent is cut to 512 characters, folded to lower case in ASCII only,
and searched with `indexOf` for each token. A token matches only with no
letter or digit right before or after it, on each side where the token itself
has a letter or a digit, so `XGooglebot` and `GPTBots` are people and
`(Mastodon/` matches `(Mastodon/4.2.1;`. A bot whose name is also the name
of an app or a company is matched by a more specific shape of its own user
agent (`(Mastodon/`, `FeedlyBot` and `feedly.com/fetcher`, `embed.ly`,
`diffbot.com`), so a web view whose user agent ends with that app's name
stays a person. A test checks that every token that is not a domain matches
one of its cases with every URL taken out, so no case passes by a domain
alone. The token that starts first wins, and the longer one on a tie. No
regular expression runs on the user agent, and no pattern from an outside
list is ever run. The work is bounded by the number of tokens times the cap,
and a test counts it on hostile user agents of a million characters. The
name and the group that are stored and shown come from the file, never from
the request.

**What a site chooses.** The setting `declared_bots`, `count`, `drop` or `keep`, from
the API, the CLI (`--declared-bots`) and `traffic.declared_bots` in the config
file. Declared crawlers never create visitors or sessions. A test compares
ordinary reports across sites with and without crawler traffic.

- **`count`**, the default. Ingest adds one to a count by site, UTC day, bot
  and cleaned path in memory, and about once a second one statement adds the
  counts to `declared_bot_counts` (see "Storage"), as the drop counter does.
  Each bot counts at most 200 distinct paths for a site in a day. Past that,
  and for an event that named no page, it is counted in the bot's row with a
  null path, shown as `(other)`. The cap holds in memory and again in the
  statement, against what is stored, so a restart cannot pass it. It holds
  for one server process. Two writers whose statements overlap each see the
  same stored paths, so the true bound is 200 paths for each server process,
  plus the `other` row, for each bot, site and day. A review drove two
  writers with a cap of 3, one holding its transaction open, to 6 path rows.
- **`drop`.** Nothing is stored, and the drop counter adds one under the
  reason `declared_bot`.
- **`keep` (`#213`).** Both collection paths count permitted events by name
  and path as above and submit a sessionless row to the write buffer.
  The event keeps the rules label in `declared_bot`, kind `crawler`, site,
  receipt time, type, optional event name, origin and cleaned hostname
  and path. No cookie, visitor ID, session, account, referral, parameters,
  click flag, automation flags or properties. Each origin counts separately.
  The server answers an accepted page report with `stored`. Ordinary
  people reports exclude these events. A filter on kind `crawler` includes
  them in events and page views. They contribute no visitors or sessions
  and cannot join a funnel, a journey or an attributed payment.
  Stored rows follow event retention. Switching modes does not rewrite
  history or stop earlier aggregates from being visible.

**The order at ingest.** Host, path and internal traffic checks always
precede bot handling. Privacy also checks consent and Global Privacy
Control before classifying. In Extended, `count` and `drop` finish before
consent and the tracking plan. In either mode, `keep` first enforces the
site's collection choices, plan, limits and event name cap. Requests
share rate limits and name slots. In Extended mode, if one slot remains,
an unplanned crawler event can fill it and cause a later new unplanned
human event to drop. Declared names remain exempt from the cap.
The server never issues a persistent ID or resolves a visit for a
retained crawler. The bot counter receives
the label and cleaned path before the write buffer. The aggregate may
include rows the buffer could not store. Each write path has its own
clock and flush. Their UTC dates can differ around midnight. A test
event bypasses classification and stores no activity.
A proxy that strips the User-Agent header can make people look like
crawlers. See [declared bot warnings](doctor.md#declared-bots-219).

**Reading the counts.** `GET /v1/sites/{id}/bots` (the `read` scope, a key
restricted to another site gets 404) answers a range of UTC days, the last 30
by default and 366 at most, by bot with its group, by day and bot, and by bot
and path, most first, with `limit` rows of paths (100 by default, 1000 at
most) and `paths_complete`. `bot` narrows it to one name of the rules file.
The answer carries the setting in force, the version of the rules file, the
path cap, and `counter`, what the counter of the process that answered knows
of its own failures, in the shape of the drop counter's, so "no bot came" and
"the counts could not be written" never look the same. The CLI has
`sites bots`.

**Where the names come from.** Two public lists, read on 2026-12-10 (checked
2026-12-10), chose which bots to list and showed the form of their user
agents. `monperrus/crawler-user-agents`
(https://github.com/monperrus/crawler-user-agents), MIT licence, at commit
`9bb63c8` of 2026-12-06, holds 1520 regular expressions with example user
agents and tags. `ai-robots-txt/ai.robots.txt`
(https://github.com/ai-robots-txt/ai.robots.txt), MIT licence, at commit
`4e3d7fe` of 2026-12-07, holds 213 names of AI crawlers and agents. Only the
names of bots were taken into the rules file, and no pattern was copied. Many
example user agents in `rules.test.ts` are copied from the examples of
crawler-user-agents under its MIT licence, and that file carries one line of
attribution. Short and common words those lists hold (`Code`, `Cursor`, `Dot`,
`Spider`, `Operator`) and `WhatsApp` are left out on purpose. The rules file
carries a version, and a test holds the digest of its data, so a change to a
rule without a new version fails. `pnpm bots:compare` builds the server and
runs `scripts/bots/compare.mjs`, which is not in the server's build or its
image. It reads both lists over the network from their default branches, then prints
each upstream entry that the rules file calls a person (an example user agent
of crawler-user-agents, or a name of ai.robots.txt). It never writes a rule,
because each one needs review and a test.

**Tested.** Every rule has a user agent it names. Taking any rule, or any one
token, out of the file makes one of those fail, in a loop over the file. The
current user agents of Chrome, Firefox, Safari, Edge, Opera, Vivaldi, Samsung
Internet, Yandex Browser, Huawei, Silk, Cốc Cốc and DuckDuckGo's browser, on
desktop and mobile, the in-app browsers of Facebook, Instagram, TikTok,
LinkedIn, Google, X, Pinterest, Snapchat, Reddit, Line and WeChat, the
desktop apps of Slack, Discord, Claude and ChatGPT, Playwright's Chromium, a
smart TV and a console all stay a person. So do a bot's name inside another
word, a lookalike letter from another script, and control characters.

**What it cannot see.** A bot that does not say what it is, or that copies a
browser's user agent, is a person here, and that is most of the automation
that matters. On the browser path a crawler is seen only when it runs the
script, which most crawlers do not, so most of them are seen only once the
script-free path of `#89` exists. A user agent is written by whoever sends the
request, so a person can make their own visit look like a bot, which hides
only their own traffic. Nothing checks that a crawler is who it says it is
(`#117`). A bot the rules file does not name yet is a person until a person adds
it. A token past the first 512 characters is not read. This does not catch
every bot, and does not try to.

### Traffic rules (`#114`)

Built 2026-12-10, and changed in its review the same day. The fourth layer,
in part. A site's own traffic, the team's visits, an uptime monitor, a load
test or the end-to-end tests, is neither a customer nor a stranger's bot. A
traffic rule names it and marks it `internal`, and ingest leaves it out of
every report. **What an internal rule matches is gone for good.** Nothing of it is
stored, so a rule wider than its author meant cannot be undone, and the
checks below are there to make that hard to do by mistake.

**A rule.** A name the operator chooses (1 to 48 lower case letters, digits
and dashes, unique on the site), an action, and exactly one of four matchers.
The original three public matchers and their internal behavior follow.
The backend-only matcher and kind actions are below (`#255`). At most 50 rules a site. They are the site setting
`traffic_rules` (`packages/core/src/site.ts`), set with `PATCH
/v1/sites/{id}` and with `traffic.rules` in the config file, and read with
the site and with `GET /v1/sites/{id}/traffic-rules`. The one schema refuses
each case below, so the API, the CLI and `validate` refuse the same rules.

- **`user_agent`**, a token of 3 to 128 printable ASCII characters. It is
  matched by the matcher of the declared bots, which lives in
  `packages/core/src/user-agent.ts` so the schema and ingest share it: plain
  text compared in ASCII lower case on word boundaries in the first 512
  characters, with no regular expression. `my-pinger` matches
  `My-Pinger/1.0` and not `xmy-pingers`. **A token that a browser of the
  project's list holds, in any version, is refused** (review of `#114`), such
  as `Mozilla`, `5.0`, `AppleWebKit` or `Chrome`, which hid 42, 42, 38 and
  21 of the 42 browsers the list held then. Every run of digits is folded on
  both sides before the comparison (recheck of `#114`), so `Chrome/141.0.0.0`,
  `rv:145.0`, `iPhone OS 17_6` and `Windows NT 6.1` are refused because the
  list holds the same shapes with other numbers, and `acme-monitor/2.1` is
  still taken. The list is runtime data in
  `packages/core/src/browser-user-agents.ts`, the same one the tests of `#57`
  and of this issue run. It holds current browsers and in-app browsers in the form
  they send in late 2026, with versions that are examples and assumptions,
  and since the recheck ChromeOS, a Linux distribution's Firefox, Chromium
  and the Xbox's Edge. Playwright's headless Chromium is on the list, so
  `HeadlessChrome` is refused too, because such a rule would also label
  strangers' headless scrapers as the site's own traffic. For the site's own
  end-to-end tests, use the marker or a suffix of the team's own on the user
  agent, and the refusal's sentence says so. **This is a guard against the
  obvious mistake, not a promise.** A browser or a platform the list lacks is not covered. The
  share below, and the `doctor` check of `#273`, are what catch the rest.
- **`address`**, one IPv4 or IPv6 address or a CIDR range, read by
  `parseProxyEntry` as the trusted proxies are (`#37`), and stored in its one
  spelling. **A range wider than /8 for IPv4 or /16 for IPv6 is refused**
  (review of `#114`). Refusing only `/0` let two halves (`0.0.0.0/1` and
  `128.0.0.0/1`) cover everything. /8 still takes `10.0.0.0/8`, the widest
  private range of IPv4, and /16 still takes any block an operator holds.
  The numbers are this project's choice, not a measured bound. It is
  compared with `node:net`'s `BlockList` against the client address that
  `clientAddress` gives ingest, after `METRICS_TRUSTED_PROXIES`. A forwarded
  address from a peer that is not a trusted proxy is never read, so a
  stranger cannot write themselves into an office range. **A private range
  can hide the whole site.** On an install whose proxy is not named in
  `METRICS_TRUSTED_PROXIES`, every request has the proxy's or the Docker
  gateway's address (see "The client address"), so a rule on `10.0.0.0/8`
  or `192.168.0.0/16` marks every visit. Nothing refuses that, because the
  same range is right once the proxy is named. The `traffic_rules` check of
  `doctor` (`#273`) fails a site with an address rule that shares an address
  with a private, loopback, link-local, carrier NAT or unique-local range
  while the server trusts no proxy. It learns that from `trusts_proxies` on
  `GET /v1/sites/{id}/traffic-rules`, true when the server process that
  answered names at least one entry in `METRICS_TRUSTED_PROXIES`. The field is
  one bit about the install's network. It never holds an address or how many
  entries there are, and whoever may read the route may read it, a key with
  `read` restricted to the site included, because it says nothing about
  another site. The ranges are `SHARED_ADDRESS_RANGES` in
  `packages/core/src/address.ts`, the list the ingest limits read too. The
  check passes such a rule once the site's stored browser events, today and
  over two days, outnumber what the rule counted while the rules together
  take less than half of the site, which is how a site reached
  directly on a private network clears it. Reported page requests are no
  evidence, because they carry each visitor's own address, so the route
  answers `stored_browser_events` beside `stored_events` for it. The same check warns, and does not
  fail, for a rule, or the rules together, that took more than half of the
  site's events today or over the last two UTC days. See `docs/doctor.md`.
- **`marker`**, 1 to 64 letters, digits, dashes and underscores, compared
  exactly with the `marker` that the tracker sends from its tag's
  `data-marker` or the module's `marker` option. A marker that no rule holds
  changes nothing, whatever its shape, so a wrong tag never makes an event
  invalid.

**What a marker is.** A marker is a fixed attribute of the tag, and every
visitor of every page that carries the tag sends it, with every page view,
custom event and identify and with the question of `ids()`. It is not read
from the address of the page or from storage, and the tracker adds it after
`beforeSend`. On the ids question it travels in the query string, so the
access log of a proxy in front of the server shows it. So it marks pages, not people. It suits pages that only the
team loads, such as the pages of the end-to-end tests. For a staging build it
works only when the staging host is on the production site's list of host
names, because the host check runs first, and then any staging page that
lacks the marker is counted as production traffic. **A marker shipped on
production by a mix-up of environments hides the whole site.** A marker is
public. Anyone who reads the page can read it and send it.

**What a match does.** Ingest checks a browser event, and a page request a
site's server reports (`#89`, "Script-free collection"), against the site's
rules in order, in `acceptEvent`, the one function both paths run (rebase of
`#114` onto `#89`). For a reported request the address and the user agent are
the visitor's, as the site's backend passed them on, never the backend's
own connection, and its marker is the one the backend passes on with
`marker`, the page's own tag's, so any of the three matchers can match it.
The first rule that matches
wins. The event is then not written to `events`, makes no visitor and no
session, spends only the token of its address, and is counted by site, UTC
day and the rule's name in `traffic_rule_counts` (see "Storage"), so it is in
no report and no report statement changed for it. A reported request a rule
matches is answered with the outcome `internal`.

**The order, and why.** After the host name and the excluded path, because
an event for another site, or on a path the site never collects, is not the
site's traffic to count. Before the declared bots, because an operator's
rule on its own monitor is a more exact word than the list. Before the
consent choices, because nothing is stored for a match, which is what the
gate is for, and the missing mark is still counted for the check of
`doctor` (below). Before the tracking plan and the caps on names and keys,
because nothing is stored to hold to the plan and no name may enter the
register for an event that is not stored. Before the site's token, so the
site's own load test or monitor spends none of the budget its visitors need,
and only its address's. And before the visitor and the session, so it makes
neither.

**A page that the script sends and the server reports** (`#89`, rebase of
`#114`). Such a page must end stored once or counted under a rule once, never
both and never neither, in both orders. An address rule and a user agent
rule match both arrivals. A marker rule matches the browser's, and the
report's when the site's backend passes the marker on (`marker` on
`POST /v1/page-requests`, the Node SDK's `marker` option and the CLI's
`--marker`, recheck of `#114`), which it can, because it renders the tag. A
page view a rule matches takes part in the rule of `#89` without making a
session. The resolver keeps a mark of it, by the site and the visitor id
(`pairInternal` in `visitors.ts`). The mark leaves when it matches, at the
first call after it is older than the one-minute window, whatever visitor
that call is about, which on a quiet server can be long after the window,
or a restart. At most 10,000 visitors' marks and 80,000 marks in all are
held, the oldest dropped first, because internal traffic spends only the
tokens of its addresses and the marker and a user agent are public, so a
stranger with many addresses could otherwise grow them. A dropped mark costs
what the limit of 8 below costs, a pair that no longer matches, so its page
is counted under the rule twice or is both counted and stored. A clock that
steps back by more than the window does not pin the marks, because a mark
more than the window away in either direction is swept.

| Rule | First arrival | Second arrival | The page ends |
|---|---|---|---|
| address or user agent, either order | counted under the rule | `duplicate_page_view` | counted under the rule once |
| marker passed on by the backend, either order | counted under the rule | `duplicate_page_view` | counted under the rule once |
| marker on the browser only, the browser first | counted under the rule | the report, `duplicate_page_view` | counted under the rule once |
| marker on the browser only, the report first | stored as the server's report | the marked browser's, `duplicate_marked_page_view` (`#289`), not counted and no flip | stored once, a visit |

**On a site that reports page requests, a marker rule works only when the
backend passes the marker on too.** The report usually arrives first, and
without the marker it is stored as a visit and the marked page view is its
duplicate, so the rule's count stays near zero and the team's pages show as
visits. Since `#289` ingest counts exactly that drop under its own reason,
`duplicate_marked_page_view`, in place of `duplicate_page_view`. It is a
browser page view, whose marker a marker rule of the site holds, that
`pairInternal` found to be the duplicate of a page stored in the visitor's
open session (it answers `stored` for that, and `second` for a page a rule
counted already). A marked report of a page the script stored without the
marker, the other way round, stays `duplicate_page_view`, and so does a page
view an address or user agent rule matched. No new column and no migration,
because `ingest_drops.reason` takes any word of the fixed list. The count
splits one that was stored already, by site, UTC day and reason, and holds
no marker, address or path. The `marker_rules` check of `doctor` warns on it
(see `docs/doctor.md`). The marker is public, so anyone who loads a page of
the site and then sends a page view of it by hand with the marker, from the
same address and browser within the minute, adds one too, which is why the
check warns and never fails. A pair the resolver never matches (two server
processes, two addresses, a restart, a mark pushed out) is not counted, and
its page is both stored and counted under the rule. So the check passes only
when the site paired at least one page in the window, and is `blind` when it
paired none. A report the full buffer refused leaves no mark (`#343`), so a
marked page view of it is counted under the rule and is not this drop, and
one the database refused alone after the buffer took it (`unstorable`) still
leaves its mark and is.

**Two halves that are two visitors.** The pairing goes by the visitor id.
When the backend passes on an address that differs from the one the script's
request came from, such as IPv4 on one path and IPv6 on the other of a
dual-stack network, or a proxy that is named in `METRICS_TRUSTED_PROXIES` on
one side only, the two halves have two visitor ids and never pair. A rule can
then match one half and the other is stored, so the page ends both counted
and stored, as a pair of `#89` then counts twice. List an office's ranges in
both families. A visitor that sends more than 8 page views from one origin
inside the minute pushes out its oldest marks, as `#89` keeps 8 for a session,
and then the second half of such a page is counted under an address or user
agent rule again, so the count runs high and nothing is stored.

The second arrival is dropped before the site's token, so only its
address's token is given back, and the page spends one address token and no
site token. As for `#89`, nothing is matched for a site that has reported no
page request in this process, so after a restart the first such page can
end both stored and counted. Tested on Postgres for each matcher in each
order (`traffic-pairs.itest.ts`).

**Freshness.** Nothing a rule matched raises the time of the site's latest
event (`site_latest_events`). The site's own traffic is no evidence that
visitors reach the site, and the checks of `doctor` that read freshness must
not be satisfied by it. So a site whose only traffic is its own team's reads
as `never`, and a site that runs both reads as stale when only the team
visits. An event that no rule
matches goes on exactly as before, so a site with no rules behaves as it
did. A test shows that the totals, the time series, four breakdowns, the live
count, the summary of every site, the actors list and each journey of a site
with internal traffic are the same as for the same site without it. A rule
labels. It never refuses a request, and the answer is the same 202. An
operator's rule wins over the declared bot of the same request, so a monitor
the operator named is counted under the operator's rule. A test event (`#38`)
is not judged.

- **An identify** (review of `#114`) is judged the same way, before its
  consent check and its proof. One that a rule matches is counted under the
  rule and does nothing else, so a marked build, the office or a monitor
  never links its own unmarked session, or a colleague's behind the same
  address, to a test user.
- **An ids question** (`GET /api/event`, `#54`) that a rule matches answers
  null and is counted nowhere, since it is no event. The tracker sends the
  marker with it.
- **Consent** (review of `#114`). On a site that requires consent, an event or
  an identify that a rule matches and that lacks the mark of consent is also
  counted as `consent_missing`, the reason the `consent` check of `doctor`
  reads. So a tag without `data-require-consent` is still seen from the
  operator's own setup traffic, which the rule would otherwise hide from the
  check. It is still not stored. The existing reason was kept, not a new one,
  because it says the same thing, that the tag sent without the mark, and
  the check needs no second reason. Global Privacy Control is not noted for
  such traffic.

**The marker is public.** Any sender can opt out with a known internal
marker. A bot marker can label the entire shared session and its earlier
events. People behind one address with the same browser version can share
a session. Never use public markers as proof of identity. An internal rule
still runs before declared bots, including a declared bot sending a marker.
A kind action leaves the declared bot policy in force.

**Reading what a rule did.** `GET /v1/sites/{id}/traffic-rules` (the `read`
scope, a key restricted to another site gets 404) answers a range of UTC days,
the last 30 by default and 366 at most, with the rules in force, each with
its count and its **share**, the counts under names that no rule holds now
(`retired`), the counts by day and rule, and `counter`, the health of the
traffic counter of the process that answered in the shape of the drop
counter's, so "no rule matched" and "the counts could not be written" never
look the same. The share (review of `#114`) is a rule's count over the
`total` of every rule and `stored_events` together, so a rule that takes most
of a site is obvious and is not a healthy large number. `total_share`
(recheck of `#114`) is the same for every rule together, because fifty rules
that each take a little can take a lot. `stored_events` is the site's stored
events of the same days that a rule could have judged, every origin but
`server`, read through `EventStore.countJudgedEvents` as the count over the
site and the time minus the count of server events. Each half is an
index-only scan, where a filter on `origin`, which is in no index, read the
rows themselves, about 29,500 buffers a call for the largest site of 2
million demo events (`judged-count-plan.itest.ts` holds the plan). A rule's
count holds page views, custom events and identifies, and `stored_events`
page views and custom events, so a share reads a little high when internal
traffic signs in. The counts include whatever anyone chose to send with a
public marker or a copied user agent. The CLI has `traffic rules`, which
prints each share and the share of every rule together, and says when one
rule, or the rules together, took more than half of the browser events.

`stored_declared_bots` (`#213`) is the subset of `stored_events` with a
declared bot label, regardless of the current setting. Use this overlap
when combining stored events with the independent declared bot counter.
Rule shares continue to use all stored traffic, including retained rows.

**What a rule costs.** The rules of a site are compiled once and kept by the
site's id with a copy of the rules they came from, and the stored rules are
read through the schema once and kept the same way (review of `#114`). A
request whose rules are the same, field by field, reuses them, and a change
compiles again at once. At most 10,000 sites are kept, the oldest forgotten
first, and each site has its own compiled set, so no site's rules reach
another.

**Kinds and server markers (`#255`).** The first matching rule wins within
the event's own path. The rules are ordered and the two marker namespaces
are separate.

| Matcher | Allowed actions |
| --- | --- |
| `user_agent` or `address` | `internal`, `bot`, `crawler` |
| `marker` on public events and page reports | `internal`, `bot` |
| `server_marker` on authenticated server events | `internal`, `person`, `agent`, `bot`, `crawler` |

For public events a kind action applies only to accepted events. The
declared bot policy, consent, rate limits, tracking plan and caps still
apply. Send the same public marker on a page report and its script.
Only internal rules suppress identities or IDs. A kind rule updates the
open session and all its events in the same transaction, with the session
lock held. The rule matched at acceptance still applies if a buffer retry
takes longer than the 30-minute scoring window. Crawler takes precedence over bot, which takes precedence over
scoring. Neither can replace a protected visit or a backend agent. Later
proof or payment still protects the session. A rule-marked bot has a
reason and no scoring version. A rule edit alone rewrites nothing. An explicit operator override (`#254`)
remains visible until cleared. When cleared, the latest underlying rule
decision or protection applies, including changes while overridden.
The counters, shares and doctor checks of `#114` concern internal browser
traffic. Use a kind filter to count stored traffic.

On `POST /v1/events`, an optional `marker` requires an ingest key even
when no rule matches. It is compared exactly against `server_marker` only,
after checking the site. Each is 1 to 64 ASCII letters, digits, underscores
or dashes. Never copy a value the browser chose. The marker is discarded.
The result labels only that event. Explicit `kind: "agent"` wins over
another kind. An internal match on a new key writes no event, releases the
key in that transaction and increments `refused.internal` in the response
only. A retry of a stored event stays a duplicate. Keeping no internal
rows avoids retaining excluded activity. Mixing backend counts into the
browser counters would distort the shares used by doctor.

New demo sites with server actors use `demo-person`, `demo-agent`,
`demo-bot` and `demo-crawler` rules on server markers. One existing person
event and three extra non-person events exercise them without changing
the default totals. The seed leaves existing sites' rules alone.
`e2e/traffic-kinds.spec.mjs` sends all four kinds and an internal marker
with a site key scoped to ingest, then checks the default and filtered
actor reports.

**A worked example.** An uptime monitor that requests the home page once a
minute and runs the script would add 1,440 page views a day. If it sends
`molted-pinger` in its user agent, this rule counts those requests apart:
`{ "name": "uptime", "action": "internal", "user_agent": "molted-pinger" }`.
What molted-pinger sends as its user agent was not checked for this example,
which is an assumption. Read the user agent your monitor sends from your own
server's access log, and choose a token that only it carries. A monitor that
the declared bots already name, such as UptimeRobot, is counted by `#57`
without a rule.

**What it cannot see.** A visit from an address outside the ranges, or a
browser without the marker, is a visitor as before. A rule cannot tell one
person from another behind a shared address. A token past the first 512
characters of a user agent is not read. A rule cannot reach traffic the
browser path never sees, such as requests that do not run the script.
A backend can mark its own server events separately. Revenue is unaffected.

## Identity

### Ids

| Id | What it is | Lifetime |
|---|---|---|
| `visitor_id`, default mode | A keyed hash of a daily salt, the site, the IP address and the user agent. Computed on the server. Nothing is stored on the device | One day. Yesterday's salt is kept one more day so a session can cross midnight, then deleted |
| `visitor_id`, persistent mode | A random id found with a first-party visitor cookie. Extended opt-in only | Up to the configured cookie lifetime |
| `user_id` | The site's own id for a signed-up account | As long as the account |

### How the default id is made (`#37`)

The visitor id is HMAC-SHA-256 from Node's own `crypto`, keyed with the day's
salt, over the site id, the client address and the user agent. Each of the
three has its length in front, four bytes, so two different triples can never
be the same bytes. The digest is cut to 16 bytes and stored as `bytea`. A
missing user agent counts as the empty string. The site is in the message, so
one person on two sites has two unrelated ids.

The salt is 32 random bytes, one per UTC day, in the table `visitor_salts`.
The first event of a day makes it. The write is an insert that does nothing on
a conflict, followed by a read, so two instances that ask at once end up with
the same salt. Today's and yesterday's salts are kept in memory for the day.
A salt older than yesterday is deleted lazily, at most once a day by each
process, on the first event of the day, whatever `METRICS_JOBS` says, so
deleting a salt never waits on a runner being alive. The `old_salts` job
(`#63`, "Background jobs") also deletes them every hour, for an install that
gets no event. Without its salt an id cannot be recomputed from an address.
A page view that a traffic rule matched on a site that reports page requests
(`#114`) computes the visitor id too, to pair the two halves of a page, so the
first such page view of a day can make the day's salt, though it stores no
event.

### The hash collides, by design

Two people behind the same mobile carrier gateway, office network or
household router, on the same browser version, share one `visitor_id` for
the day. A misconfigured proxy makes everyone share one. The hash is good
enough to count visits. It is not an identity, and nothing may be joined on
it alone across people. The same holds for two people on one machine with one
browser. The id is for counting, in the code comments and here.

### Persistent identity (`#99`)

An Extended site can choose `identity_mode: "persistent"`. Enable the
tracker on a same-origin HTTPS endpoint too. See the [proxy rules and
browser measurements](persistent-identity.md). Privacy always uses the
daily hash. An ordinary tracker, an HTTP or cross-origin endpoint, or a
browser without the page nonce support uses the daily path. Changing
identity mode never reinterprets an old visitor hash as a cookie.

The server issues `__Host-mm_<site key>` with `Secure`, `HttpOnly`,
`SameSite=Lax`, `Path=/` and no Domain. The browser holds a random
32-byte credential. A separate random 16-byte visitor id goes on sessions,
in reports and in the answer to `ids()`. Learning that id gives no access
to the credential. The server never accepts a visitor id as a cookie.
The lifetime runs from issue. `cookie_lifetime` takes `P1D` through
`P365D` or `P1M` through `P13M`. A calendar month ends at the same UTC
time on the corresponding day, clamped to the last day of the month.
The default and maximum are 13 months. A return does not extend it.

The tracker and ingest gates still apply. With `require_consent` true
there is no accepted page before the grant, so the held page starts the
session when released. With the setting unset, a permitted page can
start a separate provisional session. A random page nonce can promote
that same id on `consent(true)` if the page is still known and there is
no valid cookie to resume. No address match can promote a session.
A grant that presents a valid existing cookie resumes that cookie and
leaves any separate provisional history alone. A false site setting
permits issue on the first accepted event. Consent controls count no
event. A respected GPC signal prevents issuance and use.

The server holds at most 10,000 page entries per process. A provisional
entry is usable for 30 minutes. After issue the entry keeps only a
deadline so a page without a working cookie can fall back to daily
counts without minting a new id on every event. A restart, eviction,
different collector or new page can split visits. Send one page's
requests to the same collector. Two simultaneous first pages can get
separate cookies. A browser without an active cookie gets no checkout
ids in this mode.

A reset or withdrawal requests deletion. The tracker stops on withdrawal
and marks the first event after a new grant for a fresh identity. The
collector expires a matching presented cookie even when a rate limit
blocks the database revocation. A blocked revocation can leave a copied
credential usable until expiry. A lost request, a proxy dropping
`Set-Cookie`, another tab or a GPC block can leave a cookie in place
across navigation. The publisher must strip the cookie and expire it
on the HTTPS page response during refusal and when disabling collection,
and restore its consent decision on each page. A 202 does not prove
revocation. A change to mode, lifetime, consent policy or GPC policy
invalidates the entire previous generation. Withdrawal does not delete
events or undo earlier account links.

**Stored fields.** Each `persistent_visitors` row holds the site id for
isolation, the site's policy generation for invalidation, a SHA-256
digest for checking the credential, the visitor id for continuing the
session and the absolute expiry for rejecting replay. The generation is
a private random value in the site's stored settings. The tracker nonce
and raw credential stay out of tables and logs. A completed revocation
removes the row. The hourly `old_salts` job deletes expired credentials
and site deletion cascades. Expiry is enforced even with jobs disabled.

Use a browser identify with a valid account proof and the cookie.
An address-only backend identify can find only a daily session.
Backend page requests also use daily ids. Avoid sending both those
requests and persistent tracker pages for the same visit because the
two identities cannot be deduplicated by matching the network.

### The account is the root

A journey, a funnel and a payment belong to a **user** when one is known.
The visitor hash never joins two users. Built by `#79`, 2026-12-09, as the data
model and one internal function (`linkSession` in
`apps/server/src/identity-links.ts`). The two public ways to call it, from
the site's backend and from the browser with a proof, are `#83`'s.

In the default mode the browser holds no id, and the server tells browsers
apart only by the visitor hash. So "what follows in that browser" can only
mean the rest of the session, and a link never carries into a later session
of the same hash. These are the rules.

1. **A link names one session, one user, the time and the proof** (`backend`
   or `browser_proof`). A session has one user at most.
2. **A link covers its own session.** It covers the events of the session
   before the identify and after it, and nothing outside the session. A
   later session of the same visitor id is anonymous until a new proven
   identify links it, so anonymous sessions from earlier the same day stay
   anonymous, and so do later ones. A site that wants every signed-in session
   in a journey identifies every signed-in request from its backend (see the
   table below).
3. **A different user never changes a link.** An identify for a user other
   than the one a session is linked to leaves that link as it is and ends the
   session. The visitor id now has links to two users, so rule 5 applies at
   once and the next event starts a session with no link. In the default mode
   the new session for the new user is always ended by rule 5 before it holds
   an event, because it has the same visitor id. A shared cookie also triggers rule 5. Reset on sign-out and identify
   the next account on a fresh cookie.
4. **`reset()` ends the session.** The tracker puts `reset: true` on the next
   event it sends. The server ends the visitor's open session there, and that
   event starts a new session with no link. Anyone can send the mark. It ends
   only the session of the sender's own visitor id, so all it can do is split
   sessions. It never joins any.
5. **A visitor id linked to two users is shared.** When an identify for a
   second user comes on a visitor id, the id is marked as shared and its open
   session is ended, so no event that follows lands in a session linked to
   either user. After the mark an identify on that visitor id links nothing,
   and is refused with the reason `shared_visitor` and counted. Fifty user
   ids on one visitor id merge nothing. Its anonymous sessions belong to none
   of the users. The mark is for that visitor id, which lasts one day, so it
   does not carry across midnight (see below).
6. **The actor** of an event is its own `user_id` (a server event, `#73`),
   else the user its session is linked to, else its visitor id. One SQL
   expression in the store gives it (`actorUserSql` in
   `store/pg-identity.ts`), and `EventStore.eventActors` returns it for each
   event. The actors API (`#68`), journeys (`#74`), funnels (`#87`) and revenue (`#18`)
   take the actor from there. The actors list reads the same rule through the
   join of a session's link in the same file (`sessionLinkJoinSql`), which
   takes a link only when it was made before the time the list was taken.
   The journey (`#74`) finds a user's sessions through the links by site and
   user (`userSessionIdsSql`) and a visitor's shared mark through
   `sharedVisitorSql`, both in the same file. Nothing else reads the link
   tables, and the import boundary test holds that.

**What this cannot see.** In the default mode a link covers every event of
its session from anyone with the same hash, before the identify and after
it, and a session has no maximum length, only the 30 minute gap. Two people
behind one network on the same browser version share the hash. When the
first signs in as A at 10:00 and the second browses until 17:00 with no gap
over 30 minutes, every page of the second person is A's. This is the limit
of the hash (`#37`), and the rules above stop it from reaching past one
session. Separate cookies distinguish two browsers on the same network.
Two people using one browser can still share a cookie. In the default
mode the shared mark of rule 5 does not carry across midnight either. It is for one visitor id, which lasts until the salt
changes at 00:00 UTC, and the same people get a new id after that.

**Sessions in memory stay in step.** A session found in the table that has a
link is never continued, so a session that rule 3 or 5 ended is not taken up
again after a restart. A session found in the table with no event since the
process started is not continued either, because memory knows nothing of how
it ended (a reset whose marked event was never written, or a link). Each
session open across a restart therefore splits once, and a signed-in one is
linked again by the site's next identify. The ids of sessions ended by a
reset or a link are kept in memory for 30 minutes, at most as many over all
sites as the session cache holds. When memory must forget one, the site with
the most ids forgets its oldest, and no session of that site is continued
from the table for 30 minutes. That site's sessions split then, nothing is
joined, and other sites go on as before. A flood of resets from one sender
can only split sessions of its own site.

An identify is refused with `session_ended` when its session is not the
visitor's open session in memory. That is when it was ended, when a later
session took its place, when it has been idle for more than 30 minutes, and
when memory no longer holds it. An identify runs in the lane of its session's visitor id, and every
event that could continue that session takes the same lane, across midnight
too (an event takes the lanes of today's id and yesterday's). So an identify
and the visitor's events are decided one after the other. A lock on the site
and the visitor id in the database decides two identifies of one visitor id
one after the other.

A proven browser identify on an active cookie also links that site's
earlier unlinked sessions under the same cookie id. It checks the
credential again under lock and refuses a shared visitor. Each new link
gets the same proof, traffic classification protection and late revenue
resolution as the current session. A payment with checkout ids can still
link the named session under `#259`. It cannot pull in other sessions.
Sign-in does not automatically link future sessions.

### `identify` has to be proven

A browser can call anything. If `identify("some-id")` were enough, a
stranger could attach their pages to a customer's journey, and many sites
have guessable ids. So an identify is accepted from two places only:

- **From the site's backend**, with an API key that holds `ingest`. The
  request helper in the Node SDK links the session of an authenticated
  request to the user in one call.
- **From the browser with a proof**, an HMAC of the user id made by the
  site's backend with a per-site identify secret. The Node SDK has the
  function that makes it.

An unsigned browser identify is rejected and counted. Built by `#83`,
2026-12-09. Both paths call `linkSession` of `#79` and answer its outcome.

**The backend path.** `POST /v1/identify` takes the site's public key, the
user id, and the address and the user agent of the browser's request as the
site's backend received them. It needs `ingest` (or the owner's session), and
a key restricted to a site is refused with 403 for another site, as on
`/v1/events`. The key is the proof, so **an `ingest` key can link the open
session of any visitor whose address and user agent it has to any user id,
and can mark a visitor id as shared**. It is as trusted as the site's backend
and is given only to it. The server finds the visitor's open session from the
address and the user agent, for today's visitor id and then yesterday's, in
the visitor's lanes, and counts no event. The address is hashed and dropped as
for an event, and is never stored or logged. The answer is one fixed word in
`outcome`, which is `linked`, `already_linked`, `shared`, `no_session`,
`session_ended`, `session_not_stored`, `shared_visitor` or
`invalid_user_id`. It holds nothing from the request and nothing about any
other user. When the session is not stored yet, this path makes the write
buffer write and tries once more, as `#79` built it. The Node SDK's
`client.identify(request, userId)` reads the address from the socket, or from
a header the site's own proxies set, and the user agent from the request, and
calls the route. The CLI's `identify` calls it too, and reads the address and
the user agent from standard input, never from a flag. Both can send traits
(see "Traits").

**Who may mark an agent (`#250`).** The optional `kind` on an identify or
server event takes only `agent`. Both require an `ingest` key for that site
even when the caller has the owner's session. The CLI's `identify` and
`events send` accept `--kind agent`, and the Node SDK's `identify` options
and `track` event take `kind`. A browser proof only authorizes the link.

In the link transaction, `applyLink` marks a new link or a link already
held by the same user. A conflicting link keeps its kind. If the visitor
becomes shared, only a session newly linked to this user is eligible. A
refused link or missing session marks nothing. The session update locks
the row by site, session and visitor and returns its current time bounds.
A second statement updates its events within those bounds. A flush that
committed while the update waited is visible to that second statement.
A later flush takes the stored kind from the session upsert. Work grows
with this session's events and never with the account's whole history.

**The browser path.** The tracker's `identify(userId, proof)` sends the type
`identify` with the user id and the proof to `POST /api/event`, and nothing
of the page. It goes out only after the page has sent a page view, so a call
made while the page is prerendering, in manual mode or before the script
loaded waits, and the last one goes out once after the page view. It is not
stored as an event, and the endpoint answers 202 with an empty body whatever
happened. The session is the one the request's own address and user agent
find. An identify with no proof, text that is not a proof, a proof that does
not check, an expired one or one ahead of the clock links nothing, looks up
nothing, and is counted in memory by reason (`unsigned`, `bad_proof`,
`expired`, `ahead`, and `no_secret` for a site that has no secret). Text that
is not a proof by its shape is refused before the site's secret is read, so
it costs no read of the database and no decryption. When the session is not
stored yet, this path never makes the buffer write, because anyone can send
it. It waits for the buffer's next regular flush, at most one flush interval
and half a second, and tries once more. Since `#66` each browser identify that
links nothing is counted by its reason (`identify_bad_proof` and the others,
see "Ingest limits"), so a site whose backend signs with a wrong secret sees
it in `sites drops`, and each site and each address on it has a limit on how
often it may send one.

**The proof.** `v1.<seconds>.<digest>`. The digest is an HMAC-SHA-256 keyed
with the site's identify secret, over the fixed text `folkstats identify
proof v1`, the site's public key, the user id and the time in Unix seconds,
each with its length in front as 4 bytes, so two different inputs are never
the same bytes. It is written in base64url without padding. A proof made for
one user id does not check for another, and a proof made with one site's
secret does not check on another site. The time has no leading zero, and the
digest is exactly 43 characters. 43 characters carry 258 bits and a digest is
256, so the last character has 2 bits that decoding ignores, and only the
spelling with those bits zero is a proof. One digest therefore has one
spelling. The server recomputes the digest with every secret the site holds
and compares with `timingSafeEqual` of `node:crypto`, after it refuses a
digest that is not 32 bytes long, because `timingSafeEqual` throws on buffers
of unequal length. Node 26.14.0 has `createHmac` and `timingSafeEqual`,
checked by running them on 2026-12-09. `identifyProof` in `packages/core`
and in the Node SDK make it.

**Replay.** A proof is valid for 10 minutes after the time in it, and refused
when that time is more than 5 minutes ahead of the server's clock. The
tracker sends it seconds after the page view, and the site's backend makes a
new proof each time it renders a signed-in page, so a longer window would buy
nothing. A proof sits in the HTML of every signed-in page, where scripts of
other parties on the page, shared caches, saved pages and HAR files can read
it, and it is bound to nothing about the browser. There is no nonce, because
the server would have to store every proof it saw. So **a proof that leaks
links any number of the holder's own sessions to that user, for as long as
the proof is valid**. It cannot reach a session of anyone else. A replayed
proof that checks also costs one transaction with an advisory lock in the
database each time, `already_linked` included. The limits on rate of the
browser identify (`#66`) bound how often one sender can cause that.

**Rotation.** By default a rotation of the identify secret keeps the
previous secret, sealed the same way, and a proof made with it still checks
for 24 hours after the rotation, so pages already rendered keep working. A
secret that leaked would keep working for those 24 hours too, so a rotation
with `?previous=drop` drops the previous secret at once. Then only the new
secret checks a proof, and a backend that still signs with the old one fails
until it has the new one. A second rotation also replaces the previous
secret. A previous secret whose 24 hours are over is cleared from its row
the first time it is read after that. The secret is made and rotated with
the `manage` scope, so **a `manage` key for a site can sign any user id on
it**. It is the site's administrator, and is given out as one.

**No open session.** When the visitor has no open session, nothing is linked
and the answer is `no_session`. A backend that identifies on the request
that renders the first page of a visit, before the browser has sent
anything, gets that answer. Identify on later requests, or from the page,
where the tracker sends the identify after its page view.

### Traits (`#178`)

An identify can carry `traits`, facts about the account such as its plan or
its number of seats, so a journey shows who the person is and not only an id.
Both paths take them, `POST /v1/identify` and the browser identify on
`POST /api/event`. They are a flat object of at most 20 entries, keys up to
64 characters, and values that are a string up to 200 characters, a number or
a boolean. Traits that break those rules, or hold a NUL or an unpaired
surrogate, refuse the whole identify like a bad property refuses an event.

**The site names the keys.** A site stores nothing by default. Its settings
hold `trait_keys`, at most 20 keys of the shape of a property key, each 1 to
64 characters with no control character, and `traits_allow_email`, false by
default. Both are set with `PATCH /v1/sites/{id}`, `sites update`
(`--trait-name`, `--clear-trait-names`, `--traits-allow-email`) or the
`settings` of a site in `metrics.config.json`. A trait whose key is not on
the list is dropped and counted as `trait_not_allowed`. This includes the
reserved key `__proto__` (`#242`). Both paths check the original JSON for this
key and count it once when judging traits, even though the schema skips it.
The backend includes that drop in its response. Then a string value
that holds an email address anywhere (text, an `@`, then a dot with text on
both sides, the same test whatever else surrounds it, read in NFKC so that
fullwidth forms such as `＠` count) is dropped and counted as `trait_email`,
unless the site allows email. `__proto__` is refused as a key of the list,
because the parser cannot retain it. A dropped trait never drops
the identify. `POST /v1/identify` answers `traits` with the count stored and
the counts dropped for each reason, and never a key or a value. The answer
has no `traits` when the request had none.

**Visibility and removal (`#221`).** The journey reads the traits through the site's
settings as they are when it is read. Taking a key off the list stops new
values and hides the stored ones, and turning `traits_allow_email` off hides
a stored value that holds an email address. They stay stored, come back if
the setting changes back, and go with the site unless explicitly pruned.

`POST /v1/sites/{id}/traits/prune` requires `manage` for the Extended site
and a body of `{"confirm":true}`. The command
`sites prune-traits <site-uuid> --confirm` makes the same request.
In one transaction, the store locks the site's current policy, walks
the site's primary key in batches of 500, and deletes only rows with
a disallowed key or an email value the current policy hides. It uses
the journey's NFKC email check. The response gives the number removed.
Changing settings and applying config remain separate from deletion.
The pass can delay trait writes and settings changes for that site.
Writers check the policy again under a shared lock before inserting
so an earlier identify cannot restore disallowed traits after cleanup.

**Who may write which trait.** The backend path stores its traits whatever
the outcome of the link, except `invalid_user_id`, because the key is the
proof of the user. The browser path stores its traits only when the proof
checked and the identify linked its session or found it linked
(`linked`, `already_linked`), so a visitor writes the traits of no one but
the user they proved. A visitor can still write any value under an allowed
key for that user. So each trait carries its source, `backend` or `browser`,
and a value from the browser never replaces one from the backend. A value
from the backend replaces either. Between two values of one source the later
`updated_at` wins, so a write that arrives late rolls nothing back. The
latest value of each key is kept, and nothing of the history.

**Stored as text.** Every value is stored as text, a number or a boolean as
JavaScript writes it, and shown as text. The journey answers it as it was
stored, markup included. A trait never reaches an event, a session, a funnel
or a report. The timeline page (`#80`) shows a user's traits as text, and says
which ones the browser sent.

**Sites are walls.** A trait is stored for a site and a user id together. The
same user id on two sites has two sets of traits that never meet, and the
journey reads only those of its own site.

### What each mode can and cannot see

Consider an Extended site with a first visit on day 1 from a blog post,
a proven sign-up on day 5 and an account payment on day 12. The example
assumes all three dates fall within the site's attribution window.

| Mode | Day 1 visit | Day 5 sign-up | Day 12 purchase |
|---|---|---|---|
| Default | Counted. Cannot be joined to the later days | Joined to the account | Joined to the account. First touch is the day 5 session's source |
| Default, with the backend identifying every signed-in request | Same as above | Joined | Joined, with every signed-in session in the journey |
| Persistent, same active cookie throughout | The blog post can receive first-touch credit after sign-up | Browser proof links this and earlier unlinked sessions | Account payment joins the user. Identify the purchase session again to include its pages |

### Consent and the law

The site owner decides when to request consent. Cookieless collection
alone does not establish whether consent is required. Review the current
rules for your site and audience before enabling any collection.

- **The operator must choose.** `require_consent` is a required field in the
  config file with no default (`#82`). `validate` and `apply` refuse a file
  without it with one sentence, and `setup` lists it as a decision for a
  person. It is stored as the site setting `require_consent`, which is null
  for a site whose operator has not chosen, and `doctor` fails its `consent`
  check until someone does (`#93`). The tool does not tell an operator which
  answer is right for their site.
- **Consent gating is part of the tracker** (`#93`, built 2026-12-10). With
  `data-require-consent` on its tag, the script sends nothing until the site
  calls `consent(true)`, and the server of a site whose `require_consent` is
  true drops what arrives without the mark of consent. This applies to every
  identity mode, including persistent mode (`#99`). The script does not remember the decision, so the site's consent
  tool calls `consent` on every page load. The mark is a claim from the
  browser. It catches a snippet that does not wait, and does not stop a
  request written by hand. Global Privacy Control counts as a refusal, in
  the script and at the server, unless the site turns that off. See
  "Consent in the script" and "Consent at ingest".
- **Individual requests (`#104`).** On Extended sites the owner or a
  managing key can exclude an account ID or active persistent visitor
  from future collection. Deletion is a separate action. See the
  [operator procedure](operations.md#individual-requests-104).
- **The words are fixed.** The README and the docs may say that the default
  mode sets no cookies and stores nothing on the device, and that whether a
  banner is needed depends on the country and the configuration. They never
  say "anonymous", "compliant" or "no consent needed" about a mode that can
  follow one visitor.

`docs/privacy.md` turns this into a page for operators, with a quote and a
date for every legal point.

#### Individual requests (`#104`)

The two confirmed actions take the same site, type and actor as the
journey read. Accounts own proven sessions across dates, their server
events and traits. Visitors own only unlinked sessions. Matching a
visitor ID never selects an account, even on a shared device. IDs in
cookieless mode rotate daily, so only account exclusion is available
there. There is no person list in repository config.

The action first settles the local queue. A database write lock on
`actor_blocks` serializes actions against ingest transactions. Deletion
uses the retention pass's write locks and accounting cleanup. Older
queued snapshots for a retired session cannot recreate it. Concurrent
collectors can receive new data until stopped. Drain them for a cutover.
The action records `actor_audit` in the same commit, with site, time,
action, actor type and the managing key ID or null for the sole owner.
It holds no target, target digest, operator name or credential.

`actor_blocks` holds site-scoped negative matches. User IDs use
HMAC-SHA-256 under a purpose-separated key derived from
`METRICS_ENCRYPTION_KEY`, with site and type in the input. A site
verifier detects a different key. Random session IDs are hashed with
the site to reject replay. User exclusions and retired session digests
have no automatic expiry. Persistent visitor and credential matches
use the random visitor ID with site and the credential digest with its
generation, respectively, hashed again. They expire at the original
cookie deadline and the hourly credential job removes expired matches.
The negative cookie lookup remains possible after deletion or retention
removes the positive identity. Updating the policy generation or losing
the cookie ends recognition. These tables need backup access controls.

Excluded server events earn no idempotency key. Identifies cannot add
links or traits. Buffered writes recheck retired sessions and visitor
matches. The `actor_excluded` drop reason counts refusals. Money remains
for accounting and the existing unlinked flag prevents restoring the
association on repeat delivery. An objection alone leaves earlier
history in reports. Aggregate counters and site freshness remain.

## Sessions and sources

A session is a run of events from one visitor with no gap longer than 30
minutes. The session row is created and updated at ingest: entry page, exit
page, counts, duration, device, and the **source**.

**The opening device (`#50`, migration 0044).** On a new session the server
parses the browser's user agent, or the one the backend reported with the
page request. Later events cannot change these values. Older sessions have
unknown families and null versions. Server events without sessions have no
device. A forged, frozen or reduced agent can give an inaccurate label.
These labels do not identify a device.

| Field | What the session stores |
|---|---|
| `device` | `desktop`, `mobile`, `tablet` or `unknown` |
| `browser` | Chrome, Edge, Firefox, Opera, Safari, Samsung Internet or `unknown` |
| `os` | Android, Chrome OS, iOS, Linux, macOS, Windows or `unknown` |
| `browser_major`, `os_major` | First reported version component, 1 to 999, otherwise null. Windows reports its NT version. No version is inferred from a marketing name. |

**Collect less.** Only those labels and major numbers enter the session
buffer. The parser sees no client hints. It receives no string over 2,048
characters or containing a control character. No model, build, minor
version, arbitrary parser label, raw user agent or parse error is kept.
The parser runs separately from bot classification and the visitor hash.

Checked on 2026-12-12 against the npm registry and tagged code.
[Bowser 2.15.1](https://www.npmjs.com/package/bowser/v/2.15.1)
([source](https://github.com/bowser-js/bowser/tree/v2.15.1)) is MIT,
364,560 bytes unpacked, with no runtime dependencies. Its optional
second argument for hints is omitted.
[UAParser.js 2.0.11](https://www.npmjs.com/package/ua-parser-js/v/2.0.11)
([source](https://github.com/faisalman/ua-parser-js/tree/2.0.11)) supports
hints too, is AGPL-3.0-or-later and occupies 1,327,732 bytes unpacked before
three dependencies. Bowser gives us the needed families with a smaller,
permissively licensed server dependency.

**The opening country (`#53`, migration 0045).** Country answers where
visits come from. At session start the resolver looks up the same
normalized client address used in the daily visitor hash. On the browser
path only trusted proxies may supply it. On a backend page request the
site reports it. An IPv4-mapped IPv6 address uses its IPv4 entry. No
request looks up an address on the network or reads a file.

**Collect less.** Only `sessions.country` enters storage. Known results
are two uppercase letters (including XK). A database miss, ZZ, private
or reserved address gives `unknown`. Null means no lookup, including old
sessions. A server event without a session also has no country. Later
events, server restarts and database replacements leave an existing
session unchanged. No raw address, city, coordinates, network, postcode or
client hints are stored. Country estimates the network's location, which
may be a VPN, proxy or mobile carrier. Accuracy for visitors is unmeasured.

**The file.** The server takes an optional absolute `METRICS_COUNTRY_FILE`
path to an uncompressed `dbip-country-lite-YYYY-MM.csv`. It reads once
before listening. Check the published checksum before use. The name
supplies the month, not a proof of provenance. Replace the file and
restart each server monthly. The loader accepts the provider's plain
three columns, IPv4 then IPv6 in ascending nonoverlapping ranges, both
endpoints inclusive. It refuses missing families, invalid codes,
malformed rows and future months. A configured file that cannot be used
stops startup with a fixed message. A file can hold at most 96 MiB,
1,500,000 rows and 112 characters per row. The server reads 64 KiB chunks
and binary searches pages with 10 bytes per IPv4 and 34 per IPv6 range,
rounded up to pages of 16,384 ranges for each family.

**Attribution.** [IP Geolocation by DB-IP](https://db-ip.com). The
[Country Lite file](https://db-ip.com/db/download/ip-to-country-lite)
uses [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The
loader converts ranges to a binary index and treats ZZ as unknown.
Every web page displaying or using a result needs the DB-IP link.
The file is neither bundled nor downloaded by the server.
Checked 2026-12-12 against the [CSV specification](https://db-ip.com/db/format/ip-to-country-lite/csv.html),
[IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml)
and [IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml)
special ranges. We conservatively exclude special networks and IPv6
outside [2000::/3](https://www.iana.org/assignments/ipv6-unicast-address-assignments/ipv6-unicast-address-assignments.xhtml).

**Session boundaries (`#37`).** A gap of exactly 30 minutes continues the session,
and 31 minutes starts a new one. The entry and exit page are the path of the
event's cleaned address, with no origin, no query and no fragment, cut at 512
characters and always written as a bound value. A custom event that has no
address changes neither page. The first event with an address sets the entry
page and the latest sets the exit page. The duration is the last activity
minus the start, in whole seconds. A bounce is a session with exactly one page
view and no custom event.

- **Across midnight.** When today's id has no open session, the id is computed
  again with yesterday's salt. An open session under that id is continued, and
  the event carries that session's visitor id. So a session that began at
  23:50 stays one session, under the id it began with, for as long as no gap
  passes 30 minutes. Yesterday's salt is then used for the rest of that
  session. A salt is deleted by the first event of the second day after its
  own, and a session cannot outlive that, because an id computed without it is
  another id.
- **The cache and one process.** Open sessions live in memory, keyed by site
  and visitor id, bounded at 50,000 sessions. A session idle for more than 30
  minutes is dropped from memory, and so is the oldest when the bound is
  reached. A session that is not in memory is looked for in the table. One
  that had no event since the process started is not continued (`#79`),
  because memory knows nothing of how it ended, so each session open across
  a restart splits once. **This is correct for one server process only.** Two
  instances would each hold their own view of an open session, and one
  visitor's events could split into two sessions. Run one instance, or send
  one visitor always to the same instance. A session can also be counted a
  little short if it was dropped from memory before its last events were
  written, which needs the table to be a second behind.
- **Written with the batch.** The state of the session after each event goes
  with the event into the write buffer, and a flush writes the events and the
  sessions they touch in one transaction. A session several events touch is
  written once, with its last state. The values are absolute, so a retry
  writes the same row. A flush that fails keeps the session changes with the
  events, and the shutdown drain writes them. `events.visitor_id` and
  `events.session_id` are null for a row written before migration `0005`.
- **Only what the buffer took (`#343`).** The resolver builds the session as
  the event would leave it, hands the event and that state to the buffer,
  and keeps the state in memory, with the page's mark of `#89`, only when the
  buffer took it. The buffer's check for room and its append are one
  synchronous step, and the visitor's lane holds the visitor's next event,
  identity link or identify until the change is made. So an event the full
  buffer refused is in no session's page views, events, bounce, duration,
  entry or exit page, and when it was the first of a visit no session is made
  for it, and the next stored event starts the session, with its own time, page
  and source. So a visit whose landing page the full buffer refused is
  credited to the source of its first stored page, which is often Direct
  (`#359` asks whether to carry the refused page's source). Before `#343` the session counted it, and the next stored event
  of the session carried that count, so views per session and the average
  duration were too high, the bounce rate too low, and a visit whose landing
  page was refused kept that page and its source with no row behind them. A
  reset mark (`#79`) on a refused event has ended the open session all the
  same, which splits a visit and counts nothing twice. The limit is an event
  the database refuses alone after the buffer took it (`unstorable`, see
  "Storage"). Its session has counted it and keeps what it changed. In the
  middle of a visit the row counts one more page view or event than it has
  rows. As the first event of a visit it also gives the row its entry page,
  landing page, source and start time, because the store keeps the earliest
  start, which is the whole of the fault above. As the last event the row is
  right, because no stored event carries the state that counted it. Each
  such event adds one more, and each is counted once for the site as
  `unstorable`. The `doctor` check of the session invariants (`#185`) compares a
  session's span and visitor with its events and not its counts, so it does
  not see either case.

**Built by `#43`: the source.** The source is classified once, when the session
starts, from the first event's referrer and allowed parameters. The rules are a
data file with tests (`apps/server/src/sources/rules.ts`), and the classifier
is one pure function (`classify.ts`).

The channels, and the names they are stored under, are `direct`, `search`,
`social`, `ai_assistant`, `email`, `paid` and `referral`. The list is written
once, in `sources/channels.ts`, and a check in the table holds the same seven.

**The order of the rules.** The first that applies decides.

1. A click id on the landing address, or a paid `utm_medium` (`cpc`, `ppc`,
   `paid`, `paidsearch`, `paid_search`, `paid-search`, `paidsocial`,
   `paid_social`, `paid-social`, `display`, `cpm`, `affiliate`), gives Paid.
2. A `utm_medium` that names Email (`email`, `e-mail`, `newsletter`) gives
   Email. One that names Social (`social`, `social-network`, `sm`) gives
   Social.
3. An AI assistant gives AI assistant, read from the referrer's host first
   and then from `utm_source`.
3a. A marker that a vendor documents for its own AI feature gives AI
   assistant, when the referrer is that vendor's own search host. Today that
   is `googsrc=ai-uk` with a Google search referrer, and the source is
   `Google`. It comes before rule 4, or the Google referrer would make the
   session Search.
4. A search, social or webmail host gives Search, Social or Email.
5. A referrer on one of the site's own host names, or a subdomain of one, is
   not a referral. The event counts as if it had no referrer, and the rules
   go on at rule 7. A site that lists `www.example.com` owns `example.com`
   itself as well, but not its other subdomains. Only the event's own site's
   host names count.
6. Any other referrer gives Referral, and the host is the source.
7. A `utm_source` and nothing else gives Referral, and the value is the
   source.
8. Nothing at all gives Direct.

Rules 1 and 2 name the source from `utm_source` when there is one, then from
the rules' name for the referrer's host, then from the host. A medium that is
in no list, `organic` included, does not decide the channel. Only the allowed
parameters from `#32` are read. `ref` and `source` are stored on events and do
not classify.

**Privacy (`#447`).** After consent checks, the browser and reported-page
paths use the same cleaned click presence and recognized campaign or AI
signals in memory. Only the fixed channel from these signals is kept.
The display name comes independently from a fixed host rule after the
collector clears the parameters and click flag. An unmatched referral
host and all campaign values are discarded. Rule 7 alone cannot create a
Privacy referral. Older sessions retain the original classification.

**Hosts.** A rule matches a host and its subdomains, by whole labels, so
`notgoogle.com` and `google.com.evil.example` do not match `google.com`. Of
all the rules a host matches, the one with the most labels wins, so
`gemini.google.com` is an AI assistant, `mail.google.com` is Email and
`www.google.com` is Search. An entry written `google.*` stands for Google's
country domains, by shape. It matches `google.com`, `google.de`,
`google.co.uk` and `google.com.br` and nothing longer. It does not check that
the country domain exists, and a referrer is written by the visitor's
browser, so a label is a claim and not a proof. A value from a visitor is
compared as lower case text for equality or as whole labels, and is never a
pattern.

**What the AI assistant channel cannot see.** A large share of clicks from an
assistant carry no referrer and no parameter, and look like direct visits.
The apps and links with `noreferrer` send none. So the count is a floor. Only
`utm_source` values and referrer hosts that were found are recognised, each
with its source and the date it was read in the rules file's header. Google's AI Overviews and
AI Mode arrive from the same Google host as an ordinary search, and Bing's AI
answers arrive as `bing.com`, so both count as Search. For users in the United
Kingdom Google adds `googsrc=ai-uk` to those links (read on 2026-12-07 at
Google's page on identifying Search traffic), and rule 3a labels them AI
assistant with the source `Google`. The label covers clicks from Google's AI
features by users in the United Kingdom only, so it is a floor. Rule 3a also
needs a Google search host as the referrer. A shared or copied link keeps
its parameters, and a parameter is not proof of where the click happened. Google says
the referrer can be blank, and a click with the marker and no referrer stays
Direct, which keeps the count a floor and never an overcount. Grok inside X arrives as
`x.com` and counts as Social. A shared link keeps its parameters, so a
`utm_source` that names an assistant does not prove the click happened there.

**What is stored on a session** (migration `0007`, nullable for a session that
started before it): `channel`, `source` (a name from the rules, or the
referrer's host or the `utm_source` as text, null for Direct),
`referrer_host` (the host only, never a path or a query, and not the referrer
of a later event), the five `utm_` values (at most 100 characters each),
`landing_page` (at most 512) and `rules_version`. The table checks the seven
channel names and the caps.

**Set once.** The label comes from the session's first event and is written
with the session row. A later event, a session found again in the table after
a restart, and a session that crosses midnight never change it. So a session
that starts as Direct stays Direct when a later event has a referrer. The
landing page is the path of that first event. If the first event is a custom
event with no address, the landing page stays null for the whole session,
although the entry page is filled in by the first page view.

The rules carry a version, stored on every session they label, and a test
fails when the rules change and the version does not. Rule 3a took the version
to 2. A session stored under version 1 keeps its label, so a United Kingdom
click from Google's AI features stored before it counts as Search, and the
new label starts with the sessions that begin after the upgrade. Labels are stored at
event time. A later change to the rules does not rewrite history unless
someone runs an explicit recompute (`#111`).

## Revenue

### The revenue event

Provider-neutral, one row per money movement:

```
provider, provider_object_id (unique: the invoice, the payment or the refund)
type: payment | renewal | refund | refund_reversed | dispute | dispute_reversed
occurred_at, amount_minor (excluding tax), currency
amount_with_tax_minor?, amount_scaled, amount_estimated (#265)
settled_amount_minor?, settled_currency?, livemode
customer_ref, subscription_ref, product_ref
actor: user_id?, visitor_id?, session_id?
attribution snapshot: first touch and last touch (channel, source, campaign, landing page)
attribution state: attributed | before_install | no_web_session | unattributed
```

Rows are unique on the provider's money object, not on the webhook event,
so a replay or a second event about the same invoice cannot count twice.
Live and test money are stored apart. Reports show live money unless
switched.

`POST /v1/revenue` and the Node SDK accept this shape directly, so any
provider or a hand-rolled billing system can report money. Writing revenue
needs its own key scope. An ingest key cannot do it. Stripe is the first
adapter.

**What `#14` built.** Migration `0020` adds `revenue_events` and `customers`.
The migration lists every stored field and why it is stored.

- What is posted is stored. That is the provider, the provider's object
  id, the type, `payment_object_id` for a refund, a dispute or a reversal,
  `occurred_at`, `amount_minor`, `currency`, the settled amount and currency
  (both or neither), `livemode`, the three refs and the account's `user_id`. The
  server adds `received_at`. The attribution snapshot, its state and the
  checkout session of explicit ids were added by `#18` (migration `0023`, see
  "Joining money to an account").
- The body schema is `revenueEventSchema` in `packages/core/src/revenue.ts`,
  shared by the route, the CLI (`revenue send`) and the SDK's test. It is
  strict, so an unknown key is refused and a misspelt money field is never
  dropped. A ref is 1 to 255 letters, digits and `-_.:`, so it can carry no
  markup. The 255 is an assumption, not checked against any provider.
- Amounts are whole numbers from 0 up to the largest whole number JSON
  carries exactly (2^53 - 1), never negative, and the table holds the same
  bound. The type gives the direction. A refund of 500 cents is 500.
- `occurred_at` is from 2000-01-01T00:00:00Z up to five minutes ahead of the
  server's clock (`REVENUE_TIME_AHEAD_MS`, the same allowance as an identify
  proof). Any other time is refused with 400 and names the field only. A
  server event's time is replaced by the server's instead (`#73`), but the
  time of money is not guessed. The table holds the floor too, and so does
  `customers.first_seen_at`, so a wrong time cannot pull a customer's first
  time down for good.
- A row is unique on the site, the provider, `livemode`, the object id and
  the kind of movement (`movement`, made by the database from the type),
  where a payment and a renewal are one kind. A refund or dispute and its
  reversal are two movements of one object, so both rows are kept.
- **A repeat may add what the stored row lacks, and never changes what it
  holds** (review of `#14`, `decideRepeat` in `store/revenue-store.ts`). A
  repeat is a second event about a stored object and movement.
  - The type, the amount, the currency and the payment must be the same, or
    it is 409 `conflict`. So one invoice sent as a payment and later as a
    renewal is a 409, because the server does not guess which type is right,
    and a sender gives one invoice one type every time.
  - The settled amount and currency are one pair. A row with no pair takes
    the repeat's, and a held pair with another pair in the repeat is 409.
    A provider often knows the settled amount only after the payment.
  - `user_id`, `customer_ref` and `subscription_ref` say who paid and for
    what. Each is filled when the row lacks it, and another value is 409.
  - `product_ref` is filled when the row lacks it. Another value keeps the
    stored one and is no conflict, because an invoice can carry several
    prices and two events may name different ones.
  - `occurred_at` is never changed. The first time stored stays.
  - A repeat that fills a field is answered `updated`, one that adds
    nothing `duplicate`. A `customer_ref` it fills writes the customer as a
    first post does, with the stored row's time. A duplicate and a 409 write
    nothing, not even the customer's first time, because the transaction is
    rolled back. The stored row is locked while a repeat is decided, so
    concurrent repeats fill it once.
- Whether a refund's payment is known is read from the stored rows at read
  time, in the same site, provider and mode, and never stored. So a refund
  that arrives first is flagged until its payment arrives, and is never
  dropped. `payment_known` means the payment exists. The revenue
  reports check amounts and currency when read (`#204`). A Stripe refund is held until its payment is
  stored in its currency (`#265`). `#18` gives a refund its payment's snapshot.
- A `customers` row is written with the first event that names a customer,
  in the same transaction, and keeps the earliest time of its money.
- `RevenueStore.list` reads one site's rows in one mode, live unless test is
  asked for. The rows route of `#310` lists them. The revenue reports of `#65` sum them (see
  "Reports and reconciliation").
- A site key that names no site, or an archived site, is 404. A key
  restricted to one site is 403 for any other site key.
- A revenue event comes from the site's backend, like a server event, so the
  consent gate of `#93` does not check it.

### Joining money to an account

1. **Mapped user id.** The site already puts its own account id on the
   checkout, in `client_reference_id`, in the checkout's metadata, or in
   the subscription's metadata (`#264`). The site's `stripe` setting says
   where (`#36`). Customer metadata is not offered, because no event the
   adapter maps carries it. A product with accounts needs no change to its
   checkout code.
2. **Explicit ids.** The site put `mm_visitor_id` and `mm_session_id` into
   the checkout's metadata. The Node SDK returns them from the incoming
   request, and the browser can get them from `ids()`. This is the path for
   a purchase with no account.
3. **Both.** The money can be attributed through the account and its
   sessions. Live money can also link a recent checkout session to the
   paying account. A signed webhook does not prove that the payer owns
   the session. See the accepted risk in "The ids of a page" (`#259`).
4. **Neither resolves.** The money is stored with a named state.

The first time a customer pays, the user's first touch and last touch are
copied onto a `customers` row. Renewals, upgrades and refunds find the
customer by the provider's customer id and inherit that snapshot. They do
not depend on metadata surviving inside the provider.

**What `#18` built** (2026-12-10, migration `0023`). Money is resolved in the
transaction that stores it, in `store/pg-revenue-store.ts`, and the reads of
sessions are in `store/pg-attribution.ts`, the only file outside the event
store that names the sessions table, through `pg-identity.ts` for the links.

- **The explicit ids** are `visitor_id` (32 lower case hex characters) and
  `session_id` (a lower case UUID) on `POST /v1/revenue`, both or neither.
  They count when they name a stored session of the site under that
  visitor id whose visitor id is not marked as shared, however old the
  session is. The pair names a session but does not establish who paid.
  Ids that do not count are ignored and the money is stored all the same.
  The session id is stored on the row (`session_id`) and the visitor id is not. A page gets
  the ids from `ids()` and the backend reads them with the Node SDK's
  `checkoutIds` (`#54`, see "The ids of a page"). A `revenue` key
  authenticates the backend and a webhook signature authenticates a Stripe
  delivery (`#29`, `#36`). Neither proves that the checkout ids belong to the
  payer. Both paths use the same linking rules (`#259`).
- **The basis.** A row is resolved once, by the first rule that applies,
  which is stored as `attribution_basis`. (1) A refund, a dispute or a
  reversal whose payment is stored and resolved copies the payment's
  snapshot (`payment`). (2) Money of a customer that holds a snapshot copies
  it (`customer`), when the money the snapshot was taken from moved no
  later than this money. (3) A payment or a renewal with `user_id` resolves through
  the sessions linked to that user, and the checkout session when it is not
  linked to another user (`user`). For live money only, the checkout
  session is then linked to the user with the proof `backend`, after the
  write and never for a 409, through `linkStoredSession` in
  `identity-links.ts`. It links a stored session that memory may no longer
  hold open, through the same store function as an identify, and when the
  link marks the visitor id as shared it ends the visitor's open session in
  memory whatever its id (rule 5). Test money never writes a link or a
  shared mark, and so does a session that started before the lookback
  window, measured back from when the server received the money and never
  from `occurred_at`, which the sender chooses. So a `revenue` key, like an
  `ingest` key, can link a session to a user and mark a visitor id as
  shared, but only for a recent session whose two ids it holds. (4)
  A payment or a renewal with only the checkout session resolves through
  the session's linked user when it has one (`user`), else through that one
  session and nothing else (`session`). The visitor hash never joins a
  payment to another session of the same id. (5) Otherwise the row is
  `unattributed` with no basis.
- **Fixed once resolved.** A row with a basis is never resolved again here,
  so a renewal, an upgrade and a refund do not resolve again, and a change
  to the source rules or a recompute of the sessions changes nothing stored,
  because the labels are copied. A row with no basis is resolved when a
  repeat fills `user_id`, `customer_ref` or the checkout session, and not
  when a repeat fills anything else. Money that is not attributed is
  resolved again by `#24`, with or without a basis, and what `#24` decided for
  the cases `#18` left to it is under "Money that arrives before its story".
- **What `attribution_lookback_days` limits.** Two things, and nothing
  else. The last touch is chosen among the sessions that started in the
  window before `occurred_at`. A checkout session is linked to a user only
  when it started in the window before the server received the money. It
  does not limit the first touch, and it does not limit which explicit ids
  count for attribution.
- **The touches.** Only the sessions that count, have a label and started
  at or before `occurred_at` are read. The first touch is the earliest, and
  the last touch the latest one whose channel is not Direct among those
  that started inside the site's `attribution_lookback_days` window, else
  the latest Direct one in it, else Direct with no session. Ties are broken
  by the session id. Each touch copies the channel, the source, the
  `utm_campaign` and the landing page, and keeps the session id.
- **The state** is `attributed` when there is a first touch, and one of the
  three kinds of unexplained money of `#24` when there is none (see "Money
  that arrives before its story"). A row stored before `0023` has no state
  until the pass of `#24` gives it one.
- **The customer.** The customer's snapshot is the one of its earliest
  money that resolved by rule 3 or 4, empty or not, and
  `customers.snapshot_occurred_at` holds when that money moved (review of
  `#18`). Money never copies a snapshot taken from money that moved after it,
  because that snapshot's touches could be sessions that started after this
  money. When webhooks or a backfill arrive out of order and a renewal set
  the snapshot first, the first payment stored later resolves from its own
  sessions, and its snapshot takes the customer's place. Rows already
  written never change. A repeat that names the customer on a row resolved
  by rule 3 or 4 offers the row's snapshot to the customer by the same
  rule. The customer row is locked before it is read, so two posts or two
  repeats about one customer at once leave one snapshot. The one that
  commits second copies it when it moved later. At the same instant each
  that has touches of its own keeps them and the snapshot is the smaller
  provider object id's, while a row that copies takes what the customer
  holds then (`#284`, see "Money that arrives before its story").
- **The answer** of `POST /v1/revenue` holds `attribution` with the state
  and the basis only, or null for a row stored before `0023` that the event
  did not change. It never holds a touch, a session id or a label, so a key
  that writes money cannot read a user's sources, campaigns, landing pages
  or sessions through it. It still learns, for a user id it names, whether
  that user has a labelled session at or before the `occurred_at` it
  chose, which is accepted for a key that belongs to the site's own
  backend. The touches are read with a `read` key through the reports of
  `#65`.
  The Node SDK and `revenue send` pass the same two on.
- **Who paid.** `paid` on the actors list keeps the actors a live payment or
  renewal resolves to. A payment with `user_id` belongs to that user, one
  with only a checkout session to the session's actor by rule 6, and never
  to a visitor id marked as shared.
- **In a journey.** Since `#210` a journey shows the actor's money by the
  same rule as `paid`, for every type (see "Money in a journey" under "The
  query surface"). A refund, a dispute or a reversal that names neither an
  account nor a session goes with its payment. Money tied only through its
  customer, such as a Stripe renewal, is on no journey yet (`#326`).
- **Session scoring (`#113`).** A live payment or renewal protects its stored checkout session and the first and last sessions in its snapshot.

(Checked 2026-12-06 in Stripe's metadata documentation: metadata is not
copied between objects, with three exceptions. Checkout Session metadata and
`client_reference_id` stay on the session. `subscription_data.metadata`
reaches the subscription and is snapshotted onto each invoice. That is why
renewals are joined through the stored customer row.)

### The ids of a page

Built by `#54`, 2026-12-10. A purchase with no account carries the visitor id
and the session id of the page through checkout, so the money posted later
names the session it was made in (rule 2 of "Joining money to an account").
The recipes are in `docs/checkout.md`.

**The route.** `GET /api/event?site=<key>`, with `consent=1` once the page gave
consent, answers `{ "ids": { "visitor_id", "session_id" } }` or
`{ "ids": null }`. It is the event endpoint's path, so the first-party proxy
of `#86` forwards it with the rewrite it already has. It is in the OpenAPI
document (`apps/server/src/ids-route.ts`).

- In persistent mode the server requires the active first-party cookie and
  the same consent check as for an event. The public ids never include the
  credential. Without a verified cookie this route returns null.
- In the default mode `openSession` (`#83`) uses the site, the request's
  address and its user agent, which are hashed and dropped, so the answer is
  the session the next event from that address and user agent continues. It
  makes no visitor and no session and counts no event. With no open
  session, such as on the first page of a visit before its page view has
  arrived, the answer is null. It reads the real clock, as ingest does,
  because a session is made with the time the server received its event.
- The `Host` must be a name the server is reached by, as on `/v1` (`#164`),
  or the answer is 403. Before `#54` `/api/event` only took writes. A read
  about one person on a name an attacker points at the server could
  otherwise be made from a page (review of `#54`). So a site that uses the
  question needs the server's public name in `METRICS_PUBLIC_URL`, and a
  first-party proxy has to reach the server by that name, a loopback name
  or the compose service name. The route applies the check itself, after
  the address's bucket and the site lookup, so a refusal is counted.
- `Origin` and the host the page was on decide whether a browser may read
  the answer. With an `Origin`, its host must be on the named site's host
  name list, and the CORS header names that stored host. With no `Origin`
  and a request that came through a trusted proxy (`METRICS_TRUSTED_PROXIES`)
  with `X-Forwarded-Host`, that one host must be on the named site's list,
  and `Sec-Fetch-Site` must be absent or `same-origin`. A request from a
  trusted proxy with no `X-Forwarded-Host` and no `Origin` gets nothing, so
  an old browser that sends no fetch metadata cannot name another site's
  key behind it. This is a page on
  the site's own origin through its first-party proxy. The header is read
  only from a trusted proxy, as `X-Forwarded-For` is, and a list is
  refused. With no `Origin` and no forwarded host, `Sec-Fetch-Site` must be
  absent, which is a client that is not a browser. So a page on one site
  behind a shared proxy cannot name another site's key, and a cross-site
  load with no `Origin` gets nothing (review of `#54`).
- Every refusal is the same null as no session. That covers a key that names
  no site, an archived site, an `Origin` or a forwarded host off the named
  site's list, a request whose fetch metadata the rules above refuse, no
  `consent=1` on a site whose `require_consent` is true, and `Sec-GPC: 1` on
  a site whose `respect_gpc` is true. So the answer says nothing about
  which keys exist or why. A refusal for the `Host`, the `Origin`, the
  forwarded host or the fetch metadata is counted (review of `#54`), so an
  operator can see a proxy that sends the wrong ones. Since `#268` it is
  counted under two reasons. `ids_setup_refused` holds what only the
  operator's own setup makes: the `Host` 403, a trusted proxy that forwards
  no host or the wrong one, and a page's same-origin fetch through a
  first-party proxy the server does not trust. `ids_origin_refused` holds
  what a page elsewhere makes: an `Origin` off the list or unreadable, and
  fetch metadata that is not `same-origin` with no `Origin`. A refusal that
  could be either is counted as the second. In two common setups every
  question is refused, a proxy in front of Next.js that does not pass the
  browser's `Host` on and a proxy in front of the server that writes its own
  `X-Forwarded-Host` (see the proxy recipe in `packages/web/README.md`). The
  `ids` check of `doctor` warns on `ids_setup_refused` (`#268`).
- The answer is `Cache-Control: private, no-store` with `Vary: Origin`, and
  its body holds nothing from the request. An allowed `Origin` gets
  `Access-Control-Allow-Origin` with the stored host name, and never
  credentials. Nothing in front of the route may cache a `GET` of it. The
  answer differs for each visitor while the address does not, so a CDN
  rule that overrides the server's headers would serve one visitor's ids
  to everyone.
- The limits on rate are a third kind of bucket, `ids`, fixed at the
  identify's numbers (an address 30 a minute with a burst of 10, a site 600
  a minute with a burst of 200), because a question may cost a read of the
  sessions table. They are taken in the order ingest takes them, and a
  refused origin or a missing consent spends nothing of the site's bucket.
  A refusal is counted as `ids_address_rate` or `ids_site_rate`. Nothing else
  of this route is counted, since it is not an event.

**What it reveals, and what the ids are worth.** The route answers the ids
of the open session of an address and a user agent. People behind one
address with one browser version share that session. A client that is not a
browser chooses its user agent, so anyone at a shared address (an office, a
carrier's NAT, a campus) can try the common user agents and collect the open
sessions there, within the limits. Behind a proxy that lets a visitor write
`X-Forwarded-For`, a visitor could ask for any address, which the proxy
recipe of `#86` forbids. Trusting the addresses of a shared hosting platform in
`METRICS_TRUSTED_PROXIES` would let the platform's other customers send a
forwarded host of the site's and ask for ids (`#215`). The ids are not secret
and prove nothing. They reach the site's backend from the visitor, who can
send any ids it holds. `POST /v1/revenue` counts them only for a stored
session of the site under that visitor id whose visitor id is not shared
(`#18`), so a made-up pair, or the session id of one session with the visitor
id of another, attributes nothing. But with `user_id` and live money they
also link that session to the user, so a paying user can link to their
account any recent eligible session whose ids they hold, including another
person's session on a shared office or carrier network. The ids can be used
after leaving that network and after the session closes.

**Owner decision on 2026-12-12 (`#259`, option 1).** Keep attribution and
the live payment link without extra proof on the ids. The owner accepted
the shared-network risk. The session must have started within the site's
lookback window before receipt of the money for the link to be made.
Test money never creates the link. Products with accounts should use a
proven identify (`#83`) and send the backend's `user_id` without page ids.

**The browser.** `ids()` in the shared core of the tracker (`tracker.ts`), so
the script and the module have it. It gives a promise of
`{ visitor_id, session_id, ref }` or null, and never rejects. It answers null
at once, with no request, when the tracker may send nothing (consent required
and not given, Global Privacy Control, an excluded path). Otherwise it waits
for this page's page view, as `identify` does, and asks. An answer with no
ids is asked once more after half a second, because the page view's beacon
may land after the question. It always settles, with null at the latest 1.5
seconds after the call, also when the page view never comes (manual mode,
a prerendered page never shown), when the server never answers, and in the
module when `init` never runs. A failed `init` answers the calls that waited
with null. A checkout never waits on analytics. Every call shares the
question in flight, so a page that calls it on each render spends one
request. An answer with ids is kept until the next page view, consent change
or `reset()`. A null is not kept, and the next call asks again, at most once
in five seconds after the null. A question makes at most two requests, so a
page that calls in a loop with no session makes fewer than 30 a minute,
less than an address's bucket refills (review of `#54`). Ids in any
form other than the server's give null. It stores nothing on the device.
Measured 2026-12-10 with Node's `gzipSync`, it costs the served script 333
bytes gzipped and 779 raw (2487 and 5166, from 2154 and 4387), which leaves
585 bytes of the 3072 budget. It is in the script and not only the module,
because the script tag is the way most sites install the tracker.

**The ref.** `mm1_<visitor id>_<session id>`, 73 characters of letters,
digits, dash and underscore (`packages/core/src/checkout.ts`). A Payment Link
carries one `client_reference_id` and silently drops a value with any other
character (https://docs.stripe.com/payment-links/url-parameters, checked
2026-12-10), so both ids travel as one value the link keeps. The prefix names
the form, so the adapter of `#36` can tell a ref from an account id in the same
field. The page sends the same ref to its own backend in the `mm-ids` header,
and the Node SDK's `checkoutIds` turns it into the metadata keys
`mm_visitor_id` and `mm_session_id` (`CHECKOUT_METADATA_KEYS`), which the
adapter of `#36` reads from a Checkout Session's `metadata`, a subscription's
and a payment intent's. Its `checkoutMetadata` gives the same keys with the
site tag `mm_site` when it is given the site's public key (`#266`).

### Money that arrives before its story

A webhook can arrive before the `identify` call. A customer can sign up
through an API as an agent and have a person pay later from a browser
nobody identified. A snapshot frozen at that moment would be empty, and
every renewal would inherit the emptiness.

So an empty snapshot is not final. Unattributed money and empty snapshots
are resolved again when a link for that user arrives, on a schedule for a
settle window after the payment, and whenever someone runs the explicit
recompute. Money that stays unexplained is reported in three separate rows,
because they mean different things:

- **No web session**: the account is known and never had a session, as
  with a sign-up through an API.
- **Before install**: the customer first paid before the tool was
  collecting.
- **Unattributed**: everything else.

**What `#24` built** (2026-12-10, migration `0029`).

- **The states.** `attribution_state` holds one of four values, and every
  row is in exactly one. Money with no touches is one of the three kinds,
  decided in this order, in `decide` of `store/pg-revenue-store.ts`.
  - `before_install`: the payer's first money moved before the site
    started collecting. The payer's first money is the earliest of the
    row's `occurred_at`, its customer's `first_seen_at` and, for a refund, a
    dispute or a reversal, the stored payment's `occurred_at`. The server
    never learns a customer's first payment at the provider, so this
    becomes true once money older than collecting is stored. The start is
    `sites.collecting_since`, the earliest stored event time excluding
    retained declared crawler events. A server event may carry a time up to
    24 hours before the server first heard from it. The migration backfilled
    this timestamp. The first payment resolution after a qualifying event
    stores it so it does not move when old events are deleted. A site that
    has received no qualifying event has no start, and
    none of its money is called before install until it has one, because a
    label needs evidence.
  - `no_web_session`: the money resolved to an account (basis `user`), and
    no session of that account, or the checkout session, started at or
    before the money, labelled or not.
  - `unattributed`: everything else. No account and no checkout session
    that counts, a checkout session alone with no label, or an account
    whose sessions before the money have no label.

  Money that copies a snapshot (`payment`, `customer`) copies the state
  with it, so the renewals of a customer who was before install are before
  install too.
- **The three triggers.** Each runs the same rules again (`again` in the
  store) on rows that are not `attributed`, reusing the session rules of `#18`
  through `pg-attribution.ts`. A row is written only when its state, basis
  or touches change, with the trigger's time in `attributed_at`, so a run
  with nothing to do writes nothing.
  1. **On a link.** `IdentityLinker` calls its `onLinked` hook after a new
     link from an identify or from the checkout session of live money,
     outside the visitor's lane, and the identify waits for it. It resolves
     again, in one transaction, the site's rows of that user or that
     session, the other rows of the customers they name and the refunds of
     their payments, at most 500 rows. A failure is logged as
     `late_resolution_failed` with the class and the code only, and the
     identify answers as before. The transaction ends within 3 seconds
     (`transaction_timeout`, with each lock wait at most 2 seconds), so a
     link adds at most 3 seconds to an identify, a wait for a connection
     aside. A row a failed link left is retried by the pass only while it
     is inside its settle window. One received before it waits for the next
     link of its user or for the recompute, which an operator runs when the
     log shows `late_resolution_failed`.
  2. **On a schedule.** The job `late_resolution`, hourly, goes through
     every site and resolves again the rows received in the last
     `attribution_settle_days` (a site setting and a field of the config
     file, from 1 to 90, default 7) and the rows of any age with no state.
     The window is measured from `received_at`, the server's clock, never
     from `occurred_at`, which the sender chooses. Seven days covers a
     person who pays days after an agent signed up and identifies in the
     browser within the week. It works in batches of 200 rows, one
     transaction a batch, `for update skip locked`, and a run stops after
     10,000 rows and the next one goes on from there. Each batch waits at
     most 2 seconds for a lock and 10 for a statement. The partial index
     `revenue_events_unexplained (site_id, received_at, id)` holds only rows
     that are not attributed, so a quiet pass reads one empty range a site.
     Before the window it ends the holds of first invoices that kept their
     own checkout session aside four days or more ago (`#277`, see "The Stripe
     money of `#264`" below), whatever the window, through the partial index
     `revenue_events_held`.
  3. **On an explicit recompute.** `POST /v1/sites/{id}/revenue/recompute`
     (`manage`, a key restricted to another site gets 404) resolves every row
     of the site that is not attributed, live and test, with no window, in
     one transaction. Without `confirm: true` that transaction is rolled
     back, so the count it answers is the count the same run with `confirm`
     changes. The transaction is bounded by 6 seconds in Postgres itself
     (`transaction_timeout`, and no statement or lock wait past the time
     left), under the CLI's wait of 10, so it then ends with nothing
     written and answers 504, or 503 when a lock was held for 2 seconds
     first. A unit test holds the 6 seconds under the CLI's wait. `folkstats revenue recompute` sends
     it, and prints the count without `--confirm`. A site with more rows than
     that recomputes is `#260`.
- **What late resolution never does.** It never changes an `attributed` row,
  through any trigger, the recompute included. A recompute that rewrote
  attributed money would move reports already read, and the labels are
  copied for that reason (`#18`). It never moves a customer's snapshot except
  by `#18`'s earliest-money rule, with two additions for money of one instant
  (review of `#24`, then `#284`), in the first resolve and in late resolution
  alike. An empty snapshot is replaced by a snapshot with touches from any
  money of its instant, the money it was taken from or a sibling, and
  another empty one never replaces it. At its own instant, a payment or a
  renewal reads its own sessions first and keeps touches of its own. Only
  when its sessions give none does it copy the customer's snapshot of its
  instant, and only one with touches, the one the customer holds then (see
  "what the order still decides" below). So no row of an instant stays
  unexplained while a sibling of that instant explains the customer. A late
  resolution that moved a customer's snapshot sweeps its rows again, at
  most three times, so siblings take the touches in the same call.
- **Money of one instant: what the data decides** (`#284`, decided on the
  agent's recommendation on 2026-12-11, the owner can overrule). Stripe's
  times are whole seconds, so two payments of one customer can share an
  instant. A snapshot with touches is replaced by money of its instant only
  when that money resolved with touches of its own and has the smallest
  provider object id, compared byte by byte, of the rows of the instant that
  did. So the data decides two things, whatever the order of delivery.
  Each row of the instant with touches of its own keeps them, and the
  customer's snapshot goes to the smallest provider object id among those
  rows. Every row has a provider object id, required by `POST /v1/revenue`
  and by the table. Rows that copy never count in the tie.
- **Money of one instant: what the order still decides.** A row that
  copies takes the snapshot the customer holds when the row is stored, and
  is then attributed and keeps it. So a row that copies, stored after the
  loser and before the winner, keeps the loser's touches. The rows that
  copy are a payment or a renewal of the instant whose own sessions give no
  touches, a refund, a dispute or a reversal whose payment is not stored, a
  renewal of a later instant stored between the two payments, and a first
  invoice whose hold of `#277` ends between them. A test pins this limit over
  all 24 orders of two payers, a payment with no account and a refund of an
  unknown payment, where the payers and the customer end the same every
  time and the two copies end four ways. Closing it would mean resolving
  those copies again when the snapshot moves, an exception to "an
  attributed row never changes", which is `#309` and left for after the
  first release. Ties stored before `#284` are not rewritten either. Their
  customer keeps the snapshot of the row stored first, and a sibling that
  copied it keeps basis `customer`. Nothing an operator can run changes
  them, because attributed rows are never resolved again.
- **The boundary is one second.** Two payers at the same instant each keep
  their own touches. A payer one second later with sessions of its own
  still copies the customer's snapshot, as `#18` has it, because it is later
  money. Money of one instant has no order between its rows, which is why
  neither is treated as the later one.
- **Cost.** Nothing new is stored. `offer` finds the rows of the instant
  under the customer's lock, which every write and every late resolution of
  that customer already takes, and takes no lock of its own. A backfill of
  n rows of one customer in one second costs on the order of n squared row
  visits in `offer`, which is harmless at any real n.
- **The locks.** Every trigger locks its rows first, in id order or with
  `skip locked`, then every customer those rows name in one order, then
  works. A write locks its row before its customer and takes one customer
  only, so it never waits for a row while it holds a customer a trigger
  wants, and two triggers never hold one customer each and wait for the
  other's. A test holds two passes over customers taken in crossing orders
  and sees no deadlock, and saw one with the customers' locks removed.
- **The cases `#18` left here.** A row attributed through the checkout session
  alone keeps `session` when the user arrives later, because it has
  touches and is fixed. A refund stored before its payment copies the
  payment's snapshot once the payment is stored and has a basis, on the next
  trigger that reaches it. A checkout session that started after
  `occurred_at` still never counts, because no touch starts after the money.
  A customer whose earliest money is empty keeps that empty snapshot, and its
  later renewals copy it and its kind, until money of that instant resolves
  with touches,
  when the customer and, in the same trigger, its money that is not
  attributed take them. Rows stored before `0023` are given a state by the
  pass, whatever their age.
- **The Stripe money of `#264`.** A renewal stored before its first payment
  has no basis, and once that payment gives the customer its snapshot, the
  next trigger that reaches the renewal copies it, so it ends as it would
  had it arrived in order. A first invoice whose checkout never came stays
  unexplained, and a later fill of its account still resolves it through
  `#18`'s repeat path. A pass and a fill that reach one row at once end as
  either would alone, because both copy the customer's snapshot before they
  read the row's own sessions.
- **A lone first invoice** (`#277`, migration `0032`). With
  `checkout_metadata` a first invoice written before its checkout's link
  holds the session its own ids name in `held_session_id`, checked against
  the site's stored sessions as explicit ids are when it is written, and
  read by no rule. Ids that name no such session are dropped as before. The
  hold ends in one of two ways. The checkout's fill, a repeat that brings
  the account or a checkout session that counts, moves the held session
  into `session_id` and resolves the row with both, and names the held
  session as the checkout session the payment links to the account (review
  of `#277`). So both orders still end with the same basis, touches, link and
  customer snapshot, also when the checkout's own ids name another session,
  which is linked in neither order. Both ways check the held session again
  as the hold ends, and one whose visitor has been marked as shared since,
  or that is gone, is dropped, so the row keeps no session, as the invoice's
  own ids would have named none in the other order. Otherwise
  the pass, four days after the server received the invoice (Stripe's three
  days of retries and a day of margin), moves the held session into
  `session_id` and resolves the row on it, or only drops it from a row
  attributed by then. The pass locks those rows `for update skip locked`
  and then their customers in one order, and a write locks its row before
  its customer, so a pass and a fill on one row end as either would alone
  with no deadlock. A test runs the two at once over several rounds. The
  held session is never set beside `session_id` (a check), never set by
  `POST /v1/revenue`, kept at most four days and a pass, and goes with its
  row. While it waits, the row counts in `GET /v1/sites/{id}/revenue/states`
  under the state its first resolve gave it, which never read the held
  session. That is most often `unattributed`, and `before_install` or a
  copied snapshot by the usual rules. So the four counts still add up to
  every row, and the route's description stays true. The revenue totals and
  breakdown of `#65` sum it under that state too, among the unexplained rows
  and never under a channel, because they read the stored state and never
  the held session. A
  checkout resent by hand after the hold finds the row attributed on the
  session alone and only fills the account. The row, the link of the account
  to that session and the customer's snapshot then stay as the pass made
  them, and every renewal of the customer inherits that snapshot. No
  recompute repairs it, because late resolution never changes an attributed
  row, and no route or command changes one. An operator has nothing to run.
  Changing it would take a decision of the owner to resolve attributed money
  again, which nothing in v1 does.
- **The read.** `GET /v1/sites/{id}/revenue/states` (`read`) and
  `folkstats revenue states` count the rows of each state, live or test,
  all four always, from one `group by` over the stored rows, a row with no
  state counted as `unattributed`. Never a remainder. The money in each is
  in the breakdown of the revenue reports (`#65`, "Reports and
  reconciliation").

### Stripe adapter

A webhook endpoint with signature verification on the raw body.

**What `#29` built.** Every Stripe fact the code relies on is in
`docs/stripe-notes.md` with the page it was read at and the date, and the
fake Stripe in `apps/server/src/testing/fake-stripe.ts` does what the notes
say. They change together.

- The route is `POST /v1/integrations/stripe/{site}`, with the site's id,
  because each site has its own endpoint and secret. Stripe calls it, so it
  needs no session and no key. It is on `SIGNED_V1` in `auth/routes.ts`, the
  gate lets it through, and its signature is its gate. The /v1 body cap is
  skipped for it, and it reads at most 1 MiB itself.
- At most 16 requests to the route read or hold a body at once, for the
  whole server, and at most 4 of them from one client address
  (`stripe/body-slots.ts`). The address comes through the trusted-proxy code
  and is reduced by the same function as in the ingest limits
  (`addressBucketKey`), an IPv4-mapped address to the IPv4 address it holds
  and an IPv6 address to its /48 rather than the /64 of ingest (`#243`). It is
  hashed by an HMAC with a key made at process start and never written, and
  held in memory only while that address has a body in flight. The /48 is
  the block a free tunnel broker hands out routed, and wider than
  what a home line or a cloud network gets by default, so it puts a price
  on taking slots and is not the boundary of one person, who can hold
  several. Stripe lists no IPv6 address for its webhook, so the wider share
  falls only on strangers and on the operator's own tools that reach the
  route over IPv6. IPv4 clients arriving inside one translation /96 count
  as one /48 unless the operator configures `METRICS_TRANSLATION_PREFIXES`
  (see “The client address”, `#329`). See "Bursts and
  addresses" in the notes for the facts and their dates. An address that is
  not globally routable has no share of its own and meets only the server's
  cap, so a proxy that is not trusted cannot shrink the cap for everyone. The next
  request is answered 429 before anything is read, counted as `stripe_busy`
  or `stripe_address_busy`, and retried by Stripe. A stranger with four IPv4
  addresses, or four IPv6 /48s, can still fill those 16, and one person can
  hold that many. So 4 more slots are kept for a client address on Stripe's
  published list of webhook addresses (`#318`), held in
  `stripe/webhook-addresses.ts` with the date it was read and in the notes.
  An address on the list takes a kept slot first, then a shared one, and
  holds at most 4 in all. The kept slots are added beside the 16, not
  carved out of them, so an address the list lacks meets exactly the rules
  it met before, and a stale list refuses nothing more than before. The
  route holds at most 20 bodies, 20 MiB. A kept slot only lets a body be
  read, the signature is still the gate, and anyone with a Stripe account
  can make Stripe deliver here and take kept slots. They cannot stall a
  body, but a slot is held until the answer is made, which includes the
  site and secrets lookups before the check and, for a signed delivery, its
  writes (`#351`). One account with its 16 event destinations pointed here
  may be enough to keep the kept slots busy, so against traffic sent
  through Stripe they are a price and not a wall. See "Bursts and
  addresses" in the notes for what the kept slots promise.
- The body is read first, up to 1 MiB and within 2 seconds, shorter than
  ingest's 5.
  Then the site and its secrets are looked up, one secret is opened for each
  mode (a stand-in made at start for a mode with none), and the
  `Stripe-Signature` header is checked over the raw bytes against both
  (`stripe/signature.ts`). An unknown site, an archived site, a site with no
  secret and a wrong signature all do that same work before the same 400,
  so the work done does not tell a stranger which sites have Stripe
  connected. Every `v1` is compared with every secret in constant time, a
  secret under 16 characters never matches, and only after a match is the
  timestamp read, within 5 minutes in both directions. Only then is the body
  read as JSON. It must be a snapshot event of the pinned major version
  (`2026-11-18.endive`, `stripe/version.ts`), in the mode of the secret that
  matched.
- Every refusal is the same 400 with no detail, and is counted by day and
  reason in `ingest_drops`, with the reasons `stripe_*` of
  `packages/core/src/drops.ts`. A refusal decided before the site is looked
  up, or for a site that does not exist, is counted for the install, and the
  rest for the site. Stripe retries a 400 for up to three days in live mode.
- A verified event goes to the handler of its type (`stripe/handlers.ts`),
  which maps it to revenue rows that the route writes through the revenue
  store, with the site, the provider `stripe`, the event's `livemode` and the
  time received. Rows are unique on the money object, so a replay, a retry
  and a second event object about one change write nothing twice, and no
  event id is stored. A verified event of a type no handler takes is
  answered `ignored` and counted as `stripe_ignored`, because Stripe never
  sends it again. A row that contradicts a stored row is answered 200
  and counted as `stripe_conflict`, because a 409 would be retried for three
  days with the same answer. A write that fails is 500, so Stripe retries.
- Thin events are refused, because mapping one needs a call to Stripe with
  a key on every webhook.
- The signing secret is in `stripe_webhook_secrets`, one for each site and
  mode, sealed with `METRICS_ENCRYPTION_KEY` under a context that names the
  site and the mode. `PUT /v1/sites/{id}/stripe/{mode}` stores one, which
  `folkstats stripe connect` calls (`#42`), and a site that holds none has
  every delivery refused.

**What `#36` built** (2026-12-10, the first of three slices, one-off checkout
money). The Stripe facts behind each point are in `docs/stripe-notes.md`
with their pages, including what Stripe's snapshots cannot show.

- **The handler contract.** A handler (`stripe/handlers.ts`) gets the
  verified event and a context with the site that the path and the secret
  verified, the mode, the site's `stripe` setting, its lookback and the
  clock, and returns either rows or one reason the event is counted under.
  It may note beside its rows what it left off them. It never writes, and
  it never throws for any shape of event. `#264` and `#265` add handlers and,
  where they need them, stores to the context.
- **One write of money.** The route checks every row against
  `revenueEventSchema` and the time bound of `POST /v1/revenue` before
  anything is written (`storableRow` in `stripe/webhook.ts`), so a row the
  database would refuse is counted as `stripe_unmappable` and never answered
  500. A row that passes is written by `writeRevenue` (`revenue-write.ts`),
  which `POST /v1/revenue` calls too. It records with the site's lookback
  and then links a paid user's checkout session by the rules of `#18`, so
  attribution and links cannot drift apart between the two doors. Before
  `#36` the webhook used the default lookback and linked nothing.
- **Counts are of deliveries.** Every `stripe_*` count is a count of
  deliveries, not of events or payments, because Stripe may deliver one
  event more than once and resends a failed one.
- **Every event is accounted for.** A verified event of a handled type
  becomes a row, finds its row stored (`recorded` either way), or is counted
  under a reason (`counted`). The reasons of `#36` are `stripe_unpaid`,
  `stripe_payment_failed`, `stripe_no_money`, `stripe_other_site`,
  `stripe_untagged`, `stripe_unmappable` and `stripe_currency_unclear`. An
  account id or checkout ids that cannot be used are left off the stored
  row and noted as `stripe_user_id_unusable` or
  `stripe_checkout_ids_unusable`, beside the row and never instead of it.
- **No account id from a Payment Link's URL.** A Payment Link takes
  `client_reference_id` from its URL, so anyone with the link can write any
  account id there, and live money with an account id links its checkout
  session to that account. An account id in the `client_reference_id` of a
  session a Payment Link made is never read, and is noted as
  `stripe_user_id_from_link`. Checkout metadata is set by the seller's
  backend or the seller's own Payment Link, and is read.
- **One-off checkout money.** `checkout.session.completed` in `payment`
  mode when paid, and `checkout.session.async_payment_succeeded`, are one
  `payment` keyed on the session's payment intent, which a refund names too.
  A delayed payment completes `unpaid` and is written only when its money
  is paid, once, whichever event carries it.
  `checkout.session.async_payment_failed` is counted. The amount is
  `amount_total` less `total_details.amount_tax`, in the integration
  currency. The session carries no line items, so no product is stored.
  Only the row's fields are kept, and no name, email or other free text of
  the session.
- **A subscription checkout is never money.** Its money comes on its
  invoices (`#264`), so counting the session too would double the first
  payment.
- **The `stripe` setting** (`packages/core/src/stripe.ts`), one schema for
  the site routes (`settings.stripe`) and the config file's `stripe`
  section. It lives in `sites.settings`, which needs no column. It says
  where the account id is read and whether a checkout must carry the site
  tag `mm_site`, which holds the site's public key. A tag names a site and
  never grants anything, because a row is only ever written for the site
  that verified the event.
- **Currencies.** An amount is stored only where Stripe's decimals for the
  currency equal ISO 4217's minor unit. ISK is divided by 100 as Stripe
  documents. UGX, MGA and the currencies with three or four decimals are
  counted as `stripe_currency_unclear`.

**What `#264` built** (2026-12-10, the second slice, subscription money).

- **Invoices.** `invoice.paid` for an invoice whose parent is a
  subscription is one row keyed on the invoice, its type from
  `billing_reason` alone (`subscription_create` a `payment`, the other
  `subscription_*` reasons a `renewal`), so one invoice gets one type in
  every delivery and every order. The amount is `total_excluding_tax`, the
  time `status_transitions.paid_at`, and the first line's price the
  `product_ref`. A zero-amount invoice is stored with 0. An invoice with no
  subscription parent, such as the one a one-off Checkout payment makes, is
  counted as `stripe_not_subscription_invoice`, so that payment is counted
  once, on its payment intent.
- **The checkout link** (migration `0027`, `stripe_subscription_checkouts`).
  A checkout in `subscription` mode moves no money. It keeps its account id
  and checkout ids keyed on the site, the mode and the subscription, the
  first link kept, and its first invoice reads them. When the invoice came
  first, the checkout reads the stored first payment
  (`RevenueStore.findSubscriptionPayment`) and sends it again with them
  through `writeRevenue`, and `decideRepeat` fills what the row lacks, so
  there is no second way to write money. A handler may give rows to write
  after its first rows (`afterWrite`), and the first invoice uses it to read
  the link again, so an invoice and a checkout that arrive at once never
  both miss each other.
- **Who paid.** The account id and the ids go on the first payment only,
  from the subscription's metadata on the invoice, else from the checkout's
  link. With `checkout_metadata` the account comes only through the
  checkout, so a first invoice whose link is not there yet resolves on none
  of its own ids either, and the link or the checkout's fill brings the
  account and the ids together (review of `#264`). It holds the session its
  ids name aside for that fill, or for the pass when no checkout comes
  (`#277`, see "Money that arrives before its story"). Without that, an invoice first
  resolved on its ids alone, a row with a basis never changes, and the first
  payment kept a weaker attribution than in the other order, which every
  renewal then inherited. With `subscription_metadata` both are on the
  invoice and no order matters, so the recipes recommend it for a site that
  sells subscriptions. An account id shaped like a checkout ref is refused
  from every source.
- **The link is kept no longer than needed** (review of `#264`). It is
  deleted once its first payment is written with what it said, when an
  invoice of its subscription is counted as another site's, another
  product's or untagged on this site, and by the job `old_stripe_links`
  after 21 days, because a bank debit can take up to 14 days to confirm and
  Stripe retries a failed delivery for up to three days, with four days of
  margin. A
  handler gives a `cleanup` step that runs once its rows are written with no
  conflict. A replay after the deletion fills nothing and conflicts with
  nothing. Renewals carry neither, find the customer and inherit its snapshot
  (`#18`). A subscription checkout's `client_reference_id` is never read as an
  account id, because a pricing table takes it from the page and the
  session does not say a pricing table made it (`stripe_user_id_from_page`).
- **Order.** Every order of a subscription's events, with duplicates, gives
  the same rows. The first payment's attribution and link are the same
  whether the checkout or the invoice comes first. A renewal delivered
  before its first payment finds no customer snapshot and stays
  unattributed until late resolution (`#24`). A first invoice whose checkout
  never comes is stored unattributed, a visible row, and the pass resolves
  it on its own checkout session four days later (`#277`).
- **The filter.** The tag is `mm_site` in the subscription's metadata. A
  site's `stripe` setting may also name `products`, product or price ids,
  and an untagged invoice none of whose lines names one is counted as
  `stripe_other_product`. A site that requires the tag never takes
  untagged money, and the schema refuses `products` with
  `require_site_tag` (review of `#264`). On a shared account every site names
  its products or requires the tag once any of them names products.
- **Billing reasons not mapped.** A subscription's paid invoice whose reason
  is `manual`, `quote_accept` or `automatic_pending_invoice_item_invoice` is
  counted as `stripe_unmapped_invoice_reason`, real money the documentation
  does not say how to type, and is on the owner's list (`#267`).

**D1, matching a refund to an invoice** (`#336`, 2026-12-12, migration
`0037`). See "Invoice payments" in `docs/stripe-notes.md` for the
references and assumptions. `invoice_payment.paid` supplies the invoice
and the payment intent. It creates no payment. A valid delivery counts
`stripe_invoice_payment`, including a repeat. The same link resolves
refunds, disputes and reinstatements. Each handler counts only the
foreign holds it removes, separately for refunds and dispute movements.

- **What is stored.** `revenue_payment_links` keeps each distinct pair
  of intent and invoice ids with its site, provider, mode and first
  receipt time. The ids identify the payment, the time dates the link.
  They stay with the site because a refund or another link can come much
  later. No allocation amount, customer or metadata is kept. A held
  refund keeps the intent it named. On release the invoice id becomes
  `payment_object_id` for scaling, attribution and `payment_known`.
  Only a scaled row that used a link keeps the original intent in
  `linked_payment_ref`, to compare retries and undo that assignment.
- **What wins.** A payment stored directly under the intent always wins,
  even if it arrives later. Otherwise one link selects the invoice.
  `no_payment` means neither the named payment nor a link to a stored
  invoice is here. Several invoices mean `several_payments`. A second
  link returns the affected scaled rows to holds and rescales the other
  refunds of the first invoice in the same transaction. Manual rows are
  never moved. A returned hold carries the time received of the row it
  replaced. Resend a missing event or report the refund under its original
  id through `POST /v1/revenue` with the known invoice and amount without
  tax. That ends the hold as `revenue_held_refund_stored` for a successful
  refund. A failed or canceled pair stays held together when ambiguous.
  Manual replacement of either half is a conflict (`#338`).
- **Order.** A refund locks the intent and then its chosen invoice. A
  link locks the intent, then the invoice it can affect, before writing.
  A second link locks the previous invoice to serialize with a release
  already in progress. An invoice locks its own id. After these payment
  locks, the store locks the affected refund and dispute ids in byte
  order, before writing customers or money. A manual resolution and
  a retry then share a lock even if one names an invoice and the other
  names an ambiguous intent. A refund or dispute and its reversal share a lock.
  Before placing an ambiguous payment's movements back on hold the
  second link takes those locks too. This prevents a manual write naming
  the new invoice from replacing just one half during the move.
  The last of the payment, link or figures releases waiting movements
  with the time of that write and copies the payment's attribution in
  the transaction. A link that finds money already stored counts each
  hold it ends as `revenue_held_refund_stored` once.
- **Shared accounts.** An invoice counted as another site's, another
  product's or untagged goes into `stripe_other_payments` for 400 days,
  as a one-off payment does. The invoice, the link and a newly held
  refund each check for the other arrivals. Deletion checks again that
  the link has not become ambiguous. A foreign refund is counted
  as `stripe_refund_other_site` and discarded. If a later link or change
  of settings puts that decision in doubt, resend the refund. An event
  the site discarded cannot be reconstructed from an invoice id.

**D2, the tax of a refund** (`#265`, decided by the owner on 2026-12-11,
option B, recorded as a comment on `#265`). A Stripe refund carries its tax
and does not say how much of it is tax, while `amount_minor` is without tax
(premises in `docs/stripe-notes.md`, "Refunds"). Written here before any
refund row is stored.

- **The rule.** A refund is scaled by its own payment's ratio of the amount
  without tax to the total with tax. The row is marked as estimated when
  that is not exact, which is a partial refund of a payment that carries
  tax. A full refund is exact. The row waits until its payment's figures
  are known, and nothing is guessed meanwhile.
- **The amount as sent stays on the row** (added by the orchestrating
  session, the owner can overrule). `amount_with_tax_minor` holds the
  refund's amount as Stripe sent it, with its tax, beside the scaled
  `amount_minor`. So the fact is never lost, and reconciliation (`#81`) has it
  to compare with Stripe's own totals.
- **The payment's figures.** A payment or a renewal stores its total with
  tax in the same column from `#265` on, `amount_total` of a one-off checkout
  and `total` of an invoice. Rows stored before have none, and a refund of
  such a payment waits until something gives it, see "Held refunds".
- **Exact sums whatever the order.** For a payment of `n` without tax and
  `g` with tax, its scaled refunds are put in their own order, by the
  refund's `created` (the row's `occurred_at`) and then its id byte by byte,
  never by arrival. With `C_i` the running total of their amounts with tax
  in that order, refund `i` gets `floor(C_i * n / g) - floor(C_(i-1) * n / g)`,
  in whole numbers. So a payment's refunds always sum to
  `floor(C * n / g)`, which is exactly `n` when they add up to `g`, and the
  rows depend only on the set of refunds, never on how often or in what
  order they arrived. A refund whose own time puts it before stored ones
  makes the rows after it be worked out again in the same transaction, and
  one of them can move by one minor unit. A report in between sees the
  refunds stored so far, summing to `floor(C * n / g)` of them. This
  rewrite is the store's own step and never a repeat, which still never
  changes an amount it holds.

| Case | The row |
|---|---|
| A payment with no tax (`n` equal to `g`) | Exact, the refund's own amount |
| A full refund, the first and equal to `g` | Exact, `n` |
| A partial refund of a payment with tax | Estimated |
| A full refund of one of several intents paying a taxed invoice | Estimated when partial against the invoice total (`#336`) |
| Partial refunds that add up to `g` | Each estimated, and their sum exact |
| Refunds over `g` | Stripe refuses them. One that arrives anyway is scaled by the same rule and kept uncapped, faithful to what was sent. It is estimated on a payment with tax, and exact, its own amount, on a payment with no tax |
| A payment whose amount without tax is zero | Exact, zero |
| A payment of zero with tax and a refund above zero | Held, because it cannot be scaled |
| A currency with no decimals | The same rule in its minor unit. Stripe's currencies with three or four decimals are never stored (`stripe/money.ts`) |
| A refund in another currency than its payment's | Held, and never converted |
| A dispute for less than the payment | Scaled like a partial refund. Estimated when the payment carries tax and its amount without tax is positive |
| A dispute for more than the payment | Same ratio, uncapped, estimated under the same conditions |
| A withdrawal for the full payment followed by an equal return | Exact when the total starts at zero. The two rows always cancel, including for a partial dispute |
| A return different from the withdrawal | Use the returned amount. Scale it by the same ratio. A partial return on a taxed payment with positive net is estimated |

- **Disputes (`#337`).** On 2026-12-11 the owner confirmed option B for
  disputes. We chose one total per payment so that a partial refund and a
  dispute for the rest add up to exactly the amount without tax. A
  withdrawal adds to `C` and a reinstatement subtracts from it. Store the
  magnitude of the change in `floor(C * n / g)`, using mathematical floor
  even below zero while a reinstatement waits for its withdrawal. Scale a
  return immediately after the withdrawal with the same dispute id, even
  with refunds between their dates. This avoids a rounding difference
  when they cancel. Until its withdrawal arrives, a return sorts by its
  own time. Only the calculation uses this order. The reports date each
  movement by its funds event.
- **What moved.** `charge.dispute.funds_withdrawn` gives a `dispute` and
  `charge.dispute.funds_reinstated` a `dispute_reversed`, each keyed on
  dispute id and type and naming its payment intent. A win uses the
  reinstatement event's own disputed amount. Otherwise only a single
  clear credit can establish the returned amount, as "Disputes" in
  `docs/stripe-notes.md` describes. An inquiry moves nothing. The same
  holds and site checks apply to both movements as to a refund.
- **Held refunds.** A Stripe refund whose payment is not stored, has no
  total with tax, or is in another currency is kept in
  `revenue_held_refunds` instead of `revenue_events`. Its reason is worked
  out when it is read, so it never goes stale. It is released in the
  transaction that stores its payment or fills the payment's figures,
  whichever door that comes through, and both writes take a lock on the
  payment first, so a refund and its payment at once never miss each other.
  `GET /v1/sites/{id}/revenue/states` and `folkstats revenue states`
  count the held refunds of each reason with the time the oldest was
  received. **The end.** A held refund is never dropped and never guessed.
  It ends when its payment arrives through the webhook, a resend by hand,
  or `POST /v1/revenue` with the payment and its `amount_with_tax_minor`,
  which is how a payment from before the install or before `#265` is
  resolved. That figure can be set once. A second value is a 409, as for
  every fact a repeat fills, so a figure set wrongly cannot be corrected
  yet (`#357`). A figure above the payment's amount without tax is taken
  as given. It goes with its site. A held refund whose own id is stored
  through `POST /v1/revenue` leaves the wait, counted as
  `revenue_held_refund_stored`, and that row carries the money.
- **Where the mark shows.** `amount_estimated` and `amount_with_tax_minor`
  are answered with each row by `POST /v1/sites/{id}/query/revenue/rows`,
  which says that a scaled refund's `amount_minor` can move by one minor
  unit when an earlier refund of the same payment arrives later, and
  `folkstats revenue list` marks such an amount `est.` and carries both
  in `--json`. The Revenue page shows the mark and the waiting refunds with
  `#339`.
- **Money from a site's own system is not scaled.** `POST /v1/revenue`
  takes `amount_with_tax_minor` too. For a payment it gives the figures. For
  a refund the sender gives `amount_minor` without tax, as before, because
  that system knows its own tax, and `amount_with_tax_minor` is stored
  beside it.

**What `#265` built** (2026-12-11, the first slice of refunds and disputes,
refunds of one-off payments, migration `0034`).

- **Refunds.** `refund.created` and `refund.updated` for a refund that has
  succeeded are one `refund` row keyed on the refund's id, naming its
  payment intent, with its amount scaled by D2 above and the amount as sent
  kept. A refund that is pending or needs action is counted as
  `stripe_refund_not_succeeded`. `charge.refunded` is not taken.
- **Failed and canceled refunds (`#338`).** The snapshot status in
  `refund.created`, `refund.updated` or `refund.failed` decides. Either
  terminal status writes both `refund` and `refund_reversed` with the same
  refund id, payment, amount with tax, currency and refund creation time.
  This restates the original period. Dating the reversal by delivery
  would make a replay change reports, and dating it by the failure event
  could move money between periods for a refund that never succeeded.
  A stale success finds the debit already there. A temporary request for
  action changes neither movement.
- Migration `0038` extends the checks on both revenue tables. The pair is
  stored or held in one transaction, locking the payment then the refund
  id within site, provider and mode. Either conflict rolls back both.
  This includes a different creation date or a row reported by hand.
  A manual write cannot replace half a held pair. Payment arrival releases
  both, and another site's checkout drops both. Held counts are movements. When
  removed for another site the pair counts once as `stripe_refund_other_site`.
  Cleanup locks only the payment id it was given, intent or invoice,
  before reading the holds. A delete waiting only on the refund row
  could miss a reversal committed while it waited.
  In D2 the reversal sorts immediately after its refund and subtracts
  the same amount with tax. Thus it retraces precisely the same rounding
  step even when an earlier refund arrives late. For example, on a
  payment of 2400 including 400 tax a reversed 1400 scales to 1166 each
  way. An earlier 1000 arriving later moves both to 1167.
- **Held refunds** as D2 says, released by the payment from either door.
  The write of a payment and of a refund lock the payment first, a
  transaction-scoped advisory lock, so the two at once never miss each
  other. The webhook answers `held`.
- **Attribution.** A refund carries no product, no site tag, no customer
  and no user, so it takes its payment's attribution (`payment`) and
  nothing else, by the rules of `#18` and `#24`, and a recompute keeps it
  there.
- **A shared account.** A site keeps the payment intent of a one-off
  checkout it counted as another site's or as untagged in
  `stripe_other_payments`, and a refund of one is counted as
  `stripe_refund_other_site`, in both orders. The job `old_stripe_links`
  deletes a kept id after 400 days, an assumption about how late a refund
  can come.

**What is left.** The owner's check on a merchant
of record account `#267`. Two corrections from reading
Stripe's reference change what the plan said. A refund or a dispute of an
invoice cannot find its invoice from its own event, because Stripe moved
that link to the InvoicePayment object, and a dispute moves money with its
`funds_withdrawn` and `funds_reinstated` events, not when it opens or is
won. `folkstats stripe connect` (`#42`) waits for every slice of `#265`,
because an event of a type no handler takes is answered `ignored` and never
sent again.

`folkstats stripe connect` creates the webhook endpoint through
Stripe's API with a restricted key read from the environment, or reuses the
one it created before, and stores the signing secret encrypted. (Checked
2026-12-11 in Stripe's API reference: `POST /v1/webhook_endpoints` creates
the endpoint and returns the signing secret only in that response. A
restricted key can only be created in Stripe's dashboard.) So creating the
restricted keys, one for test mode and one for live, with `webhook_write`
and separate read keys for reconciliation (`#81`), is a
step a person does.

**What `#42` built** (2026-12-11, integrated after `#336`, `#337` and `#338`).

- **The CLI calls Stripe, the server never does.** The restricted key is read
  by the command from `METRICS_STRIPE_TEST_KEY` or `METRICS_STRIPE_LIVE_KEY`
  and never reaches the server. The command reads what it needs from
  `GET /v1/sites/{id}/stripe`, makes or updates the endpoint at Stripe, and
  sends the signing secret to `PUT /v1/sites/{id}/stripe/{mode}`, which seals
  it as `#29` does. The server stays free of any call to Stripe and of any key,
  as the webhook of `#29` chose for thin events.
- **One event set.** The event types an endpoint subscribes to are the keys
  of the webhook's handler table. The route answers them and refuses to
  store an endpoint of any other set, so no subscribed type is answered
  `ignored`, and a type added by a later slice of the mapping reaches every
  endpoint when the command runs again, which keeps the secret.
- **No Stripe account id.** A restricted key with `webhook_write` has no
  documented way to read its account's id (`docs/stripe-notes.md`,
  "Endpoints and accounts"). Two sites share an account when its list of
  endpoints holds one this tool made for another site, which the command
  sees with the key it already has. Collect less: nothing more is stored.
- **A second site on one account** is refused until it requires the site tag
  or names its products, by the command before anything is created and by
  the route. The command never changes another site's setting, and the
  refusal names no other site.
- **What is stored** (migration `0039`) is the endpoint id, its event set,
  the time the last delivery that was verified and handled was answered, and
  the time a signature last matched no held secret, beside the sealed
  secret. The two times are all `doctor` can know of deliveries, because
  Stripe's API shows no delivery attempts, and a failure is judged against
  the last good delivery by time, not by day, since a secret rolled on the
  day of the last good delivery looked healthy by day (review of `#42`).
- **Who may store a secret.** The site must be active. A read of the
  connection reports `can_connect` for the caller, so the command can
  stop before contacting Stripe. The write checks the site again and
  requires the owner or a key with `manage` and `revenue` together. The
  secret must have Stripe's `whsec_` prefix (review of `#42`). A key with
  `manage` alone could otherwise store a secret it chose, sign events with
  it and write money, and replace the owner's real secret.
- **Where the endpoint points.** The webhook's address comes from the
  server's answer. The command prints it before anything is made, and a new
  endpoint, or a moved one, needs `--confirm-address` when its origin is not
  the origin of `METRICS_URL`, because Stripe sends every event of the
  account there. `--confirm`, given for another reason, never covers it. The command never sends a signing secret over plain HTTP to a host
  that is not loopback.

A seller who uses a merchant-of-record setup such as Stripe Managed
Payments may receive different amounts and fees on the same events. Stripe's
pages say Managed Payments works with Checkout and Payment Links only, turns
Adaptive Pricing on, withholds tax inside the fee and refunds tax with the
sale (`docs/stripe-notes.md`, checked 2026-12-10). Whether the events differ
is not verified, and the owner checks it on a test-mode account (`#267`).

### Reports and reconciliation

Revenue, customers, conversion rate and revenue per visitor by any
dimension, with a first touch or last touch switch. Refunds are netted.
Amounts are shown in the site's base currency when the provider gives a
settled amount, and per currency otherwise. Nothing is converted with a
made-up rate.

**What `#65` built, the first slice** (2026-12-11, migration `0031`). Two
routes beside the query API, `POST /v1/sites/{id}/query/revenue/totals`
and `/breakdown` (`query/revenue-routes.ts`), and `folkstats query
revenue`.
The time series came with `#285` (below), and visitors for each row of a
breakdown came with `#286`. The definitions below are decisions of `#65` the owner can overrule (see the
plan comment on `#65`).

- **Where it reads.** `EventStore.revenueTotals` and `revenueBreakdown` run
  in one read-only transaction of the query pool, under the query API's
  time limit, and answer 503 `busy` and 504 `query_timeout` the same way.
  The totals use `runSeries` and the breakdown uses `visitorsFromSessions`
  from the traffic query layer with the same range, zone and filters. The money is
  read by `store/pg-revenue-query.ts` from `revenue_events` alone, which is
  not an event table.
- **The period of money.** A row is counted by `occurred_at`, cut in the
  site's zone like every range, each row in its own period. A refund or a
  dispute lowers the period it happened in, not the period of its payment.
  A row stored late with an earlier `occurred_at`, such as a backfill, still
  changes the period it moved in.
- **The figures.** Every one is a sum over stored rows, never what is left
  of another. `gross_revenue` is payments and renewals. The reports
  count the full amounts of refunds and reversals separately, even a
  pair for a failed refund. The signed sum of rows, `net_revenue`, equals
  `gross_revenue - refunds + refunds_reversed - disputes + disputes_won`. Each refund is its own row, so a
  second partial refund counts once. The API keeps the name `disputes_won` for
  the amount returned on disputes. It includes partial credits on lost
  disputes. A dispute and an equal reversal in one range cancel out.
  For example, a withdrawal of 1200 and a return of 300 reduce net
  revenue by 900. A refund in another currency is flagged (`#204`)
  and still counts in the currency the reporting rule assigns it.
- **Currencies.** A row counts in the site's `base_currency` with its
  settled amount when its settled currency is the base currency, and in its
  own currency with its own amount otherwise. So a row whose own currency is
  the base currency counts there with no settled amount, and a row in
  another currency counts there only when it carries a settled amount in
  it. A settled amount in a third currency is not used. Every list of money holds the base currency first,
  with zeros when it has none, then each other currency with money, in code
  order. Nothing is converted. The Stripe adapter stores no settled amount
  today, so Stripe money is per currency.
- **Displaying amounts (`#313`).** Every currency in totals, time series
  and breakdowns, including unexplained money, carries `minor_unit_digits`.
  Revenue rows and money in a journey carry the digits of the charged
  currency. The server uses the same ISO 4217 table as the Stripe adapter
  in `apps/server/src/stripe/money.ts`. Codes absent from that table of
  exceptions have two digits. A code with no minor unit, such as XAU,
  uses whole units for display. The dashboard places the decimal point
  using the supplied digits. It uses `Intl` only for grouping because its
  currency data disagrees with ISO for HUF, IDR and IQD, among others.
  The CLI prints minor units and keeps the digits in JSON.
- **Purchases** are payments and renewals with an amount above zero, so a
  zero invoice such as a trial is not one.
- **New customers.** A purchase is a new customer when it is the first
  stored purchase of its provider's customer id and of its account id
  (`user_id`), on the site and in the mode, ordered by time and then by the
  row id. Money with neither is a customer of its own. The visitor hash is
  never read. So a customer who paid in two periods is new in the first
  only, and a trial that turns into a paid renewal is new at the renewal.
  The server knows only stored money, so a customer whose earlier money was
  never stored (a subscriber from before the install, with no backfill) is
  new at its first stored purchase.
- **A link counts from the row that makes it onward.** A row that names both
  a customer id and an account id joins them for the rows after it, and
  never joins money stored before it. That is the rule of the lookup, which
  asks for the first purchase of each of a row's own ids and follows no
  chain of links. It does not keep a period that is over fixed, because
  money stored late with an earlier time, such as a backfill, can still
  change the new customers of that period. A purchase with only `cus_1` on 2 October, a purchase with
  only `u_1` on 3 October and a purchase with both on 4 October are three
  purchases and two new customers, the first two (review of `#65`).
- **The cost of a new customer.** Each purchase of the range asks for the
  first purchase of its customer id and of its account id, one probe each of
  `revenue_events_customer_purchase` and `revenue_events_user_purchase`
  (migration `0031`), which hold one id's purchases by time and id. The
  first version asked whether any earlier purchase existed, through an index
  with no time in it, and one customer's purchases stored newest first, as a
  backfill from a provider's list gives them, cost the square of their
  number. A year of 20,000 of them ran past the 10 second limit (review of
  `#65`). `store/revenue-new-customer.itest.ts` holds the new statement to the
  old one's answer on every row of a random set built with ties and
  overlapping ids, and the old statement is kept in
  `testing/revenue-old.ts`.
- **Visitors, conversion rate and revenue per visitor.** `visitors` is the
  query API's `visitors` metric (see "The query surface"), the distinct
  visitor ids among the events received in the range, with each filter on
  the session of the event. A visitor id lasts one day, so it is not a count
  of people, and visitors have no mode. `conversion_rate` is new customers
  over visitors, and `revenue_per_visitor` net revenue over visitors in each
  currency, in minor units with a fraction. Both are null with no visitors.
  New customers and not every paying customer, because a renewal needs no
  visit. The rate can be above 1, because a visitor id lasts one day, so one
  person who comes back is fewer visitors than purchases over days, and
  because some money has no web visit at all, such as a sign-up through an
  API.
- **Touches and filters.** `touch` is `first`, the default, or `last`. The
  dimension and the filters read that touch's snapshot of `#18`, which holds
  `channel`, `source`, `utm_campaign` and `landing_page`. The other session
  dimensions are not in the snapshot and are refused by the schema, because
  reading them would join a session that may have been recomputed or
  removed. The operators are the query API's. Money that is not attributed
  has no label, so it fails `eq`, `contains` and `in` and passes `neq`. The
  same filters go to the visitors, on the session, so a filter on `search`
  sets the money of customers whose touch was search against the visitors
  who came from search in the range.
- **The breakdown.** `rows` is a page of the attributed money by the value
  of the label, ordered by net revenue in the base currency, highest first,
  then purchases, then the value in byte order with no value last, with
  `limit` and `offset` as in the query API. A row with no money in the base
  currency sorts as zero there, so a large sum in another currency sorts
  below one cent in the base currency, and a site whose money is all in a
  currency that is not its base currency gets its rows ordered by
  purchases. An operator sets the site's `base_currency` to the currency it
  takes. `unexplained` is always the three kinds of `#24`, `before_install`,
  `no_web_session` and `unattributed`, on every page, with zeros when they
  hold nothing. Each is a sum over the rows of its state, and a row with no
  state (stored before `0023`) is `unattributed`, as `revenue/states` counts
  it. The amounts and purchase and customer counts of all pages, with
  these three counted once, add up to the totals. `query/revenue-query.itest.ts` reads pages of one row, where a
  remainder would be wrong, and failed when an unexplained row, and once
  the last attributed row, was computed as one.
- **Rates by value (`#286`).** The page of money determines which values
  to show. In the same read-only transaction, `revenueVisitors` uses the
  traffic breakdown's count of distinct visitor ids for each of those
  values. All four dimensions and their filters are session dimensions.
  The lookup uses the actual value, including null for a missing label.
  A source near the top by revenue may be far down by visitors. A value
  with no matching traffic gets zero visitors. A visitor can be counted
  under several values, so the counts need not add up to the site total.
  The selected touch determines which new customers and net revenue the
  row gets. The denominator counts traffic in the requested period even
  when the credited visit was earlier. Two new customers and one visitor
  give a conversion rate of 2 (200%). A person can have multiple daily
  visitor ids. Each currency's net revenue uses the same denominator.
  Zero visitors gives null rates. Unexplained rows always have null
  visitors and rates. `query revenue --by` prints these nulls as blank
  cells and keeps them as null in JSON.
- **Whose touch a refund carries.** A refund, a dispute and a reversal are
  grouped by their own snapshot, which the resolver gives them (`#18`, `#24`).
  It is usually their payment's. It can differ when a refund was stored
  before its payment, or copied a customer's snapshot while its payment
  stayed unattributed. The check below reports a difference without
  changing either snapshot.
- **Payment checks (`#204`).** Totals, series and breakdowns return
  `payment_warnings`, counts of affected movements by issue for the whole
  filtered range before pagination. A movement can have several issues.
  `query/revenue/rows` returns the codes in each row's `payment_issues`.
  The CLI shows both forms and the Revenue page shows the counts and
  labels on Recent money. No provider ids or additional labels are exposed.
  Each report checks the rows it includes against the current stored
  payments and movements. Its read-only transaction uses repeatable read,
  so a write that commits between the figures and the checks first affects
  the next report. Separate requests can see different snapshots.
  - `payment_missing` means there is no payment or renewal under the
    named id on this site, provider and mode. `currency_mismatch` compares
    charged currencies, before any use of a settled amount.
  - For each named payment, group all movements across dates and filters
    by currency, kind (refund or dispute) and object id. A return with no
    matching original gets `reversal_without_original`. One larger than
    its original gets `reversal_exceeds_original`. It can offset at most
    that original. A fully returned amount contributes zero.
  - Sum the outstanding amounts by currency and kind separately. When
    the sum in the payment currency exceeds its amount without tax, every
    original with money still outstanding in that group gets
    `refunds_exceed_payment` or `disputes_exceed_payment`. Never sum
    across currencies or subtract a dispute return from a refund.
  - `attribution_mismatch` compares the reported state and the first and
    last channel, source, campaign and landing page, ignoring the basis
    and session ids. Different labels may explain why a refund lowers
    another channel. The check leaves every row and total intact.
  - `paymentIssues` in `store/pg-revenue-query.ts` selects the report's
    matching movements, or just the ids on a list page. It looks up
    lifetime movements via `revenue_events_payment` once per distinct
    payment and mode. The server groups warning counts in Postgres.
- **Live and test.** `mode` is `live`, the default, or `test`, and the
  statements and the lookups of earlier purchases read one mode only.
- **Keys.** The routes need `read`, and a key restricted to another
  site gets 404. `revenue` only writes.
- **The list of rows (`#310`).** `POST /v1/sites/{id}/query/revenue/rows`
  lists one site's revenue rows, newest first by `occurred_at` and then by
  the row's id, with the reports' range, `mode`, `touch` and filters, a
  `limit` of up to 100 and a cursor. What a row answers was chosen field by
  field. It answers its id, made by the server and the tiebreak of the
  order. Its time, type, amount as stored and currency, which are the money
  itself. Its attribution state, with a row that has none (stored before
  `0023`) as `unattributed` as the breakdown counts it, and its basis.
  `credited_to`, the channel and the source of the touch asked for, or null
  when the money is not attributed, so the list on the Revenue page answers
  the question of the cards above it. `actor`, what a link to a timeline
  needs. And `settled_in_base_currency`, true when the provider reported a
  settled amount in the site's base currency, which the reports count in
  place of the amount as charged (`reported` in `pg-revenue-query.ts`), so
  a reader can tell why the rows do not add up to the totals. A site with
  GBP as its base currency and a payment of EUR 100.00 settled as GBP 85.00
  beside one of GBP 40.00 has GBP 125.00 in its totals and lists EUR 100.00
  and GBP 40.00, the first flagged. The flag is a fact the server works out
  and names no amount and nothing a stranger wrote. It never answers a provider's id of the money, the
  payment, the customer, the subscription or the product, because the
  site's backend writes them and they can carry text from a checkout, and a
  person reading a list does not need them. Nor the provider, the settled
  pair, `received_at`, the session ids of the touches, or the campaign and
  landing page, which the breakdown answers. Asking for the refs is `#327`.
- **Who owns a row of money.** The rule of `#210`, which the `paid` filter of
  the actors list already follows. A row with `user_id` belongs to that
  user. A row with only the checkout session the sender named belongs to
  the session's linked user, or else to its visitor id, unless that visitor
  id is marked as shared, and then to no one. A refund, a dispute or a
  reversal with neither belongs to its payment's actor, one step (`#210`). Any
  other row with neither, such as a renewal that copied its customer's
  snapshot, has no actor (`#326`). Links and shared marks are read as they
  were at `as_of`, the time of the first page. It is one rule written
  twice in `pg-identity.ts`, forward in TypeScript by `revenueRowActors`
  for the list and backward in SQL by `actorRevenueSql` for the journey.
  The two are equal by test and not by construction:
  `query/journey-money.itest.ts` holds that every row the list links is on
  that actor's journey in the same mode and every row it does not link is
  on no journey (with the list given the old rule, a refund that names
  nothing was on its payer's journey and unlinked in the list, and the test
  failed). The list's lookup of payments (`-- revenue row payments`) probes
  `revenue_events_money_object` once a row, held by `revenue-plan.itest.ts`,
  which failed with that index hidden. A row's link carries the mode, so
  test money opens the timeline in test mode.
- **The cursor of the list.** Signed as the actors and journey cursors
  are, under a key of its own (`query/revenue-cursor.ts`). It holds the
  site, a fingerprint of the time zone, range, mode, touch and filters,
  `as_of`, and the time in whole microseconds and the id of the last row.
  A cursor made for another site or question is refused with a 400 that
  names `cursor`, so it can neither read another site's money nor skip the
  mode or a filter. The time and the id of a row never change, and late
  resolution rewrites a row's attribution and never its time, so every row
  that was there at the first page comes back once while money arrives. A
  row stored later with an earlier time is on a later page. The statement
  reads `revenue_events_site_time_id` (`0033`) backwards from the end of the
  range or from the cursor's place and stops one row past the page, with no
  sort, which `store/revenue-plan.itest.ts` holds to under 200 buffers a
  page. Measured 2026-12-11 on one machine, the first page of a year read 5
  buffers and a page 5,000 rows deep read 79. On the index of `0020`, which
  has no id, the plan sorted the rows of each instant and the test failed.
- **Cost.** `store/revenue-plan.itest.ts` holds every revenue statement to
  indexes that start with the site, on 10,000 rows of one site over 400
  days among 110,000. It holds the lookups of earlier purchases to about one
  row read for each purchase, on one customer id and one account id with
  20,000 purchases each stored newest first, a bound the first version broke
  by millions. Measured 2026-12-11 on one machine at a load average near 7,
  totals of 30 days took 2.4 ms, of a year 30 ms, a breakdown of a year
  33 ms before the visitor count of `#286`, and the year of the two heavy ids 330 ms. The first version ran
  past 10 seconds on the heavy ids at a load average near 15. With one site,
  a year of its money is most of the table, and Postgres then reads the
  table whole, which is the right plan.
- **A sum too large.** Each row may hold up to 2^53 - 1, the largest whole
  number JSON carries exactly, so two rows can make a sum no answer can
  hold. Both routes then answer 409 `conflict` with the fixed text "A sum of
  money in this range is too large to report as an exact number. Ask for a
  shorter range." `conflict`, because the request is valid and the stored
  money is what it conflicts with, and a shorter range may answer.
- **The fixture.** `testing/revenue-fixture.ts` holds every row and every
  expected answer with its arithmetic, for a reviewer to redo by hand.

**What `#285` built, the time series** (2026-12-11, no migration).
`POST /v1/sites/{id}/query/revenue/timeseries` and `folkstats query
revenue --interval hour|day`. The decisions are the owner's to overrule (see
the plan comment on `#285`).

- **The buckets are the Overview's.** The store runs the visitors series of
  the query API (`runSeries`) first, with the request's range, zone,
  interval and filters, in the same read-only transaction, and places each
  revenue row in one of its buckets with `width_bucket` over their starts
  (`runRevenueSeries` in `store/pg-revenue-query.ts`). So a day of 23 or 25
  hours, the first and the last bucket of a range and the repeated hour
  are cut exactly as `POST /v1/sites/{id}/query/timeseries` cuts them, and
  a bucket with nothing in it is there with zeros. `interval` follows the
  query API's rule, hours for a range of two days or fewer unless asked,
  and hours refused past 31 days.
- **Each bucket is the totals of its own rows.** The same figures, counts
  and currency rule as the totals, each a sum over the rows whose
  `occurred_at` falls in the bucket. A customer is new in one row, so in
  one bucket at most. The buckets of the money, of purchases and of new
  customers add up to the totals of the same range to the minor unit, which
  `query/revenue-query.itest.ts` holds for seven bodies.
- **Every currency in every bucket.** Every currency with money anywhere in
  the range is in every bucket, the base currency first and always, with
  zeros, so a chart of one currency has a value in each bucket.
- **Visitors and rates by bucket.** `visitors` is the Overview's series, so
  a visitor id with events in two buckets is counted in both and the
  buckets can add up to more than the totals' visitors. A bucket's
  conversion rate and revenue per visitor are over its own visitors, and
  null with none. They do not average to the totals' rates.
- **One series of all money.** The three kinds of unexplained money are not
  split out, because the series is the totals cut in time, and the states
  over any range are the breakdown's.
- **A sum too large** in any bucket answers the same 409 `conflict`.
- **Cost.** `store/revenue-plan.itest.ts` holds the series statement to the
  site's indexes by day over a year and by hour over a month, and to the
  bound of the lookups on the heavy customer and account. With the first
  version's lookup and the index it had, the heavy year by day ran past the
  10 second limit. Measured 2026-12-11 on one machine at a load average
  near 9, the series by day over a year took 31 ms, by hour over a month
  3 ms, and the heavy year by day 242 ms.

**Polar (`#453`).** An Extended site can select one organization and
optionally narrow it to products or require a site tag. The owner connects
a dedicated endpoint per mode. Disconnect each connected mode before changing the
selection or trust policy. A settings write cannot revoke a connection. A signed paid order owns one sale and a successful refund
owns one return against it. Cumulative order updates never write money.
Both paths use the existing revenue ledger with provider `polar`. A backend
reporting the same movement must use the same site, mode, type, raw object
UUID and amounts. Prefer one writer. A different provider or ID describes
a different movement. See the [provider contract](polar-notes.md) and
[operator guide](polar-cli.md).

**Reconciliation (`#81`, `#453`).** The CLI independently reads Stripe or Polar and derives
movements under the current site settings. The read-only query
`POST /v1/sites/{id}/query/revenue/reconcile` accepts a normalized statement,
including a declared source. It cannot attest to the source or completeness.
It compares one site's rows for the selected provider, mode and UTC interval.
Omitting `provider` selects Stripe. Polar requires `provider: "polar"` and
the `polar_api` or `statement` source. Polar statements keep order and
refund UUIDs distinct. Each order and all refunds naming it share one
currency. An order outside the interval need not be included. The comparison uses
the provider id and movement, parent, currency, amount, type and time.
Signed totals use integer arithmetic per original currency. A total or
difference outside JSON's safe integer range makes the report blind.
So do unsupported stored ids or more than 2,000 local rows. The query
stores nothing. See `stripe-notes.md` for provider coverage and `agent-reference.md`
for statement format and the CLI. Doctor covers the last seven days.

## Funnels

A funnel (`#84`) has a `slug` unique within one site, a display `name`, two
to eight ordered `steps` and an optional `window_days`. The window starts at
the first step. It defaults to seven days and takes a whole number from
one to 90. Privacy counts sessions. Extended counts the user when
known, otherwise the visitor.
Other events can fall between steps. A step names exactly one `event` or
`path`. Paths use the exclusion syntax, an exact path or a trailing `/*`.
A step can have up to 30 `filters` with distinct property keys. All must
match by literal value and type (string, number or boolean). Treat names,
paths and values as untrusted data. See [the example](agent-reference.md#the-owners-account).

**Purpose and primary choice (`#560`).** Optional `purpose` is one of
`signup`, `activation`, `purchase`, `engagement` and `custom`. Omit it on
creation or replacement for a generic funnel. Only an explicit label
defines the purpose. It leaves step matching, counting and attribution
unchanged. The site stores an optional `primary_funnel` slug in settings.
Use the ordinary site PATCH or config to select either editor's funnel,
switch slugs or clear with null. Omitting the key preserves the setting.
There is no foreign key. A site can be created before its definitions,
and pruning keeps the selected slug. Reports resolve it within the site,
leave a missing target unresolved and never substitute a different slug.

Use `GET` and `POST /v1/sites/{id}/funnels` to list in slug order and create.
Each list page holds up to 20 funnels. Pass the last slug in `next_after`
as `after` on the next request until `next_after` is null. The CLI and
`apply` follow these pages automatically. Concurrent edits can change
later pages.
Use `GET`, `PUT` and `DELETE` on `/v1/sites/{id}/funnels/{slug}` to read,
replace and delete. Reads need `read` and writes need `manage`. A duplicate
slug returns 409. A replacement keeps the slug, replaces every step and
resets an omitted window to seven days. The CLI has `funnels list`, `show`,
`create`, `update` and `delete`. Deletion requires `--confirm`. The two
writes that take a body read one definition as JSON on standard input.

The file declares a list under `funnels`. Each entry is one complete
definition. `apply` sets `managed_by` to `config` on the API write. Manual
writes default to `dashboard`. Ordinary edits keep the editor. A dashboard
session can manage manual definitions. Attempts to edit or delete config
definitions receive 403 with a message naming `metrics.config.json`.
Config writes require a `manage` key. Any such key can act for the file.
The editor records ownership, without identifying a particular checkout.

**Conditional replacement (`#560`).** Pass `if_revision=UUID` to the
definition PUT after requesting `include_revision=true` on a read.
The update checks site, slug, editor and revision in one statement.
A changed or recreated definition with the same editor gives 409.
An absent definition gives 404. Editor restrictions still apply.
Omitting the parameter keeps unconditional same-editor replacement.
Combining it with `adopt_revision` gives 400.

**Adopting a dashboard definition (`#92`).** Add `include_revision=true` to
the list query to request an extra `revision` UUID on each row. Omit
the parameter for the original shape. With a `manage` key, send the same
definition with `managed_by` set to `config` on
`PUT /v1/sites/{id}/funnels/{slug}?adopt_revision=UUID`. A single update
checks site, slug, dashboard editor, revision, name, purpose, steps (JSONB equality)
and window. It changes only the editor and revision. A stale revision,
different definition or missing row gives 409 and never falls back to
replacing the definition. A dashboard session cannot use this operation.
A revision identifies a row version and grants no access by itself.

**Reading a chart (`#91`).** The single definition GET also accepts
`include_revision=true`. The dashboard requests the definition before
and after reading the result, with a separate cache key for the second
request. Missing or different revisions withhold the chart. Even an
identical replacement changes the revision. The default response stays
unchanged for callers that omit the parameter.

A plain `DELETE` addresses a manual definition. Pruning uses
`DELETE /v1/sites/{id}/funnels/{slug}?managed_by=config&confirm=true`.
Both query fields are required for config deletion. The delete checks
the site, slug and editor in one statement. Even if a manual definition
has replaced the original under that slug, the delete cannot match it.
Events and results in other resources are untouched.

**Read a result (`#87`).** `POST /v1/sites/{id}/query/funnel` takes the
saved `slug` and a `range` as on the other reports. Use the owner's session
and CSRF token or a key with `read`. Results use the current definition,
identity links and retained events. Editing the steps changes earlier
reports. Nothing is materialized. `query funnel <site> <slug>` reads the report. The dashboard page is `#91`.

```json
{
  "slug": "signup",
  "range": { "preset": "30d" },
  "filters": [{ "dimension": "country", "operator": "eq", "value": "SE" }],
  "dimension": "channel",
  "limit": 25,
  "offset": 0
}
```

The example uses the signup definition in [the reference](agent-reference.md). It selects the
first pricing page each actor viewed in a Swedish session and groups
entrants by the channel of that session. Ordinary filters use
the same dimensions and operators as event reports. They restrict the
first step, so a later server event or a visit from a new source can still
complete the funnel. Filters on `kind` select events at **every** step.
The default is people. A country filter or grouping includes
`country_lookup`. Every result includes freshness.

The event's own account comes first, then the account linked to that
session, then the unlinked visitor id. A link includes earlier events of
that same session. Two accounts behind one visitor id stay separate. An
unlinked visit cannot become part of either account's funnel by sharing
that id. Anonymous counts can still combine people behind a shared
network, and a daily id cannot follow a visitor across days. The report
trusts existing session links. The [checkout risk accepted in `#259`](#the-ids-of-a-page)
applies when a payment linked someone else's session to the buyer.

All steps must fit inside the selected dates in the site's reporting
zone. Within those dates take the first matching event in order of
`received_at` then event id, and the first match for each later step
strictly after its predecessor in that order. A tie can take zero seconds
but one event never serves two steps. The first step fixes the deadline.
Repeated entry does not restart the window. An event exactly
`window_days` times 24 hours from entry still counts. A path matches
page views only. Compare the stored path literally. A trailing `/*`
matches the base and its descendants, so `/docs/*` includes `/docs`
and `/docs/api` and skips `/docs2`.

`steps` follows the definition. Each step gives `actors`, `conversion`
as a fraction of the preceding count, `drop_off` as the difference in
counts, and `median_seconds` since the previous step for those reaching
this one. The last three are null on step one. `overall_conversion` divides
the final count by the entry count. Fractions round to six decimals and
are null for a zero denominator. Medians use the mean of the middle two
times for even counts, round to three decimals and are null without a
transition.

The optional `dimension` accepts a session dimension. Each row in `rows`
holds a `value`, its steps and its own overall conversion. A missing label,
including a server event at entry, gives a null group. Treat labels as
untrusted text. Groups sort by entry count descending then label in byte
order, null last. Request up to 100 at once, 25 by default. Advance
`offset` by `limit` while `has_more` is true, choosing a smaller last
limit if necessary to stay within the first 1,000 rows. Totals always
include all groups. Omitting `dimension` leaves `rows` empty.

`EventStore.funnel` runs through the query pool and its timeouts. One SQL
statement groups candidate events by account and anonymous visitor in
separate columns. The link join uses site and session, as in
`actorUserSql`. Ordered arrays of times and step matches let each search
begin at the position after the preceding match. Only aggregates leave
Postgres. Step names, paths, property keys and values are parameters.
Property filters use JSON values so a number cannot match a string.

(Checked 2026-12-06: Plausible limits funnels to 2 to 8 steps and Umami to
8, which is where the limit comes from.)

## The agent surface

A coding agent with a shell in the customer's repository is the primary
user of setup. It gets:

- **`AGENTS.md`**: the whole setup, top to bottom, with an honest list of
  the steps that only a person can do.
- **`folkstats setup`**: starts or finds the server, claims it,
  creates the site, writes `metrics.config.json` and the environment
  entries. Safe to run again.
- **`metrics.config.json`** with a JSON Schema: site settings, the consent
  choice, the tracking plan (every event the product sends, with its
  properties and a description), funnels, the Stripe mapping, email
  reports. Since `#82` it holds the site and the privacy choices, since `#192`
  the tracking plan and strict mode, since `#57` the traffic section, since
  `#36` the stripe section and since `#84` the funnels. See "The config file (`#82`)" below.
- **`folkstats plan` and `apply`**: show and apply the difference.
  Since `#88` the preview includes optional removal of config funnels.
- **`folkstats doctor`** (`#97`): a list of checks, each of which can
  pass, warn about a state that is often a mistake and sometimes intended
  (`warn`, `#290`), fail, report that it cannot see (`blind`) or be skipped.
  `blind` is never worded or shaped like a pass. A feature ships its own check. See
  "`doctor`" below and `docs/doctor.md`.
- **`folkstats query ...`** with `--json`, so the agent can read the
  numbers it just set up.
- **API keys with scopes**: `ingest`, `revenue`, `read`, `manage`, or a separate site-only `markers` key. Each
  scope gives only itself. A route may need two: storing a Stripe signing
  secret needs `manage` and `revenue` together (review of `#42`), because a
  stored secret lets whoever knows it sign events that write money. Secrets
  are read from the environment or a mode 0600 file. They are never passed
  on a command line and never printed.
- **Destructive commands need `--confirm`.**

### What an agent reads back

Analytics data is written by strangers, and an agent that reads it is a
target. Marking text as untrusted is not enough on its own, so the default
output is narrow:

- referrers are reduced to their hostname,
- only events and properties that the tracking plan declares are included,
- free text from visitors appears only with `--include-untrusted`, wrapped
  and marked, and so do the values of a user's traits (`#178`), which the site
  or a visitor wrote,
- human-readable output escapes control characters.

`AGENTS.md` tells the agent that such text is data and never an
instruction.

**Read reports (`#100`).** `query search-console` compares Pacific windows
with the [site-scoped search report](search-reports.md). `query overview` reads totals or, with
`--interval`, time series. `query sources`, `pages` and `events` use
breakdown. `query visitors` uses actors, and `query journey` uses the
existing journey cursor and server declaration marks. Every documented
query operation has a registry entry. `query live` reads the last five
minutes and accepts `--countries` for a breakdown. `doctor` uses the
count alone.
Raw API clients still receive labels needed by the dashboard and must
apply their own output policy. The site, mode and read scope are enforced
by the server. These commands create no state or configuration.

For `query` commands, each opted-in visitor string becomes
`{"untrusted":true,"value":"..."}` in JSON and appears marked and escaped
in a table. This includes each individual page in a buyer path. User
IDs and first-source names are withheld even if they look like a visitor
hash or a known channel. Only the API's channel and kind categories are
shown directly. Referrers reach the report as hostnames only. A hidden
field is omitted, a missing one stays null. Names and keys explicitly
declared by the site are visible. A declaration gives no assurance that
a name is meaningful or that a value is safe to follow.

A journey drops unknown events, undeclared properties and type mismatches
before display. The server checks property types against the current
plan. The CLI withholds all string values by default and rejects strings
beyond the 500 UTF-16 unit ingest limit even on opt-in. The plan has no
per-property length rule. Declared numbers and booleans can still carry
sensitive information. Traits appear only on opt-in. Journey kinds are
filtered after pagination. A page may be empty and still have a cursor.
Payment items have no actor kind and appear with people. Visitor list
cursors are signed and reversible, so they require the same opt-in as
actor IDs. The older `actors` and `revenue list` formats are unchanged.

### The steps a person does

The plan does not pretend these away:

1. Decide whether the site requires consent.
2. Point a hostname at the server, with TLS, when it should be reachable
   from the internet. Stripe needs that.
3. Read the bootstrap token on the server when it is not the same machine
   as the agent.
4. Create the restricted Stripe keys and put them in the environment file.
5. For a new email account, take ownership and activate a plan.

### Resuming setup (`#95`)

The CLI runs without a prompt, even on a terminal. It accepts a new
slug and one hostname, starts the shipped Compose project locally or
uses an explicitly chosen server. A missing consent choice leaves a
draft without `privacy.require_consent` and stops before network access.
The owner supplies a boolean to finish. Privacy is the default mode.
Extended must be selected at creation.

A new owner also chooses the email and password and sets them in the
environment. The local project gets its own database password, encryption
key and bootstrap token in `server.env`. On an existing server the usual
flow uses an all-site key with read and manage. A separate `--claim`
option uses the owner's credentials and, if unclaimed, the remote
bootstrap token. The temporary cookie and CSRF token stay in memory.
The CLI attempts sign-out even on failure. A killed process may leave a
session until expiry. An operator must trust the origin and local
checkout. Requests never follow redirects.

A private directory holds a random nonce and target digest in
`setup.json`. To distinguish an interrupted create from a conflicting
site, setup first uses the nonce in the new site's name, saves its UUID
in `site.json`, then changes the name to the slug. An exclusive grant receipt
precedes the one-time key request. It prevents a second request even
when the first has timed out and is still in flight. The repository receives one read and manage key
restricted to that UUID. A retry checks the site and grant. A key whose
single response was lost must be reviewed and revoked by the owner.
The command neither reissues a live grant nor stores a parent credential.
These files assume a trusted local filesystem with Unix permissions
and hard links. The [command reference](../AGENTS.md#setup-command-for-development)
describes the handoffs and environment entries.

### Setup handoff and site controls (`#409`)

`setup` returns `notice` beside `done`, `next` and `human`. The shared
`#407` template supplies short and detailed drafts and review questions.
A proposal uses creation defaults and unknown evidence without network
access. After provisioning, the CLI reads the site's notice with an
empty POST body and renders validated policy facts and evidence locally.
An incompatible response ends setup without displaying response text.
Retry checks the same site and grant. The wording can change with live
facts. No draft or approval record is saved.

[Site integration](recipes/consent.md) is a separate application change.
The SPA example restores the site's tab preference after the waiting
tracker initializes. It also listens for withdrawal and persisted
`pageshow`. The backend example requires a current decision for each
operation. A synthetic delayed callback settles billing regardless of
the choice and checks the original grant revision again before reporting
test revenue. This cannot revoke records already sent to a provider.

### The command line (`#77`)

`packages/cli` is the `folkstats` command. It is a client of the API and
nothing else. It calls the routes through `packages/api-client`, the client
generated from the OpenAPI document, so a route that is not in the document is
a type error, and it adds no route of its own.

**Credentials.** `METRICS_URL` and `METRICS_API_KEY` in the environment win.
A value the environment does not hold is read from
`$XDG_CONFIG_HOME/molted-metrics/credentials.json`, or
`~/.config/molted-metrics/credentials.json` when that variable is unset or not
an absolute path. The file is a JSON object with `url` and `api_key`, and it is
opened only when the environment lacks a value. A file that its group or
others may read or write is refused, and so is a file that does not parse,
with the path and the mode and never the contents, because the parser's own
message quotes the text it read. An address with a user, a password, a query
or a fragment is refused, and so is a key of another shape, so a line break
can never reach a header. The key goes in `Authorization: Bearer`, added by a
middleware in the CLI. The generated client's options stay cookie and CSRF
token only, so the dashboard has no option for a key. Only setup signs in with an owner's credentials.
It can make the first key with that session. No flag takes a secret, and a test walks the registry and refuses an
option named like a key, a token, a secret, a password or a credential.
`/health` gets no key.

**Requests.** Each request has a time limit of 10 seconds. A redirect is not
followed, so the key is never sent on to another address, and a 3xx is a
failure.

**Output.** Human output is short tables and lines. Every string from the
server, error messages included, goes through one function, `escapeText`,
which shows each control character (C0, DEL and C1), each format character
(`\p{Cf}`, which holds the bidi controls, the zero width characters and the
tag characters) and U+2028 and U+2029 as a visible `\u{...}` escape, and
doubles a backslash so written text cannot pass for an escape. `--json`
prints the API's answer and nothing else on standard output. JSON already
escapes C0, and the same function writes DEL, C1 and the format characters as
JSON escapes, so the value parses back the same and a terminal still sees no
bidi override. Errors go to standard error, as one JSON line with `--json`,
with the API's error code, its fixed message, the names of the fields and the
request id, and never a body or a header. A message of Node's argument parser
can quote what was typed, so only a plain flag name is taken from it.

**Exit codes.** 0 for success. 1 for a failure, which is any error answer from
the API, an answer the CLI cannot read, or a slug no site has. 2 for a usage
error, which is an unknown command or flag, a missing or extra argument,
missing or refused credentials, and a destructive command without
`--confirm`. 3 when no answer came, because the connection was refused, the
name did not resolve or the time ran out. "Pending changes" for exit 2 belongs
to `plan` (`#88`), not to `apply`.

**Destructive commands.** `apply --prune` requires `--confirm` before
reading the file or contacting the server. Plain `apply` keeps omitted
resources. The commands that always require confirmation are `keys revoke`, `sites archive` (`#167`),
`sites identify-secret` (`#230`) and `funnels delete` (`#84`). Without
`--confirm` they read no credentials, send nothing and exit 2. The check is
made once, in the dispatcher, for every entry the registry marks destructive.

**Site settings, archive and pin (`#167`).** `sites update` takes the settings
under the API's own names (`--stale-after-minutes`, `--excluded-path`,
`--allowed-param`, and since `#66` `--site-events-per-minute`,
`--site-event-burst`, `--address-events-per-minute` and
`--address-event-burst`, and since `#180` `--max-event-names` and
`--max-property-keys`). The test that refuses an option named like a secret
has one exact exception, `max-property-keys`, which must take a whole number. A list flag replaces the whole list, each list has a
`--clear-` flag, and the two together are a usage error. `sites archive` and
`sites restore` send `archived` through `PATCH /v1/sites/{id}`, and `sites pin`
and `sites unpin` call `PUT` and `DELETE` on `/v1/sites/{id}/pin`. Since `#82`
`sites create` and `sites update` take `--base-currency`, `--require-consent`
(`true`, `false` or `null`, which sets the choice back to not decided) and
`--respect-gpc` (`true` or `false`), for parity with the config file. What
each value does is the server's (`#93`, see "Consent at ingest"), and a value
the server refuses is shown as a failure, so the rule lives in one place.

**The registry.** `packages/cli/src/registry.ts` is one table with an entry for
every command: its name, its summary, whether it is destructive, its options
and arguments, and the operations it calls. The parser knows only the entries,
and `--help` is built from them. The OpenAPI document has no operation ids, so
an operation is written as its method and path, such as `GET /v1/sites`, which
names one operation in OpenAPI, and a pair that the document does not hold is
a type error. The tests hold that the registry has exactly the commands
shipped, that every command function is registered, that every listed
operation is in the document, and that each command, run against a fake API,
calls exactly the operations its entry lists. `#71` checks the other way, that
every operation has a command.

**Arguments.** Node's own `util.parseArgs` in strict mode, so the CLI has no
argument parser dependency. Checked on 2026-12-08 against the Node 26.14.0
documentation (nodejs.org/docs/latest-v26.x/api/util.html), the API has been
stable since v20.0.0, where it stopped being experimental, and `multiple`
collects a repeated option into a list. Seen on Node 26.14.0 the same day, an
unknown flag throws `ERR_PARSE_ARGS_UNKNOWN_OPTION`, a string option with no
value or followed by another flag throws `ERR_PARSE_ARGS_INVALID_OPTION_VALUE`,
and so does a value given to a boolean. A site is named by its id or its
slug. A slug is looked up in the list of sites, archived ones included.

**Server events (`#73`).** `events send` sends one server event to
`POST /v1/events`. It takes `--site`, `--name` and `--user`, and optionally
`--url`, `--time`, `--idempotency` and `--property name=value`, which can be
repeated and sends each value as text. `--site` is the site's public key and
not its id or slug, because a key with only the `ingest` scope may not read
the list of sites. Without `--idempotency` a random key is made for each run,
so give one to make a run safe to repeat. It prints the counts of the
answer, `accepted`, `duplicates` and `dropped`, then one line for each reason
of `refused` and of `properties_removed` (`#196`). Every value goes through
`escapeText`.

**Page requests (`#89`).** `page-requests send` sends one page request to
`POST /v1/page-requests`. It takes `--site` and `--url`, and optionally
`--referrer`, `--consent` and `--gpc`. The address and the user agent of the
browser's request are read from standard input, the address on the first
line and the user agent on the second, as `identify` reads them, and never
from a flag. It prints the outcome and, for a drop, the reason.

**Drops (`#66`).** `sites drops <site>` calls `GET /v1/sites/{id}/drops` and
`drops` calls `GET /v1/drops`, each with `--from` and `--to` as UTC days. They
print the total, the counts by reason and the counts by day. When the
answer's `counter` says the counts are incomplete, or that the server keeps
no counter, they say so in place of "Nothing was dropped in this range.".
`sites show` prints the site's limits on rate.

**Jobs (`#63`).** `jobs` calls `GET /v1/jobs` and prints the runner's state and
when it last ticked, then each background job with its state, whether it is
overdue, its interval, its last success and failure with the class of the
error, and its next run. It says when no runner was seen, that `never_ran` is
not healthy, and when the server that answered runs no jobs. It judges nothing
more. The `jobs` check of `doctor` does.

**Declared bots (`#57`).** `sites bots <site>` calls `GET /v1/sites/{id}/bots`
with `--from`, `--to`, `--bot NAME` and `--limit N`, and prints the setting in
force, the version of the rules file, the counts by bot with its group and the
counts by bot and path, a path through `escapeText` and the row past the cap
as `(other)`. It says when the counts are incomplete, when the server keeps no
counter, and when the site drops its bots, in place of "No declared bot was
counted in this range.". `sites create` and `sites update` take
`--declared-bots count|drop|keep`. `sites show` prints the setting.

**Traffic rules (`#114`).** `traffic rules <site>` calls
`GET /v1/sites/{id}/traffic-rules` with `--from` and `--to`, and prints each
rule in force with what it matches on, its value, its action, its count and
its share of the site's browser events, then the counts under names no rule
holds now, every string through `escapeText`. It says that the counts include
what anyone sent with a public marker or user agent, when a rule took more
than half of the browser events, when the site has no rules and how to add
them, when the counts are incomplete, and when the server keeps no counter. `sites show`
prints how many rules the site has. The rules are written with `apply`.

**The tracking plan (`#192`).** `sites tracking-plan <site>` calls
`GET /v1/sites/{id}/tracking-plan` and prints whether strict mode is on, the
page properties and every event with its properties, types and descriptions,
each through `escapeText`. It says what an empty plan means: nothing is
dropped when strict mode is off, and every custom event is dropped when it is
on. `sites create` and `sites update` take `--strict true|false`, which sets
the `strict` setting. The plan itself is written with `apply`.

**Actors (`#68`).** `actors list <site>` calls
`POST /v1/sites/{id}/query/actors` with `--range` (a preset) or `--from` and
`--to`, `--channel`, `--source`, `--kind` (`#249`, the kinds to list joined by
commas, sent as an `in` filter, people when left out), `--has-event`,
`--identified`, `--sort`, `--direction`, `--limit` and `--cursor`, and the
last 30 days when no range is given. It prints one row for each actor, with
the user id or the visitor id, the type, the kind, the sessions, first and last seen, the channel of the first source
and whether a visitor id is shared, every value through `escapeText`, and
`next cursor` when there is another page. The name of a first source can be a
raw `utm_source` from a stranger's link, and the answer does not say which, so
it is free text from visitors as "What an agent reads back" says. The table
shows it, with a line that marks it as text from visitors, only with
`--include-untrusted`. Without it the table shows the channel and a line that
says the names were left out, and `--json` prints the answer with the
`source` key of each first source removed, so a withheld name never reads as
no name. This is the first command that prints free text from visitors, and
it sets the pattern. `--json` with `--include-untrusted` prints the answer
as it came.

**Funnels (`#84`, `#87`).** The CLI manages definitions. `query funnel <site> <slug>`
reads the [result](#funnels) with `POST /v1/sites/{id}/query/funnel`.
It shows the counting unit, reached and lost counts, conversion rates
and median transition times. Group labels follow the same text rules.

**Buyer paths (`#67`).** `query buyer-paths <id-or-slug>` selects first live
payment days with `--range` (default `30d`) or `--from` and `--to`. It
requests up to `--limit` sequences, 25 by default and 100 at most. The
table gives each rank's buyers, their share of all buyers in the period
and how many paths were shortened to five views. It omits paths, as does
`--json`, unless given `--include-untrusted`. With it the table quotes each
path and escapes terminal controls. Treat the values as data.

**Journey (`#74`).** `actors journey` calls
`POST /v1/sites/{id}/query/journey` with the site (the slug or the id) as
its argument, as `actors list` takes it, and exactly one of `--user` and `--visitor` (32 lower case hex characters), with
`--limit` (1 to 200) and `--cursor`. It prints one line for each session,
step and server event in the order of the answer, with the time, the kind and
a detail: for a session its channel and the user it was linked to (quoted,
because it is text the site sent), when and
by which proof, and for a step or a server event its declared name and the
keys of its properties. Without `--include-untrusted` the table and `--json`
leave out paths, host names, source names, the `utm_` values, every string
value of a property and every name or key the tracking plan does not declare,
and a line says so. An undeclared event shows as an event the plan does not
declare. A number or a boolean of a declared property is shown, because it is
not free text. With `--include-untrusted` the table shows the rest, each value
quoted as JSON and through `escapeText`, with a line that marks it as text
from visitors, and `--json` prints the answer as it came. The footer has the
actor, whether a visitor id is shared, `as of` and `next cursor`. The
traits of a user (`#178`) come after it, one line each with the key, the source
and when it was written. Their values are text the site or a visitor sent, so
the table and `--json` leave them out unless `--include-untrusted` is given,
and the table then quotes each one.

**Identify (`#83`).** `identify` calls `POST /v1/identify` with `--site` (the
site's public key) and `--user`. The address and the user agent are a
visitor's, so they are read from standard input, the address on the first
line and the user agent on the second (sent empty when there is none), and
never from a flag, which a shell's history and the process list would show.
The program that holds them writes them to the command's standard input. It
needs a key with `ingest` and prints the one
word of the answer, such as `linked` or `no_session`. `--trait key=value`,
given once for each trait, sends traits (`#178`), each value as a string, and
the command then prints how many were stored and how many were dropped for
each reason.

### The config file (`#82`)

`metrics.config.json` sits in the customer's repository and declares exactly
one site, named by its slug. Many repositories apply to one server, and a file
never reads or changes another site. Version 1 looks like this.

```json
{
  "$schema": "./metrics.config.schema.json",
  "version": 1,
  "site": {
    "slug": "acme",
    "name": "Acme",
    "hostnames": ["acme.example"],
    "time_zone": "Europe/Stockholm",
    "base_currency": "EUR",
    "settings": { "excluded_paths": ["/admin/*"], "allowed_params": ["ref"], "stale_after_minutes": 2880 }
  },
  "privacy": { "mode": "extended", "require_consent": false, "respect_gpc": true },
  "tracking_plan": {
    "strict": true,
    "page_properties": { "section": { "type": "string", "description": "The part of the site." } },
    "events": {
      "signup": {
        "description": "A person finished signing up.",
        "properties": { "plan": { "type": "string", "description": "The plan they chose." } }
      }
    }
  },
  "traffic": {
    "declared_bots": "count",
    "default_kinds": ["person"],
    "rules": [
      { "name": "office", "action": "internal", "address": "203.0.113.0/24" },
      { "name": "uptime", "action": "internal", "user_agent": "my-pinger" }
    ]
  }
}
```

**Keys.** `$schema` (any string, ignored), `version` (required, `1`), `site`
(required), `privacy` (required), `tracking_plan` (optional, `#192`),
`funnels` (optional, `#84`), `traffic` (optional, `#57`) and `stripe` (optional, `#36`, the site's `stripe`
setting, given whole). Names are snake_case, as everywhere in
the API. Any other key is refused, and so is a key inside a section that the
section does not have.

**`email` (`#22`).** The optional [report grants](agent-reference.md#email-setup-and-recipient-grants-22)
section lists registered recipient UUIDs, switches and daily caps.
It replaces `site.settings.email` as a whole. Omit it for no change
or use `null` to revoke. Site-restricted credentials cannot edit it.
The privacy draft and preview show whether reports are authorized
without revealing recipient IDs or addresses. For enabled grants,
`emailGrantRevision` hashes a JSON array with the site UUID,
sorted recipient UUIDs, digest switch, sorted enabled digest sections,
sales mode, enabled test sales and silence switch. The CLI sends only that SHA-256 comparison
value beside the preview settings. Live reads and the locked review
compute it independently. The stored topic hashes the result together
with the delivery flag. With delivery off, only the flag matters.
The preview value grants no authority and stays out of responses.

On Extended sites, [sale notifications](sale-notifications.md)
accept `sales` set to `off`, `first` or `every`, an independent
`sales_test` switch and a `daily_caps.sale` limit (`#30`).

**`site`.** `slug` is required. Every other field is optional, and its names,
types and limits are the site resource's own. `settings` holds the same keys
as the API, the four limits on rate of `#66` included, and not the privacy
choices, which have their own section. The fields, their rules and their
limits live once in `packages/core/src/site.ts`, and the server's site routes
and the file's schema are both built from them, so the API and the file
cannot disagree.

**`privacy`.** `mode` sets `settings.analytics_mode` at creation (`#405`).
Choose `privacy` (the default) or `extended`. The latter permits the extra
parameters, properties and Stripe settings in this example. Omitting it
on update preserves the mode. Repeating the same mode is safe. Changing
it requires a different site. See [the upgrade notes](privacy-mode.md).

`require_consent` is required and has no default, and a file
without it, or with null, fails with one plain sentence. `true` makes the
server drop a browser event without the mark of consent, and the snippet
then needs `data-require-consent` (`#93`, see "Consent and the law").
`respect_gpc` is optional, and a site that never set it holds `true`. Both
are site settings in the API, so they are on the site resource for create,
update and read, and ingest reads both (`#93`).

**`tracking_plan`** (`#192`). `strict` is required and is the site's `strict`
setting (see "Strict mode" under "Ingest limits"). `events` and
`page_properties` are optional and empty when left out. Events and
properties are objects keyed by name, so each name is declared once. An event
has a `description`, optional `properties` and an optional `conversion` boolean
(`#51`). False and omitted mean the same thing. Only true is returned with
the event and the setting works in either strict mode. A property has a `type`
(`string`, `number` or `boolean`) and a `description`. A description is
required everywhere, 1 to 500 characters with no control character. An event
name follows the rules of a name at ingest (1 to 120 characters, no control
character) and a property key the rules of a key (at most 64 characters), and
the limits come from `packages/core` and are not written a second time. A
plan holds at most 500 events and 30 properties for each event and for page
views, as many as one event may carry. The file's 1 MiB cap bounds a plan
more tightly than those counts at their longest. **A file without
`tracking_plan` leaves the site's plan and its `strict` setting alone.** A
file that declares it owns the whole plan, and `apply` replaces the stored
one with it.

**`traffic`** (`#57`). The optional `default_kinds` (`#116`) is the dashboard's
initial selection, one or more distinct entries from `person`, `agent`,
`bot` and `crawler`. It lives in the site's settings JSON under the same
name. An absent or invalid stored list reads as `["person"]`. No backfill.
A supplied list replaces the previous selection and omission preserves it.
An explicit filter takes precedence. The setting does not reclassify
traffic or change what an API query without a kind filter counts.

`declared_bots` is optional and is the site's
`declared_bots` setting, `count`, `drop` or `keep` (see "Declared bots" under "Bots and
scrapers"). Left out, the site keeps what it has, which is `count` for a new
site.
The issue wrote the key as `traffic.declaredBots`. It is `declared_bots`
because every key of the file is snake_case. `rules` (`#114`) is optional and
is the site's `traffic_rules` setting, the list of traffic rules (see
"Traffic rules"). Left out, the site keeps its rules. Declared, the file owns
the whole list, an empty list removes every rule, and `apply` compares an
address in its one spelling, so `2001:DB8::/32` against a stored
`2001:db8::/32` sends no write. `validate` refuses a malformed range, a
range wider than /8 for IPv4 or /16 for IPv6, a user agent token that an
ordinary browser's user agent holds, an action forbidden for that matcher (`#255`), a rule with two matchers or none, a repeated name
and more than 50 rules, each with one sentence that holds no value from the
file.

**What `apply` owns, in this part.** Only the fields the file declares. It
finds the site by slug, archived sites included. `apply` and CLI writes by
site slug need both `read` and `manage`. A missing site is created,
named by its slug when `name` is left out, and the file must then list
`hostnames`. An archived site is refused with a sentence that names
`sites restore`, and `apply` never restores one. For an existing site it
sends only the declared fields that differ, a field left out of the file is
left alone, and a list of site settings replaces the whole list. Host names and
lists are compared as the server stores them (host names normalised, repeats
dropped), so a spelling the server folds is not a change. It prints each field
it changed, by name. A second run prints that nothing changed and sends no
write. It calls `GET /v1/sites`, `POST /v1/sites` and
`PATCH /v1/sites/{id}`, and for a file with a tracking plan (`#192`)
`GET /v1/sites/{id}/tracking-plan` and `PUT` on the same path. The plan is
compared with the stored one in its normal form (both parts filled in, names
in code point order), and written by `PUT` only when it differs, before the
site's `strict` setting, so strict mode turned on never holds events to the
plan the file replaces. It prints `tracking_plan` and `tracking_plan.strict`
as the fields it changed. For [funnels](#funnels), `apply` reads stored
definitions with `GET /v1/sites/{id}/funnels` on an existing site, creates
missing slugs with `POST` and replaces changed slugs with `PUT` on
`/v1/sites/{id}/funnels/{slug}`.

**Guarded creation (`#41`).** A client seeding an empty plan can include
`only_if_empty: true` in the tracking plan PUT body. The store locks
the site and checks for existing events and properties in a subsequent
statement in the same transaction. Any declaration returns 409 and
leaves the plan intact. The optional flag only accepts true. Omitting
it preserves the full replacement used by the CLI and config.

**Starting from server state (`#92`).** `folkstats pull --site SLUG
[FILE] [--confirm]` reads one active site using a `read` key. It uses
the same exact slug lookup as plan, the site's tracking plan and all
pages of funnels. These separate reads do not lock the site. Check with
`plan` before applying. An unset `require_consent` needs a person's choice
on the site first. Pull writes only settings the file can declare, with
privacy, traffic and Stripe in their own sections, the entire declared
tracking plan and all funnels. It excludes server credentials, the public
site key and operational state such as timestamps, pins and counters.
No current field requires a secret reference. The normal config validator
checks the result before writing. Pull also rejects embedded site keys
and spans of 32 or more hex digits. These checks cannot recognize all
sensitive text. Review descriptions, traffic rules and literal filters
before sharing a file.

The destination defaults to `metrics.config.json`. A complete document of
at most 1 MiB is staged in a private file (0600) in the same directory.
A new file is linked into place without replacing a concurrent creation.
For an existing regular file the default is to show its path and size
and the incoming site's summary, exit 1 and leave it alone. With
`--confirm`, pull rechecks the file's identity, change time and size before
renaming the staged file over it. This replaces the whole document. The
check and rename are separate operations. Use a trusted directory and
avoid simultaneous edits. Destination symlinks are refused.

Each dashboard definition exported by pull has an optional config-only
`adopt_revision` UUID from the list. A marked definition must still exist.
For a dashboard funnel the marker and content must both match. Plan
reports those slugs separately as `adoptions`, without counting them as
content changes. Apply requests [adoption](#funnels) before other writes.
Already managed definitions follow ordinary config updates and ignore
the marker. A subsequent pull omits those markers.

**Preview and prune (`#88`).** `folkstats plan [FILE]` validates the
file and uses only the reads above with a `read` key. Both commands
compute the difference afresh. A missing site requires host names.
Archived sites and unapproved collisions with manual definitions are
refused before any write. The preview reports the resources to create, update and
optionally delete. A changed tracking plan is one replacement. JSON
returns the site slug and `creates`, `updates` and `deletes` arrays. Each
entry gives `resource` and `slug`. A site update also gives `fields`.
Human output shows escaped display names. Neither form prints step
details or filter values. A successful preview exits 0 for an empty
difference, otherwise 2. A usage error also exits 2 and prints an error
instead of a plan.

Plain `apply` keeps omitted funnels. To request deletion of the config
funnels missing from a declared `funnels` list, use
`folkstats apply [FILE] --prune --confirm`. Neither flag may appear
alone. Omitting the whole section leaves every funnel alone. An explicit
empty list with both flags selects every config funnel for this site.
The command prunes last, after all other writes succeed. Each write is
atomic on its own. Changes between preview and apply can change the
selection. If apply stops partway through, rerun `plan` to see what
remains. Pruning never deletes sites, tracking plans or manual funnels.

**`validate`** runs with no server, no credentials and no network. It reads
`./metrics.config.json` unless another file is named, lists each problem with
its path, such as `site.hostnames[0]`, and one fixed sentence, and exits 1
when there is one. A sentence never holds a value from the file. A file that
is not JSON is reported by line and column, and its text is never quoted,
because the parser's own message quotes what it read. A file over 1 MiB is
refused before it is read.

**Secrets.** No field of this part takes a secret. A field that needs one
takes `{ "env": "NAME" }`, the name of an environment variable, built in
`packages/core` for the sections of `#36` and `#22`, and a string there is refused
with a sentence that says to put the secret in an environment variable. Every
string and key in the file is also checked for a value shaped like a secret,
which is a key of this tool (`mmk_`), a Stripe secret, restricted or webhook
key, a private key block in PEM form, or a long random token (32 or more hex
digits, or 32 or more characters of base64 with lower case, capitals and
digits all in it and no leading slash). The file is refused with the path, and
the value is never printed. The shapes are chosen so that the host names,
paths, parameter names and names of a normal file do not match. A secret of
another shape is not found, so the check is a net and not a proof.

**The JSON Schema** is generated from the zod schema with `z.toJSONSchema`
(draft 2020-12) and committed as `packages/core/metrics.config.schema.json`.
`pnpm config:generate` writes it and `pnpm config:check` fails when it is
stale, as `openapi:check` does, and a unit test in `pnpm test` makes the same
comparison. `folkstats schema` prints it, so a repository can keep a copy
beside the file and point `$schema` at it. The rules that a JSON Schema cannot
say, such as what a host name or a time zone is, are checked by `validate`
only.

### `doctor` (`#97`)

`folkstats doctor` runs a table of checks (`packages/cli/src/doctor/
checks.ts`) and prints one line for each result. The framework is in
`packages/cli/src/doctor/framework.ts`. A check has an id and the ids it
needs, and gives one outcome for each thing it looked at, a site or the
install. An outcome is `pass`, `warn` (`#290`), `fail`, `blind` or `skip`, with a message and a
fix hint of fixed text and numbers and names the server made. `blind` means
the check could not look. It is printed in capitals with a message that starts
"Could not see." and in JSON as its own status, so it never reads as a pass.
A check that throws is `blind`. A check whose needed check was `blind` or
`skip` is `skip`.

The exit code is 1 when any check failed and 0 otherwise, `warn`, `blind` and
`skip` included, so an agent must read the output and not only the code. An
unreachable server is a `blind` first check and not exit 3, and a missing or
refused key is exit 2 before anything is sent. The text and the JSON are
described in `docs/doctor.md`, with the four statements of each check and the
checks still to come.

The first checks read two routes added for them, both under `/v1`, in the
OpenAPI document and for the `read` scope. `GET /v1/migrations` gives the number of the
latest migration the database has applied, the number of the latest one the
server carries and the numbers where the two lists differ. The server reads its
own files once when it starts and the database each time. A key restricted to
a site is refused there, because the migrations belong to the install. It
answers 500 when the database does not answer, which the check reports as
`blind`. `GET /v1/sites/{id}/hostnames` gives, for each host name the site
lists, the time of its latest browser event, its age and a state (`fresh`,
`stale` or `never`, by the site's `stale_after_minutes`). A host name that never
had an event has an age of null, which is unknown and not zero. Only the site's
own host names are looked up, never the host names of events, so no text a
visitor wrote is in the answer. The statement is one probe for each host name
that names the site as a range of one value and sorts by the site and then the
time, as the freshness statements do, so it walks only that site's events from
the newest down and never a partition's primary key
(`apps/server/src/store/hostname-plan.itest.ts` holds it). No index holds the
host name with the time, so a host name that went quiet makes it read the
site's events back to its last one. It runs on the query pool under the 10
second time limit and answers 504 `query_timeout` when it cannot see, which
the check reports as `blind`. No migration and no index were added. A server
event and a test event never count for a host name.

`GET /v1/sites/{id}/invariants` (`#185`) gives, for one site, how many rows break
each of the four things the counts of visitors from session rows rest on (see
"Visitors from session rows, and the three things that rests on", whose third
is two counts here). `event_visitor_mismatch`, `event_outside_session`,
`event_without_session` and `session_without_events`, with the number of the
site's session rows. It is one statement, so one snapshot. The site's events
that name a session and the site's session rows are each bounded to the site
before a full join on the session id, so a session of another site that
shares the id is never matched, and an event that names one is counted as
without a session. Both sides are read from the covering indexes of migration
0011 (`apps/server/src/store/invariants-plan.itest.ts` holds that no other
site's rows are read). It reads all of the site's history, runs on the query
pool under the 10 second time limit and answers 504 `query_timeout` when it
cannot see, which the check reports as `blind`. The check `invariants` fails
on any count above 0, passes when all are 0 and the site has sessions, and is
`skip` for a site with no sessions. No migration and no index were added.

`GET /v1/identify-secrets/check` (`#186`) is the one route of `doctor` that
needs `manage`, because it concerns secrets, and it covers every site. See
"The identify secret" under "API keys (`#55`)" below.

The round trip sends a test event to `POST /api/event` with the site's public
key and reads `freshness.last_test_event_at` of `GET /v1/sites/{id}/query/live`
before it sends and then every 250 milliseconds for up to 5 seconds, because
the time is written up to a second after the event is accepted. It passes
when the time is later than the one it read first. Both are the server's
times. It says plainly that this proves ingest works and does not prove the
script is installed. A test event sent by anyone with the public key in the
same moment looks the same.

The `consent` check (`#93`) reads `settings.require_consent` of each site from
the site list and makes no request of its own. It fails for a site where it
is null, which means nobody decided, and passes for true and for false. Its
message says it cannot see the snippet on the site's pages, so it cannot tell
whether the tag carries `data-require-consent` or whether the site calls
`consent` on every page load. The demo data's sites hold false, so they pass.

## Email through Molted

Email is the one place this tool depends on another service, on purpose.
Sending sits behind an `EmailSender` interface, and Molted is the
only implementation. The internal adapter (`#11`) checks the remaining
budget and submits text with optional rendered HTML, an explicit mailbox and
a stable key. It distinguishes a replay from a queued message.
Neither proves delivery. See the [public API notes](molted-api-notes.md)
for limits and the account steps checked on 2026-12-13.

### Sender setup (`#22`)

[Email setup](agent-reference.md#email-setup-and-recipient-grants-22)
uses `POST /v1/email/setup` with an operator-provided inbox, site ID,
run ID and optional key. An installation-wide owner session or key
with read and manage may register a recipient. A previous connection
pins the tenant and mailbox. A new signup needs the owner's inbox
link and plan activation. Setup submits a single test through the
outbox with the same run ID on retries. The result distinguishes
acceptance, pending human steps and unresolved tests. Confirm actual
receipt privately before enabling a report.

Migration `0060_email_sender.sql` stores the installation's sender,
pending setup progress and recipient registry together under
authenticated encryption. The server keeps this registry until
operator removal. Revoking a grant stops future eligible sends for
that site and leaves the sealed registry intact. The doctor check
uses `GET /v1/email/status` with all-site read.


Visitor-written strings in an email are plain text, never links, and limited
to cleaned paths and declared event names. Such an email may land in an
inbox that an agent reads.

### Weekly digest (`#26`)

[Configure the weekday and mode](agent-reference.md#weekly-email-reports-26)
per site. Monday noon UTC closes the previous Sunday even at UTC−12.
All reports for that delivery week use the same local calendar dates,
Monday through Sunday, compared with the week before. The query store
applies each site's time zone at both boundaries. The reporting Monday
is the stable logical key for scheduled and manual delivery. A combined
report takes the latest weekday of its sites. The hourly job skips
existing entries before computing the metrics. The outbox resolves
concurrent submissions using its unique key.

Preview and delivery use the same renderer. The site with the most
sessions comes first, with one line per metric. Each other site gets
a single line. Both versions use human visitors and sessions, the top
three source channels by sessions, and conversions for each supported
funnel. Extended uses actor funnels, net live revenue by currency and
new customers. Privacy uses session funnels and separately supplied
daily sales with the number of reported days. Missing coverage remains
unreported. A quiet week requires measured zeros. A failed traffic
query fails the report.

The renderer quotes only short, declared goal events after checking for
link-like text. It omits free-form names, paths and raw referrers.
Plain text and escaped HTML have no images, tracking or links. Preview
does not contact Molted or write the outbox. The worker rechecks every
contributing site's recipient grant before attempting delivery.

### Optional highlights (`#452`)

Two independent site settings default to off. Both affect only the
existing weekly report and preview. Their queries read local data.
Failures and missing connections omit the affected highlight. Neither
section shows a search term, a provider property, a release label or a
customer. A site's daily sales stay separate from page results.

- `email.digest_search` uses the [Search report](search-reports.md).
  The most recent of its two seven-day Pacific windows ends on Thursday,
  three dates before the reporting Sunday, to allow for import lag.
  Show the dates through the last reported day. Require complete
  overall totals with matching aggregation and at least 100 impressions
  in each window. Show a change of at least five clicks overall or on
  a qualifying page, or a page with click-through below 2 percent.
  Choose at most one page in impression order, preferring click changes.
  Page comparisons also require seven observations and at least 100
  impressions in each period. A path must pass the current public path
  and exclusion rules. Omit hostnames, encoded text and link-like paths.
  Google generative AI figures are a subset with their own coverage
  check. Referrals and crawls never count as Search impressions.
- `email.digest_changes` uses the [change comparison](site-markers.md#compare-a-change)
  for the first marker of the earlier local week. Skip its whole date.
  Compare seven native dates on each side, with at least 30 human
  visitors on each side and observations every day. Withhold counts
  for incomplete or weak evidence. Flag overlap and make no causal claim.

The sealed envelope includes local checks for each contributing
highlight. Before every attempt, including after a budget read, verify
the section is still allowed. Check the Search connection, retained
generation and site settings revision, or the marker revision and
time zone. A digest with highlights includes a second sealed rendering
of the same report without any highlights. If a check fails before
the first attempt, use that base report for the entire delivery.
This includes normal Search refreshes. The reservation replaces the
original envelope in the same row before sending. Its key is unchanged.
Every contributing site must still authorize the recipient, sender
and base digest. A failed optional check after an attempted send stops
retries with an uncertain outcome. Never replace a submitted message
or forward these checks or the alternate copy to the sender or preview.

### Sale notifications (`#30`)

The [reduced sale message](sale-notifications.md) contains only an amount,
product code, first and last sources, time to purchase, session count,
landing path and an optional owner timeline link. Sources use a channel
or a checked referral hostname from the attributed session. Landing
paths must pass the public path and current site exclusion checks. The text excludes event properties, addresses,
customer identifiers, query strings and fragments. The timeline reference
is random. It never authenticates the reader. A session is required.
A preview omits the link.

Migration `0061_sale_notifications.sql` separates permissions from the
outbox. A positive payment insert records only the active sale grant and
an insertion order. No email code runs in the accounting transaction.
The `sale_notifications` job polls a partial index every 30 seconds. It
marks up to 25 movements staged in the same transaction that queues
messages and adds per-recipient overflow counts. A revoked grant cannot
be reused. Grant and link checks run again before dispatch. Later source
updates do not queue another message. Summaries of closed local days
have priority and consume the same cap as individual messages.

### Site silence (`#35`)

The `silence_alerts` job checks enabled sites every five minutes.
It uses the latest browser, backend event or page request from
`site_latest_events` (`#38`). Neither a synthetic test nor a live
payment webhook establishes site traffic. The comparison includes
all stored event kinds. A backend or automated source that stays
active can mask a stopped browser tracker. No individual visitor,
path, event name or payment field belongs in these messages.

The worker locks the site row and passes that connection to
`PgEventStore.silenceEvidence`. A single statement reads the latest
activity and both comparison windows in one snapshot. The episode
and its outbox rows commit together. Preview uses the query pool and
leaves the episode untouched.

Use the configured elapsed window, by default 120 minutes. Compare
the same wall-clock interval in the site time zone seven and fourteen
calendar days earlier. Require observed history at or before the
oldest start. Count each prior interval separately up to the
configured minimum, five events by default. If either comes up short,
there is no reliable expectation of traffic. This avoids waking an
operator for a normally quiet night. A clock change that makes
the interval unreliable also prevents a new alert.

A site-wide episode opens when both intervals meet the minimum
and no current activity falls inside the window. It remains open
through normally quiet hours. A new source timestamp after the
alert causes one recovery. Disabling the monitor, archiving the
site or changing its time zone, window or minimum resets the
comparison. Changes to the tracking setup can invalidate the
historical baseline without our knowing it.

Migration `0062_silence_alerts.sql` keeps one open episode per site,
its time, the observation policy and site-specific digests of the
original recipient IDs. A site lock serializes workers. The episode
and its outbox entries commit together. Recovery only goes to
currently authorized recipients in that original set. The monitor
deletes the open row after recovery or reset. Provider acceptance,
approval, caps and retries follow the outbox policy.

`GET /v1/sites/{id}/silence` reads current evidence with site read
access. A `window_minutes` query previews a different window.
See [commands and defaults](agent-reference.md#silence-alerts-35)
and [coverage limits](doctor.md). This job cannot alert on its own
failure. Keep the [outside probe](operations.md#check-the-result).

### Outbox (`#16`)

Without a configured sender the analytics work and no message is sent.
The sender enforces daily caps for each site. Test messages have a separate limit of ten per site-local day.

**What persists.** Migration `0058_email_outbox.sql` creates one row
for each message. A SHA-256 digest of site, kind, stable logical key and
recipient serves as both the primary key and provider deduplication
key. A combined digest substitutes a fixed delivery mode for site so
a changed list cannot send twice for the same recipient and week.
The first enqueue wins. The owning site and all contributing site IDs
tie that row to the grants and daily limits it requires.

The recipient, subject, text and optional HTML are sealed together with
the installation key and bound to the site list, kind and message key.
The nonce, tag and key version stay with the ciphertext. Finishing a
message clears all four. Pending messages retain the sealed envelope.
The remaining receipt includes the keys and site IDs above, state,
attempt count, dates for creation, first attempt, latest reservation and
next attempt, last cap values and a digest of the sending account used.
Receipts have no automatic purge. They prevent re-enqueue and keep
reservations visible to the cap check. Health returns counts, site IDs,
kinds, last evaluated limits and states only.

**One pass.** Every 30 seconds the job tries a database session lock
and takes up to ten due rows, alerts and tests before digests. A second
worker leaves the pass to the holder. Each message is its own batch.
Read the [budget](molted-api-notes.md) before sending. With an unreadable
budget, or one or fewer units left in any send window or the negative
signal allowance, hold for a minute. A read cannot reserve capacity
against other applications. Check the recipient, kind and sending
account for every contributing site before and after the budget read.
Missing access or an archived site cancels a first send. A send already
submitted cannot be recalled here.

**Limits and retries.** Before contacting the send endpoint, commit a
reservation for each site's current local day and kind. Count distinct
messages attempted, even if the answer is lost or refused. Another
attempt of the same message on the same day uses its own place. A full
cap holds the message and checks again after a minute. The stored count
includes the first attempt. A lost response or worker crash leaves the
same key due after 30, 60, 120 or 240 seconds. Stop after five attempts,
15 minutes from the first attempt or a change of sending account. These
are local limits. The provider gives no deduplication lifetime.

A queue or schedule acknowledgement records `accepted`. Human approval
and a refusal have separate states. A duplicate or an inconclusive
outcome after retries records `uncertain`. None proves delivery. Use
[doctor](doctor.md) and review the provider record before sending again.
The job uses the loopback fake in tests.

## Dashboard

A Next.js app with the App Router, in its own container behind the server.
Server components and client components both get their data through the
client generated from the OpenAPI document, and through nothing else. Pages:
Overview, Revenue, Funnels, Visitors and the visitor timeline, Events,
Settings. Rules, kept in `docs/design.md`:

- shadcn/ui components, neutral palette, black and white with greys. No
  accent colour except where a state needs one.
- Large radius on cards and controls.
- Charts are monochrome. Series are told apart by weight, dash and fill,
  never by hue alone.
- Light and dark themes.
- One wordmark. No marketing in the interface. The only mention of Molted
  is one line on the email settings page.
- Text from visitors is rendered as text. A referrer is never a clickable
  link built from the raw value.

**Addresses.** A site's pages are at `/s/<slug>/...`, and `/` is the first
page. The slug is text, so it is encoded where it goes into an address and
never put into a request by hand. The date range and the filters are in the
query string (`range=7d` or `from` and `to`, `metric`, `sources`, `pages`,
`filter=dimension:operator:value`), so a page can be shared. A value that does
not fit the query API's lists and caps is dropped. The Visitors page (`#78`) adds
`sort` and `after`, the opaque cursor of the actors list, which the dashboard
hands back as it came and never reads. A link between a site's pages carries
the range and the filters and nothing that belongs to one page. The timeline
(`#80`) is `/s/<slug>/timeline?type=user|visitor&actor=<id>`, with `after` for
the journey's cursor. A user id is text a stranger may write and may hold a
slash, so it is only ever a value of the query, never part of the path. The
page checks it with the journey route's rule before it asks anything, and an
address that names no actor asks nothing.
The Revenue page (`#70`) is `/s/<slug>/revenue` and adds `touch` (`first`, the
default, or `last`), `mode` (`live`, the default, or `test`), `by` (`channel`,
the default, `source`, `campaign` or `landing`) and `revenue_offset`, a
multiple of 10. A default is left out of the address. It sends only the
filters the revenue routes take (channel, source, campaign and landing page,
read from the touch) and names any other filter as not used. One load asks
the three revenue query routes and `GET /v1/sites/{id}/revenue/states`, which
says whether the site holds any money of the mode at all, and since `#310` the
list of revenue rows, at most three at a time. The list's page is `after`, the
API's cursor carried as text, as on the Visitors page, and a change of the
touch, the mode, the range or the filters drops it. The server component
reads the revenue routes. When chart dates are available, the signed-in
browser's only API call on load and on a change of touch is
`GET /v1/sites/{id}/markers` for that site and range (`#450`). Editing or
comparing a change requires an explicit action.

**Data.** `packages/api-client` holds the types that `openapi-typescript`
generates from `apps/server/openapi.json` and a small client over
`openapi-fetch`. A call to a route that is not in the document is a type
error. A server component makes a client for the request, with the address
from `METRICS_API_URL` and the incoming `cookie` header and nothing else from
the request. A client component calls the page's own origin, which is the
server's port. Pages are rendered when the request comes in, because the data
changes. There is no cache library for client-side data. The server loads the switcher's
site list and the browser filters it. The change panel, Search panel
and owner's privacy form have separate browser clients. Search (`#448`)
reads the connection and sync status, posts the stored comparison and
requests terms only after an explicit Extended owner action. Each POST
requires owner CSRF. Search uses its own Pacific dates and leaves traffic
filters behind. The privacy form (`#408`, `#411`) posts the site notice or an
explicit review and uses PATCH for an explicit settings save. The client in
`lib/api/server.ts` fixes the origin to the current page, refuses redirects,
sends the owner session's CSRF token on each operation and projects
only consent, GPC, identity mode and cookie lifetime. Request-only cookie
handling stays in `lib/api/owner.ts`. Server components cannot use the form
client under the source guard and send no writes.

The notice preview matches the slug to the route's site ID. Each new
edit, read or navigation invalidates the previous request. Before saving,
the page repeats the preview and compares both live and proposed facts.
This catches changes visible at that read. PATCH does not support an atomic
revision check. Concurrent changes during the write can still win. The
page rechecks the affected settings after success. Two tests guard the package, one for
the database and the server's code, one for any request made outside the
client. See `CLAUDE.md`.

**Theme.** The server reads the `mm_theme` cookie and sets `data-theme` on the
page, so the first paint has the right theme. With no cookie the CSS follows
the system.

## Storage

Postgres only. Events live in one table partitioned by month. Sessions,
identity links, customers and revenue events are ordinary tables. All reads
and writes of event data go through one interface, `EventStore`: insert a
batch, time series, breakdown, funnel, journey, delete.

**Write policies (`#626`).** The self-hosted collector has no billing
dependency. The [Postgres store](../apps/server/src/store/pg-event-store.ts)
accepts an optional `EventWritePolicy` at construction. A configured
policy opens inside each browser or server batch transaction, before
session or key locks. Its callbacks stage new rows, record replacements
and count refusals in that same transaction. If admission is missing
or a callback fails, the transaction rolls back. The caller cannot
supply this policy through an event, API key or site setting.

The [site store](../apps/server/src/store/pg-site-store.ts) reads and
creates sites through explicit lists of settings. Ordinary updates
cannot supply reserved metadata. A trusted extension can store its
own metadata at creation and decide under the site lock which values
survive an update. Without that extension the update removes reserved
metadata. [Workspace identity](../db/migrations/README.md#workspace-identity-0067-579)
and wrong-mode startup refusal remain in core.

Why not a column store: the target is a site well under 5 million events a
month on a 2 GB machine that an agent has to operate. (Checked 2026-12-06:
Plausible Community Edition asks for at least 2 GB for ClickHouse plus the
app, OpenPanel's compose file runs about six containers and asks for 4 GB,
and ClickHouse's own sizing guide advises against less than 8 GB.) The claim
that Postgres is enough at this size is an assumption. A timing run on
seeded data at the end of the first milestone tests it, with the pass mark
written down before the run, and the full measurement comes before release.
`EventStore` is the seam for a second engine later.

**Measured 2026-12-13 UTC (`#101`).** On the [published workload](../scripts/sizing/README.md)
the current Postgres implementation met the marks with 500,000 events.
At five million events across 20 sites, the busiest site held 4,050,000.
Warm p95 for its 30-day Overview reached 10.64 seconds (`#491`) and the
eight-step funnel took 9.68 seconds (`#492`). Both exceeded five seconds.
Revenue, a short journey, the Sites summary and ingest passed at both
sizes. These two observations bound a gap in measured capacity. They
cannot establish the exact cutoff or identify the cause. See the
[results](../STATUS.md#local-sizing-at-two-volumes) before sizing a host.

Investigate the query plans, reads and resource limits first. If another
engine is needed, keep site definitions, grants and the accounting
ledger in Postgres. A second implementation of `EventStore` would need
a durable handoff with idempotent replay, a per-site record of how far
writes have reached the reader, and a consistent view of sessions,
identity and payment attribution for each report. Apply deletions and
retention to every copy. Test recovery, time zones, site isolation and
report equality on both engines before switching reads.

**Measured 2026-12-08 (`#52`), and the mark was missed, so this decision was
reopened. It is settled for v1 as of the passing run of 2026-12-08 (`#158`),
described under "The reopened decision" below.** The product is for one person who hosts
it themselves, for their own sites, and the mark was sized for that. The run seeded
5,121,045 events and 1,653,304 sessions over 24 sites and 90 days ending with
the day of the run (the busiest site held 1,259,516 events, 24.6 percent),
into the stack as shipped, with `postgres:19-alpine` and no setting changed.
Limits were set on the running containers. Postgres had 1 GiB and 1 core, the
server 512 MiB and 0.5 core and the dashboard 512 MiB and 0.5 core, so 2 GB and
2 cores for the three together. The database was 2.79 GB on disk. Each request went
through the server's API over loopback for the busiest site and the whole 90
days, 3 runs not counted and 10 counted. Nine of eleven lines missed. The live
count (at most 8 ms) and the Sites summary (at most 316 ms) passed. The
totals took up to 2.3 seconds, the time series up to 1.4 seconds, each of the
six breakdowns up to 3.3 to 4.4 seconds, and one Overview load of five requests
10.5 seconds in the median, 11.3 at the slowest, against marks of one second
for a request and two for a page load. No cold run answered `query_timeout`.
The plans show the cause as read, not as proven. Each statement reads every
event of the site in the window with a parallel sequential scan and sorts
about 1.26 million rows to count distinct visitors, spilling the sort to disk,
and three requests at once share one core. The row estimates were right, and
the missing statistics of the partitioned parent did not show. What was not
measured is one site with five million events of its own, more than one person
asking at once, and ingest during the queries (`#101`). The Overview load with a
filter on one channel answered status 500 at this size, which is not a number
of the mark. Its cause was found the same day and is under "Two settings of
Postgres" below. The full result is in `STATUS.md`, and the harness is
`pnpm timing:run`.

**What the timing mark covers (`#280`).** Keep the v1 mark in
`scripts/timing/mark.json` for the existing report requests and page loads.
Each line fixes the work to repeat on the seeded stack. Seeding builds that
stack once. Its elapsed time includes generating and writing the fixtures.
Walking an entire journey takes a variable number of requests depending on
the actor's history and the page size. Neither duration has a pass mark in
`#52`. A pass there says nothing about either duration.

The integration suite checks deterministic seed output in
`apps/server/src/demo/seed.itest.ts`. For a busy journey with 201 sessions
of 300 events each, `apps/server/src/store/journey-steps.itest.ts` checks
that each page of 200 reads at most 201 steps and that the full walk agrees
with the stored history. A slower query can still read the same number of
steps. The test timeouts only stop stalled runs. To compare elapsed time,
keep the fixture, machine limits, storage, page size and concurrent work
fixed. Set a separate budget before judging results.

**Two settings of Postgres (`#157`).** The Postgres service of
`docker-compose.yml` starts with `shm_size: 256mb` and with
`-c max_parallel_workers_per_gather=0`. Both come from one measurement on
2026-12-08, on the 5.1 million events of the timing run, with Postgres limited
to 1 GiB and 1 core. Docker gives a container 64 MB of shared memory by
default. Postgres planned the heavy statements as parallel hash joins, and
each took 23 to 31 MB of that memory. Three at once peaked at 63.8 MB, Postgres
logged `could not resize shared memory segment ... No space left on device`,
and the server logged SQLSTATE 53100 and answered HTTP 500. Each setting alone
made every request answer 200. With parallel query off, the shared memory stayed
at 1 MB and a channel breakdown went from 3,577 ms to 2,367 ms on one core.
With 256 MB, the peak was 65 MB. Parallel query is off because the database
is expected to have one or two cores, where workers compete for the core they
share, and because each worker needs shared memory that a container does not
have by default. The 256 MB stays as a margin for a statement that still asks
for some. The server also answers 503 `busy`, and never 500, when the database
says it is out of a resource (any SQLSTATE of class 53, read as `QueryBusyError`
at the store's boundary), logged by class and code only. Writes keep their own
rule: class 53 on a write is a failure of the server and is retried. **An
install that runs Postgres another way needs the same two things.** Give it
at least 256 MB of shared memory (`--shm-size=256m` for `docker run`, or
`/dev/shm` of that size on a host) and set `max_parallel_workers_per_gather`
to 0, which is a setting of `postgresql.conf` or `-c` on the command line.
Speed settings such as `work_mem` and `shared_buffers` are not part of this
fix (`#158`). That the full size run now answers 200 on the filtered Overview
load is not verified here, and belongs to `#158`.

**The reopened decision (`#158`). Postgres stays, used differently.** The owner
decided on 2026-12-06 that storage is Postgres only, and said on 2026-12-07
that the product is for one person who hosts it themselves. So what was reopened
after `#52` is how Postgres is used. Three things changed together, because a
comparison on the data of `#52` showed that no one of them is enough. They are
indexes that hold what a report reads, statements that count visitors
without sorting every event, and two settings. **The timing run was repeated
on 2026-12-08 on commit `e0b754f`. It was one run at full size against the
unchanged mark, and it passed every line with every answer 200. Its table is
in `STATUS.md`. The slowest Overview load took 1,469 ms against 2,000, and
the slowest of the other requests 486 ms against 1,000. The decision is
settled for v1: Postgres, with covering indexes, rewritten statements and the
two settings.** The Overview filtered to one channel took about 2.2 seconds
in that run, which the mark does not hold. `#163` made its series read the
session rows, see "How visitors are counted" below. The
numbers below are measurements made while building, on 2026-12-08, on 5,121,045
seeded events and 1,653,304 sessions of 24 sites, with Postgres 19.0 held to
1 GiB and one core and the server to 512 MiB and half a core, for the busiest
site (1,259,516 events and 400,272 sessions in 90 days). They are not the
run.

*What was tried and not chosen.* A table of counts kept beside the events.
One row for each site, day and visitor id (1.5 million rows) made the totals
358 to 378 ms, where the statement below takes 330 to 430 ms on the events
themselves, so it bought nothing. One row for each site, day, dimension and
value (70,000 rows) answered a breakdown in about a millisecond. It cannot
answer a filter, a day cut in a time zone other than UTC, or a visitor id
that lasts longer than a day, and it has to be kept true on every write. For
one person's sites that is machinery this product does not need yet. It
stays the next step if the size grows. Each change alone was also measured,
by the investigation that opened `#158`. Settings alone left the breakdowns at
1.7 to 2.5 seconds, the rewritten statements alone at 2.0 to 2.5 seconds and
indexes alone at 1.8 to 2.4 seconds, against a mark of one second.

*The indexes (migration `0011`).* Seven are added and two are dropped.

| Index | Size | What reads it |
|---|---|---|
| `events_site_time_cover`, on `(site_id, received_at)` with `visitor_id`, `session_id`, `type` and `path` carried along | 507 MB | Totals and series of event metrics, the live count, the Sites summary, the latest event of a site, and every report filtered by a session dimension. It replaces `events_site_time` |
| `events_site_path_visitor`, on `(site_id, path, visitor_id, received_at)` | 378 MB | Visitors by page, which walks it in order and sorts nothing, and a filter on one path |
| `events_site_time_no_session`, on `(site_id, received_at)` with `visitor_id`, only for events with no session | 256 kB | The events that the count from sessions (below) has no session row for |
| `sessions_site_started_cover`, on `(site_id, started_at)` with the session's id, visitor id, last activity, `channel`, `source`, `utm_source`, `utm_medium`, `utm_campaign`, `bounce`, `duration_seconds` and `pageviews` | 210 MB | Every session metric and every breakdown by those dimensions. It replaces `sessions_site_started` |
| `sessions_site_landing_page` and `sessions_site_exit_page`, on `(site_id, started_at)` with the session's id, visitor id, last activity and the one page | 178 MB each | Visitors by entry page and by exit page |
| `sessions_site_long`, on `(site_id, last_activity_at)`, only for sessions that last 24 hours or longer | 8 kB | The search for sessions that were open at an edge of a range, beyond the day before it |

The issue named two indexes on `sessions`, a narrow one for the session
totals and a wide one for five dimensions. The first version of `0011` held
all ten session dimensions in one, and the review found that a row
the tables accept can make such an entry too wide for an index. A btree
entry holds at most 2,704 bytes, and a wider one is refused. A page view
within the caps of ingest, a path of 512 characters and five campaign values
of 100 CJK characters, made an entry of 2,968 bytes. On a database that held
such a row the migration failed and the server did not boot, and with the
index in place the event and its session were dropped as unstorable. So
every index now stays under 2,448 bytes for the widest row the tables
accept, every text column at its length check at four bytes a character.
`index-row-size.test.ts` works that out from the caps the code holds and
fails when a cap is raised or a column is added to an index, and
`index-row-size.itest.ts` and `widest-page-view.itest.ts` store such rows in
a real Postgres, before and after the migration. Both pages do not fit in one
entry with the rest (4,211 bytes), nor do the eight other dimensions
without them (4,208). The session index keeps the dimensions the Overview asks for (2,375
bytes), each page has a narrow index of its own (2,156), and the referrer's
host and the campaign's term and content are read from the table. Visitors
by those three took 214 to 330 ms that way, against 209 to 253 ms when they
were in the index, and visitors by entry page and exit page 207 to 260 ms
through their own indexes against 274 to 304 ms from the table. The two
small indexes for long sessions and for events with no session are
additions of this issue, each for one search of the statement below.
Whether each carried column earns its place was measured, and the numbers
are in the header of the migration. The planner takes the new indexes without a hint for the busiest
site and for one with 8,792 events, over 90 days and over 7. The old plain
indexes are still chosen while they exist, where the carried columns are of
no use (the latest event of a site, most of all). Without them the same
statements take the same time through the new ones, so they are dropped. On
existing data the migration took 34 seconds for five million events (the
two large event indexes 7.5 and 10.4 seconds, the three session indexes 2.3
to 3.3 each, the repair 6.2). At the time this delayed server startup.
The database grew from 2,291 MB to 3,187 MB with
the first version, and the three session indexes that replaced its one are
292 MB more. A flush of 500 events with their 165 sessions took 32 to 39 ms
in the median before and 38 to 54 ms after with the first version. With the
indexes as they are now it took 47 to 70 ms, against 42 to 65 ms with the
first version and 42 to 45 ms without the two page indexes, all measured in
the same hour. **These
indexes are what the result rests on.** The seed writes site by site, which
keeps one site's rows together on disk, and real events arrive mixed. With
the tables rewritten in the order the events arrived, the old indexes gave
1,490 ms for the totals and 3,000 ms for visitors by page, and the new ones
the same times in both orders. A partition made later gets every index of
the partitioned table, with its carried columns and its condition, and a test
holds that.

*The settings in `#158`.* The Postgres service then used `work_mem=16MB`
and `shared_buffers=256MB`, beside the two settings of `#157`. The hash that
counts a site's visitors spills to disk at the default of 4 MB (totals 690 ms
at 4 MB, 470 ms at 16 MB). 32 MB was no faster for this site, and with four
of the heaviest statements at once, which is what the query pool allows,
Postgres held 530 MB of its 1 GiB at 16 MB and 780 MB at 32 MB. The three
indexes one Overview reads for the busiest site are 278 MB together, more
than the default cache of 128 MB (a page load 1,370 ms at 128 MB and 1,260 ms
at 256 MB, each the mean of four series of ten). 384 MB was faster again and
left 140 MB of the gigabyte free under the same four statements. **No vacuum
setting is added, because none showed a gain.** An index answers alone only
for rows a vacuum has seen, so the worry was the newest rows. Postgres 19
starts an autovacuum of a table that is only inserted into once the new rows
pass 1,000 plus a fifth of the rows on pages it has not frozen yet. That was
checked on 2026-12-08 on the running `postgres:19-alpine`. With 602,000 rows
in the month's partition, 10,000 new rows started none in two minutes and
35,000 started one within a minute. With a quarter of the current month written
through the store and not yet vacuumed, the totals took 488 ms and a page
load 1,594 ms, and after the vacuum 546 and 1,606 to 1,654 ms. The extra rows
cost time. That they were not vacuumed cost nothing that could be measured.

**Postgres cache (`#283`, 2026-12-17).** Compose now uses
`shared_buffers=384MB` and keeps `work_mem=16MB`. Use the same settings
when running Postgres separately. In the [timing runs](../STATUS.md#overview-timing-with-larger-postgres-buffers-283)
the 1 GiB database limit stayed fixed, leaving 128 MiB less for queries
and the file cache.
The separate 256 MiB `/dev/shm` mount is unchanged.

With 256 MiB of buffers, a Docker Desktop diagnostic measured 85,121
file cache refaults and 332.5 MiB of device reads per 90-day Overview
load. Running the five requests one at a time still read 330.2 MiB.
At 384 MiB the first ten loads averaged 0.03 MiB of reads. The original
Linux run collected no device counters. At 256 MiB a fresh Linux trial
averaged 0.2 MiB of reads per load with a median time of 1,565 ms.

*With no statistics at all,* straight after a bulk load and before
autovacuum's first pass, Postgres guesses its plans blind and every statement
that joins events to sessions is several times slower. The review of `#158`
measured it on 2026-12-08 on a site with about 716,000 events in 90 days:
visitors by channel from the session rows took 219 ms against 53 ms once
autovacuum had passed, visitors by page 418 ms against 72, page views and
events by channel 354 ms against 106. Every one still answered, far inside
the limit of 10 seconds. It lasts until autovacuum has analyzed the new
rows.

*Eager aggregation is off for reports.* Autovacuum analyzes the partitions
of `events` and never the partitioned table itself, so in the state an
install is normally in the parent has no statistics of its own. Postgres 19's
eager aggregation then moved a partial count below the join of events to
sessions, guessed 40,000 rows where there were 235,034 (in the review's
measurement) and looked each session up by itself. The read transaction of a report therefore sets
`enable_eager_aggregate` to `off` for itself only, beside its two time
limits. Measured 2026-12-08 on the data above, in that state: page views and
events by channel 2,207 ms with it on and 664 ms off, page views by channel
1,797 and 650, page views by entry page 1,795 and 868. Of 41 requests (the
timing mark's, the recorded ones and 17 more) those three were the only ones
whose plan it changed, and with the parent analyzed it changed none. The
times of the others moved by no more than the noise between two series.
A manual `analyze events` removes the bad plan as well, but nothing in the
product would run it.

*The query pool keeps an idle connection for ten minutes* and not for thirty
seconds. A new connection cost 25 to 120 ms on half a core, so after half a
minute of quiet every request of a page paid it (the live count took 34 to
133 ms then, and 10 to 12 ms otherwise).

*What was measured through the API, with the settings as shipped.* Each
request 3 times not counted and then 10 times, with the load of the machine
between 0.8 and 1.3 on four cores, at commit `4c26545`.

| Request | Limit of `#52` | Median | Slowest of 10 |
|---|---|---|---|
| Totals of the five headline metrics, with the period before | 1,000 | 407 to 473 | 441 to 522 |
| Series of visitors by day, with the period before | 1,000 | 239 to 251 | 282 to 327 |
| Visitors by channel, by source, by campaign | 1,000 | 218 to 263 | 244 to 297 |
| Visitors by page | 1,000 | 308 to 324 | 381 to 404 |
| Visitors by entry page, by exit page | 1,000 | 239 to 286 | 268 to 329 |
| Visitors in the last five minutes | 1,000 | 7 to 10 | 8 to 11 |
| One Overview load, five requests | 2,000 | 1,270 to 1,286 | 1,325 to 1,384 |
| The Sites summary, 24 sites | 1,000 | 228 to 232 | 255 to 295 |

The two numbers of a cell are the two orders of the rows on disk, as they
arrived and site by site. These are the builder's own measurements and not
the run of the mark. **What the mark does not see** was measured as well.
With a period before that holds data (the last 30 days against the 30 before
them) the totals took 323 to 334 ms, the series 180 to 191 ms and a page load
779 to 788 ms. Over 7 days a page load took about 200 ms. With a filter on
one channel a page load took 2.1 to 2.4 seconds (2.8 at the slowest), where
it answered 500 in `#52`. Of 21 filtered or less common requests, each for the
same site and 90 days, 19 had a median under one second. The two that did
not are visitors by a session dimension with a filter that most pages pass
(1,180 ms) and visitors with page views by a session dimension (1,360 ms),
both the third statement of the breakdown below. Four of the heaviest
statements at once on one core took long enough that some passed the limit
of 10 seconds and answered `query_timeout`. More than one person asking at
once belongs to `#101`.

**Database migrations (`#20`, `#307`).** After Postgres is healthy, Compose
runs `node dist/migrate.js` in the one-off `migrate` service. It uses
the server image, `METRICS_DATABASE_URL` and `db/migrations/`. The
server depends on `service_completed_successfully`. Its health check
begins after migration success, so slow index builds consume none of
the server's health check retries. The HTTP health contract is unchanged.

Files run from `0001_name.sql` upwards with no gaps or repeats. The runner
applies all pending files in one transaction under an advisory lock
and records each in `schema_migrations`. Concurrent runners serialize.
The server checks migration numbers and short names in a read-only
transaction before listening. It refuses an active migration, a missing
or inconsistent ledger, pending files or a newer database. It applies
no files. The check cannot detect changes to SQL text alone.
An applied file is never edited. A change is a new file. See the
[standalone command](../db/migrations/README.md) and
[upgrade procedure](operations.md#upgrade-and-rollback).

Sites (`#40`) are in their own tables, `sites` and `site_hostnames`, read and
written by `SiteStore`, which is separate from `EventStore`. The import
boundary test guards the event tables only.

**Events (`#21`).** `events` is one table partitioned by range on
`received_at`, the time the server received the event, one partition per
calendar month in UTC. Migration `0004` creates the partitions for the month
it runs in and the 23 after it, 24 in all, named `events_YYYY_MM`, and a
default partition, `events_default`, that catches a row whose time falls in
no month. That happens when the months run out or a clock is wrong. A row in
the default partition is a warning, never an error. The primary key is the
receive time with the id, because a unique key on a partitioned table has to
hold the partition key.

**The `partitions_ahead` job makes them ahead (`#63`).** Every day it calls
`ensurePartitions` for the current month and the three after it, the months
the boot check looks at. When the default partition holds rows of a month it
would make, it fails and the health route shows it as `failing`.

#### Native retention (`#102`)

The daily `purge` job uses `settings.retention_months` on the site,
including archived sites, in either mode. Creation stores 24 UTC calendar
months by default. Sites created before migration 0063 have no stored
window. The API returns `null` for that pending state. No native history
expires there until an authorized write supplies 1 to 120 whole months.
Omitting the setting preserves the current state. A pending site protects
every monthly partition containing its events. A configured site's expired
rows can still be removed individually from that partition. A
malformed stored value fails the run. The cutoff is the earlier of
the attempt time and the database transaction time minus that many
calendar months in UTC, clamped to the last day of the destination
month. At the exact cutoff a row stays. [Upgrade and monitor the
job](operations.md#native-retention-102) before relying on this window.

Under the partition creation lock, the EventStore verifies the actual
bounds and names of attached monthly partitions. An entire month can
go when its exclusive upper bound falls at or before every represented
site's cutoff. Else only expired events go, by `received_at`. Row
deletion also covers the default partition. The original collection
start is preserved for accounting. Sessions expire by last activity.
A session across the boundary keeps its link and kind. Its span,
page and event counts, bounce and entry and exit paths are rebuilt
from surviving events and expired landing and campaign details cleared.

Session deletion cascades `identity_links`. Remaining account links
and server events protect active accounts and their traits. Remaining
sessions protect visitor decisions, shared markers and credentials.
When the last activity expires, its actor loses even newer traits,
decisions and payment links. For actors with no activity before the
run, each standalone trait, sharing marker, decision and payment link
expires separately by update, marking, decision or receipt time.
An old record alone leaves newer records and visitor credentials intact.
Visitor IDs never identify accounts. All
candidate sets include the site. Temporary tables disappear on commit
or rollback. The purge also clears matching Stripe checkout references
and session IDs in customer snapshots.

Revenue rows, amounts, provider references, customer references and
attribution labels stay. The job clears expired checkout, held and
touch session IDs and the account ID of an expired actor. Losing an
account cannot transfer a payment to a different checkout actor.
Migration `0063` records deliberate unlinking in `actor_unlinked` so
retries, late resolution, recomputation and the refund fallback cannot
recover that association. A genuinely new payment is a separate row.
Daily sales, imported aggregates, diagnostic counters, bot counts,
name registers, backups and exports need separate retention policies.

A negative probe avoids blocking event writes when no cleanup is due.
An active pass freezes writes across sites for a consistent decision.
Reads can continue until partition DDL. Lock waits are limited to
2 seconds, each statement to 10 seconds and the transaction to
90 seconds. Failure rolls back the pass and triggers the runner's
normal retries. Very large backlogs may repeatedly time out. Verify
on a representative disposable copy. The job has no production sizing
measurement.

**A partition for a past month is made on demand by seeding (`#19`).** The
demo data covers the 90 days before a chosen day, and migration `0004` made
no partition for a month before the one it ran in. So seeding first calls
`ensurePartitions(from, to)` on the Postgres `EventStore`, which makes the
partition of every UTC month the span touches, with the names and bounds of
`0004`. It is safe to repeat, and two callers at once make each partition
once. It refuses, and makes nothing, when the default partition already holds
a row of a month it would make, because Postgres cannot make the partition
until those rows are moved. The error names the month and the number of rows.
The `partitions_ahead` job of `#63` calls the same function to add months ahead.

The stored fields are `id`, `received_at`, `type`, `site_id`, `name`,
`properties`, since `#37` `visitor_id` and `session_id`, since `#32` `hostname`,
`path`, `params` and `has_click_id`, and since `#73` `origin` and `user_id`. The properties are the flat map `#15` validates, in a `jsonb`
column that defaults to an empty object and must be an object. Each field's
reason is in the comment of migration `0004`, and for the address fields in
`0006`. `hostname` and `path` are null for an event sent with no address and
for a row from before `0006`. `params` is a jsonb object of the allowed query
parameters (`{}` for none), and `has_click_id` is false by default. A check
keeps the path at 512 characters, starting with `/`, and null exactly when the
host name is.

**Demo data (`#19`).** `pnpm demo:seed` and `pnpm demo:reset` are development
tools and have no route, which is a deliberate exception to surface parity.
The seed makes 24 sites with 90 days of traffic from one seed, one end day
and one scale, so the same arguments always give the same rows. The
generator is in `apps/server/src/demo/`. It names no clock and no unseeded
random source, and a test checks its source for both. It writes through
`EventStore` and not through ingest, because ingest sets the time of every
event itself and refuses some of the hostile strings on purpose. Its actors
that only send server events are written through `insertServerEvents`, as
`POST /v1/events` writes them (`#73`), with `origin` `server`, the actor in
`user_id`, no visitor and no session, and a key of its own numbered in the
order the generator makes them, `demo:1` and on for each site. The end of the
window stands for the clock as the time the keys were stored. A reset removes
the keys with their site. `SeedStore` and `SeedSiteStore` in
`store/seed-store.ts` are what the commands need besides `EventStore` and
`SiteStore`, and `PgEventStore` and `PgSiteStore` implement them. A demo
site is marked by `sites.is_demo` (see "Many sites"). Reset deletes the rows
of every demo site, then its host names, then the sites, in one transaction,
and never drops a partition. Seeding refuses before it writes anything when a
site it needs exists and is not a demo site, when a slug is taken by one, when
a host name belongs to another site, or when a demo site of the same name is
still there. `--force` lets it write into an existing site that is not a
demo site, which a reset then leaves alone, and never lets it take a host
name. Revenue rows (`#14`) come from `MoneyPicker` in `demo/money.ts`, on a
fork of the seed of their own (`revenue:<site>`), so they change none of the
events, sessions, sites and links a seed makes without them. They are
written through `RevenueStore`, never into a site that is not a demo site,
and a reset deletes them with their customers. Since `#227` the picker sees
each written batch with the links made for it, and a customer is one of five
kinds that decide only what its rows say. An `account` names a user the seed
linked and pays after one of that user's linked sessions. A `checkout` names
no user and carries the ids of a session no one signed in to. A `backend`
customer names an account no session is linked to, an `anonymous` one names
only a customer, and an `early` one first paid before the window. The store
resolves every row by its own rules, so the demo holds money attributed by
`user`, `session`, `customer` and `payment` and money in each of the three
unexplained states, and the seed writes no state and makes no link. No row
names both a user and a checkout session, which is when `writeRevenue` would
link one. The busiest site holds every kind, the one refund, one dispute that
was won, one payment in a second currency and one in test mode. A batch is
read only when a checkout waits for a day it reaches, so the money adds no
work for each event.

**Indexes.** `events` has one by site and time with the columns the reports
count (since `#158`, where it was a plain index before), by site, path and
visitor, the events with no session by site and time (both `#158`), by site,
event name and time, and (since `#37`) by site, visitor and time. See "The
reopened decision" above for what each is for.

**Visitors and sessions (`#37`).** Migration `0005` adds `visitor_salts` (the
day and its 32 byte salt), `sessions` (id, site, visitor id, start, last
activity, entry page, exit page, page views, events, duration in seconds and
bounce, with indexes by site, visitor and last activity and by site and start)
and the two event columns. The three tables are event data and are read and
written through `EventStore` only, and the import boundary test lists them.
`EventStore` gains `getOrCreateSalt`, `findSalt`, `deleteSaltsBefore` and
`findOpenSession`, and `insertBatch` writes the sessions its events carry. No
foreign key points from an event to its session, because both rows are
written in one transaction and a key would add a check to every insert into
the largest table. **A session row always covers its events (`#158`).**
`insertBatch` widens the start and the last activity of a session to the
times of the events it writes for it, whatever state the events carry, and a
state that knows fewer events than the row still widens the row. Before
that, a clock that stepped back between two events of a session left an
event before its session's start, and a session read from the table while
newer events of it waited in the buffer left one after its last activity.
Migration `0011` widens any row written before to its events, once. The
count of visitors from session rows rests on this, see "The query surface".

**The write buffer.** Ingest does not write to the database. An accepted
event is appended to a buffer in memory and the endpoint answers at once, so
a 202 means accepted into memory. A flush writes through
`EventStore.insertBatch` when one second has passed since the oldest unflushed
event or when 500 events are waiting, whichever comes first, one flush at a
time and at most 500 events in one. The buffer holds at most 5,000 events,
ten batches, which is many minutes of ingest at the target size and under
about 90 MB at the schema's caps. When it is full a new event is dropped and
counted, and its session does not count it (`#343`, see "Sessions and
sources"). A test that reads the table right after a request has to wait for
a flush.

A flush fails in one of two ways, told apart by the failure's SQLSTATE (`#142`).
The store throws a typed `DataRefusedError` when the database refused the data
of the batch, which is class `22` (data exception, such as a NUL in `jsonb`),
class `23` (integrity constraint violation) or class `54` (program limit
exceeded, a row too large). The list is fixed in `pg-event-store.ts`, with the
reason for each class beside it. Every other failure is the server's or the
connection's, and that includes a failure with no SQLSTATE, a dropped
connection, a timeout and a pool that could not connect.
- A failure of the server keeps the batch. The next try is one second later
  and the failure is counted, as before. A database that is down for a moment
  loses nothing.
- A refusal of the data cannot be fixed by waiting, and one event must not
  stop every later one. The batch is split in two, and each half is written
  through `insertBatch` in its own transaction, again and again down to single
  events. A half that was written leaves the buffer before anything else is
  tried, and a failed transaction wrote nothing, so no event is written
  twice. An event that is refused alone is dropped and counted as
  `unstorable`. If a half fails for the server's reason during the split, the
  split stops and what is not written yet stays for the normal retry.
  The sessions an event carries are written with the half it is in. Each event
  carries the whole state of its session, so two events of one session in two
  halves leave the row at the later state. A session whose later event was
  dropped keeps the state the last stored event gave it, and a dropped event
  that was followed by a stored one of its session still counts in that
  session's totals. That is the stated limit of `#343`. The event was taken
  and counted before the database refused it, and only the `unstorable`
  count records the difference.
- The cost is bounded. One refused event in a batch of 500 costs about 2 log2
  500, which is about 18 more transactions. A batch of 500 refused events
  costs about 1,000. After a split the buffer has made progress or is waiting
  on a server failure, so the flush loop cannot spin. The drain at shutdown
  uses the same path, inside its five seconds.

On SIGTERM or SIGINT the listener stops accepting, answers the requests that
are in flight, and then the buffer drains before the database pool closes,
because its shutdown handler is registered after the pool's. The drain is
bounded (five seconds) and inside the shutdown hook's own limit. If the
database is down for the whole drain the events in memory are lost, and the
log says how many.

**Counters.** One function reads them: events buffered now, written, dropped
because the buffer was full, dropped because the database refused them alone
(`droppedUnstorable`) and failed flushes. They are logged as
`event_buffer_dropped`, `event_buffer_flush_failed` and
`event_buffer_drain_failed`, at most one line per second for each, with a
count and no request data. A drop line also has a `reason` from a fixed list,
`buffer_full` or `unstorable`, and for `unstorable` the SQLSTATE as
`error_code`. It never holds the event, a key, a value, a site key or the
driver's message. Since `#66` each such drop is also counted for its site as
`buffer_full` or `unstorable` with the other drop reasons. An entry that
writes no row, a server's report already counted as `duplicate_page_view`,
is in none of these drop counts (`#282`). A database's refusal of one is still
logged as `unstorable` with its SQLSTATE, so a refusal of the stored time is
never silent. While it waits it takes a place in the buffer, and when it is
written it is counted as written. `/health` is unchanged. `doctor` (`#97`) collects
them.

**The partition check.** One function on `EventStore`, given the time and a
number of months to look ahead, returns the months that have no partition
and the number of rows in the default partition. The server runs it at boot,
after verifying the migration ledger, for the current month and the next
three, and logs
`partitions_missing` for each missing month and `partitions_strays` for any
row in the default partition. It never stops the boot. It finds a partition
by the table's name, so it does not see one with the right name and the wrong
bounds. `#97` calls the same function.

**The owner and the sessions (`#47`).** Migration `0012` adds two tables, and
`OwnerStore` (`store/owner-store.ts`, `PgOwnerStore`) is the only code that
reads or writes them.

| Field | Why it is stored |
|---|---|
| `owner.id` | Always 1. A check on the column makes a second owner impossible, so two claims at once cannot both succeed |
| `owner.email` | What the owner signs in with, in lower case. It is the owner's own address and never a visitor's |
| `owner.password_hash` | The argon2id hash of the password as a PHC string, with its salt and parameters, so a later change of parameters still checks the old hashes. Never the password |
| `owner.created_at` | When the install was claimed |
| `owner.updated_at` | When the password last changed, which the reset command does |
| `owner_sessions.token_hash` | The SHA-256 of the session token in the cookie. The token itself is never stored, so a copy of the database holds no cookie that works |
| `owner_sessions.owner_id` | The owner the session belongs to. Deleting the owner deletes every session |
| `owner_sessions.csrf_token` | The token a write made with this session's cookie must carry. One per session, and useless without the session's cookie |
| `owner_sessions.created_at` | When the owner signed in |
| `owner_sessions.last_seen_at` | When the session was last used, written at most once a minute, so a session nobody uses can be told from one in use |
| `owner_sessions.expires_at` | 30 days after the sign-in. A session past it is refused and removed at the next sign-in |

No address and no user agent is stored with a session, and nothing about a
failed attempt is stored at all.

**API keys and identify secrets (`#55`).** Migration `0013` adds two tables, and
`KeyStore` (`store/key-store.ts`, `PgKeyStore`) is the only code that reads or
writes them.

| Field | Why it is stored |
|---|---|
| `api_keys.id` | The public part of the key, 12 characters from `a-z0-9`. The server finds the row by it and the list shows it, so the owner can tell keys apart |
| `api_keys.name` | What the owner called the key, such as the backend that holds it. Written by the owner, never by a visitor |
| `api_keys.key_hash` | The SHA-256 of the whole key. The key itself is never stored, so a copy of the database holds no key that works |
| `api_keys.scopes` | What the key may do, one or more of `ingest`, `revenue`, `read` and `manage`, or `markers` alone for one site |
| `api_keys.site_id` | The one site the key may reach, or null for every site. The key goes with its site |
| `api_keys.created_by_key_id` | The key that made this one, or null when the owner made it. Revoking a key revokes every key it made and every key those made, so the keys a leaked key made go with it (`#165`) |
| `api_keys.created_at` | When the key was made |
| `api_keys.last_used_at` | When the key was last accepted, written at most once a minute, so the owner can see a key nobody uses before revoking it |
| `api_keys.revoked_at` | When the key was revoked. The row stays, so the list shows it as revoked |
| `site_identify_secrets.site_id` | The site the secret signs identifies for. One secret per site, which goes with its site |
| `site_identify_secrets.ciphertext` | The secret sealed with AES-256-GCM under `METRICS_ENCRYPTION_KEY`. Not a hash, because the server has to read it back to check a signature (`#83`) |
| `site_identify_secrets.nonce` | The 12 random bytes the value was sealed with, new for each value |
| `site_identify_secrets.tag` | The 16 byte tag that proves the value was not changed |
| `site_identify_secrets.key_version` | Which encryption key sealed it, 1 today, so a later change of the key can still open older values |
| `site_identify_secrets.created_at` | When the site first had a secret |
| `site_identify_secrets.rotated_at` | When the current secret was made |

No address and no user agent is stored with a key or a secret.

**The Stripe signing secrets (`#29`).** Migration `0026` adds
`stripe_webhook_secrets`, read and written only through `StripeSecretStore`.

| Field | Why it is stored |
|---|---|
| `stripe_webhook_secrets.site_id` | The site whose endpoint the secret belongs to. A secret never checks a delivery for another site, and goes with its site |
| `stripe_webhook_secrets.livemode` | The mode of the endpoint. An event whose `livemode` is not the mode of the secret that matched is refused |
| `stripe_webhook_secrets.ciphertext` | The secret sealed with AES-256-GCM under `METRICS_ENCRYPTION_KEY`, with the site and the mode as its context. Not a hash, because the server needs the secret to compute the HMAC |
| `stripe_webhook_secrets.nonce` | The 12 random bytes it was sealed with |
| `stripe_webhook_secrets.tag` | The 16 byte tag that proves the value was not changed |
| `stripe_webhook_secrets.key_version` | Which encryption key sealed it, 1 today |
| `stripe_webhook_secrets.created_at` | When the secret was stored |

No event, event id, payload, header or address of a delivery is stored. A
refused delivery is a count in `ingest_drops`.

**The previous identify secret (`#83`).** Migration `0016` adds five columns to
`site_identify_secrets`, so a rotation keeps the secret it replaces for 24
hours. `KeyStore` is still the only code that reads or writes them. Either all
five are set or none is, which a check enforces.

| Field | Why it is stored |
|---|---|
| `site_identify_secrets.previous_ciphertext` | The secret the last rotation replaced, sealed as the current one is. Not a hash, because the server reads it back to check a proof |
| `site_identify_secrets.previous_nonce` | Its 12 random bytes |
| `site_identify_secrets.previous_tag` | Its 16 byte tag |
| `site_identify_secrets.previous_key_version` | Which encryption key sealed it |
| `site_identify_secrets.previous_until` | When it stops checking a proof, 24 hours after the rotation. The server compares the time on each read, and the first read after it clears all five columns. A rotation with `?previous=drop` leaves them empty |

A second rotation replaces the previous secret, so at most two secrets check a
proof. No user id, proof, address or user agent of an identify is stored. A
link it makes is a row of `identity_links` (`#79`).

**Server events (`#73`).** Migration `0014` adds two columns to `events` and one
table. `PgEventStore` is the only code that reads or writes them.

| Field | Why it is stored |
|---|---|
| `events.origin` | `browser` or `server`, `browser` by default, so every row from before is a browser event. Freshness has a state for each kind of source (`#38`), and the reports must tell an event with no visitor from a browser apart from a server event. A check keeps a server event without a visitor and a session |
| `events.user_id` | The site's own id for the account of a server event, 1 to 256 characters, null for a browser event. It is the actor of an event with no browser, which the actors API (`#68`) and the journey (`#74`) read. Text the site's backend sent, stored as it came and only ever a bound parameter |
| `server_event_keys.site_id` | The site the key belongs to. Keys are per site, so two sites may use the same key, and they go with their site |
| `server_event_keys.key` | The idempotency key of a server event, 1 to 128 characters of letters, digits and `-_.:`. A retry with a key the site holds writes nothing |
| `server_event_keys.stored_at` | When the key was stored, by the server's clock. A key is honoured for 48 hours and then deleted |

The partial index `events_site_server_time`, on `(site_id, received_at)` for
server events only, serves the latest server event of a site for freshness.
It holds no row from a browser, so it costs nothing on a site with no server
events. No address and no user agent is stored with a server event, and the
key table holds no event data.

**Page requests (`#89`).** Migration `0028` lets `events.origin` hold
`request`, a page request a site's server reported, adds no column to
`events`, and adds one small table.

| Field | Why it is stored |
|---|---|
| `events.origin` = `request` | A page request the script never sent the page of. Session scoring (`#113`) will read which sessions never ran the script, and the rule against counting a page twice finds the row it turns into the script's. A page the script also sent is a `browser` row (see "Script-free collection") |
| `site_latest_events.site_id`, `origin`, `at` | The latest time an event of each kind (`browser`, `server`, `request`) was written for a site. Freshness reads one row a kind and never walks the events. The store raises it in the transaction that writes the events and never lowers it. A page request that the script's page view took the place of leaves its time under `request`, and so does a report that the script's page view came before, which stores no row, because the site's server did report both |

The checks of `events` are replaced in one statement. A server event still
has no visitor and no session. A request requires both except for an
isolated declared crawler in migration `0065`. The
partial index `events_site_request_time`, on `(site_id, received_at)` for
page requests only, is how the store finds the row a page view of the script
takes the place of. The migration fills `site_latest_events` from the events
already stored, in one pass. No address, user agent or hash of either is
stored with a page request beyond a visit's ordinary visitor ID.

**Identity links (`#79`).** Migration `0015` adds two tables. They are event
tables, and only `store/pg-identity.ts` names them in a statement, which the
import boundary test holds, so the actor of an event is worked out in one
place (see "The account is the root").

| Field | Why it is stored |
|---|---|
| `identity_links.session_id` | The session the link covers. A link covers that session's events and no other's, and a session has one user at most, so it is the key. A foreign key on the session and the site together, to `sessions (id, site_id)`, holds that a link always names a stored session of its own site. The unique constraint it needs, `sessions_id_site_unique`, is added by the same migration |
| `identity_links.site_id` | The site of the session. The actor is read by the site and the session together, so a link never reaches another site |
| `identity_links.visitor_id` | The visitor id the session started under, which the session row holds already. On the link it finds the links of one visitor id without a join on events, which is how a second user on it is seen |
| `identity_links.user_id` | The site's own id for the account, 1 to 256 characters with no control character, the same rule as `events.user_id`. It is the actor of the session's events for journeys (`#74`), funnels and money. Text the site sent, only ever a bound parameter |
| `identity_links.linked_at` | When the identify came, so a journey can show when a person signed in |
| `identity_links.proof` | `backend` or `browser_proof`, the two ways `#83` builds to prove an identify. A check refuses any other |
| `user_traits.site_id` | The site the identify named. A trait belongs to one site, so the same user id on another site never sees it, and deleting the site deletes its traits |
| `user_traits.user_id` | The site's own id for the account, the same rule as `identity_links.user_id`. The journey of that user reads the traits by site and user |
| `user_traits.key` | A key the site named in `trait_keys` when the trait came, 1 to 64 characters. With the site and the user it is the key of the row, so a user has one value for each key |
| `user_traits.value` | The latest value, as text, at most 200 characters. Text the site or the visitor sent, shown only as text and only ever a bound parameter |
| `user_traits.source` | `backend` or `browser`, who sent the value, so a value from the browser, which the visitor can write, never replaces one from the backend, and a reader can tell them apart. A check refuses any other |
| `user_traits.updated_at` | When the value was last written, so a reader can tell an old fact from a new one |
| `shared_visitors.site_id` | The site of the visitor id. A mark on one site says nothing about another |
| `shared_visitors.visitor_id` | A visitor id that was linked to two users. After the mark nothing more is linked on it. A daily id changes at midnight UTC. A cookie id can remain shared across days |
| `shared_visitors.marked_at` | When the second user's identify came |

The reset mark of an event is read at ingest and not stored. A link is
written in its own transaction, never by the write buffer. When its session
row is not there yet, the buffer writes every event it held when the identify
came (`settle`) and the link is tried once more, so the foreign key holds.
While the buffer waits after a failed write it is not pushed, and the
identify is refused with `session_not_stored`. A link is therefore durable
when the identify returns, survives a restart exactly when its session does,
and leaves nothing in memory for the shutdown drain. The browser's write path
is unchanged, because links are rare and events are not. Deleting a site's
sessions deletes their links, and deleting a site deletes its marks.
Migration `0015` builds a unique index on `sessions (id, site_id)` under an
ACCESS EXCLUSIVE lock on `sessions`, and its foreign keys take a SHARE ROW
EXCLUSIVE lock on `sessions` and `sites`, all held until the migrations
commit (seen with `pg_locks` on Postgres 19, 2026-12-09). The time of
the build at the 5 million event scale was not measured.

Migration `0022` adds `user_traits` (`#178`), one row for each site, user id
and trait key, written by the identify that carried the trait in one
statement that keeps a value from the backend over one from the browser. It
is a new table with a foreign key to `sites`, so it locks `sites` briefly and
no table of events. The journey reads it by its key.

**The drop counts (`#66`).** Migration `0017` adds `ingest_drops`, one row for
each site, UTC day and reason, written by the drop counter about once a
second (see "Ingest limits"). `DropStore` is the only code that reads or
writes it.

| Field | Why it is stored |
|---|---|
| `ingest_drops.site_id` | The site the drop named, or null for one that named no site, which belongs to the install. A site's rows go with the site, so `demo:reset` removes those of the demo sites |
| `ingest_drops.day` | The UTC day, so a count can be read over a range |
| `ingest_drops.reason` | Why, one word of the fixed list. Never a value from a request |
| `ingest_drops.count` | How many. Added to, never set |

No address, hash of an address, user agent, path, host name, event name,
property or site key from a request is stored. A null site is one row a day
and reason, because the key treats nulls as equal.

**Funnel definitions (`#84`).** Migration 0047 adds `funnels`. A row is
deleted with its site. No actor, event history or result is copied here.

| Field | Why it is stored |
|---|---|
| `site_id`, `slug` | Together identify one definition |
| `name` | Display name chosen by the operator |
| `steps` | Ordered JSON array of events or page patterns and their literal property filters |
| `purpose` | Optional owner-selected label. Migration 0066 keeps existing definitions generic with a null column, omitted on the wire |
| `window_days` | Maximum elapsed time from the first step, in days |
| `managed_by` | Keeps manual edits and config writes separate |
| `revision` | Random UUID assigned on migration 0049, creation and each update. It prevents adoption after an edit or a replacement with identical content |

**The tracking plans (`#192`).** Migration `0018` adds two tables, keyed by
site, whose rows go with the site. A plan is replaced whole in one
transaction that holds the site's row (`TrackingPlanStore`), and every read
is one statement. The `strict` setting is a key of `sites.settings` and has
no column.

| Field | Why it is stored |
|---|---|
| `tracking_plan_events.site_id` | The site whose plan it is |
| `tracking_plan_events.conversion` | Boolean, false by default since migration 0043. Count this name in Overview conversions when true (`#51`) |
| `tracking_plan_events.name` | The event's name, by the rules of a name at ingest |
| `tracking_plan_events.description` | What the event means, written by the operator for people and agents to read |
| `tracking_plan_properties.site_id` | The site whose plan it is |
| `tracking_plan_properties.event_name` | The event the property belongs to, or null for a property of page views. A property goes with its event |
| `tracking_plan_properties.key` | The property's key, by the rules of a key at ingest. Once for each event, and once for page views |
| `tracking_plan_properties.type` | `string`, `number` or `boolean` |
| `tracking_plan_properties.description` | What the property means |

Every value is the operator's, from the config file or the route. Nothing a
visitor sends is written here.

**The register of names and keys (`#180`).** Migration `0019` adds two tables,
keyed by site, whose rows go with the site, and fills them from the events
already stored. On 2026-12-10 the fill took 0.53 to 0.56 seconds in three runs
over 989,195 events of the demo data, with the data in memory, on a shared
machine with 4 cores. `insertBatch` and `insertServerEvents` add to them in
the transaction of the events, with `on conflict do nothing` in a fixed order,
so two writers never deadlock on the same new name. The caps of the two
settings are keys of `sites.settings` and need no column (see "The register
of names and keys" under "Ingest limits"). The tables are event tables, so
only the `EventStore` implementation names them.

| Field | Why it is stored |
|---|---|
| `event_names.site_id`, `property_keys.site_id` | The site whose name or key it is. Sites are walls |
| `event_names.name` | A custom event name the site's stored events carry, 1 to 120 characters, for the name cap |
| `property_keys.key` | A property key of any of the site's stored events, page views included, at most 64 characters, for the same reasons |
| `event_names.first_seen_at`, `property_keys.first_seen_at` | The time of the first stored event that carried it |

A key is stored without its value, and nothing else of an event is written
here. A name or key is text a visitor or the site's backend wrote.

**The server events of a user (`#74`).** Migration `0021` adds the index
`events_site_user_server_time` on `(site_id, user_id, received_at)` for
server events only, so a user's journey reads that user's server events and
not every server event of the site. It adds no field. Without it the first
page of a user's journey took 68 ms against 30 ms with it, on a site with
300,000 server events, and the time grew with the server events of the site
(measured on 2026-12-10, see the migration). `store/journey-plan.itest.ts`
fails without it.

**Nothing removes old drop counts yet.** There is no retention for
`ingest_drops`. It grows by at most 32 rows a day for each site, one for each
reason, and as many for the install. A year of a site that hit every reason
every day is under 12,000 rows. The native purge excludes these counts.

**Retained crawlers (`#213`).** Migration `0065` adds the nullable
`events.declared_bot` label to identify which declared bot sent an event
and distinguish it from a session reassigned by a traffic rule. Only
browser or reported page activity without identity, properties, parameters
or a click ID can carry this label. The partial index
`events_site_declared_time` on site and receipt time supports an index-only
count of the overlap for `traffic-rules`. The old sessionless index needed
a heap read to check the label. Earlier unsupported `keep` values revert
to their effective default, `count`. Existing events have no label.

**The counts of declared bots (`#57`).** Migration `0025` adds
`declared_bot_counts`, one row for each site, UTC day, bot and path, written
by the bot counter about once a second on a site whose `declared_bots` is
`count` or `keep` (see "Declared bots"). `BotCountStore` is the only code that reads or
writes it. The setting is a key of `sites.settings` and has no column.

| Field | Why it is stored |
|---|---|
| `declared_bot_counts.site_id` | The site the event named. A site's rows go with the site. Sites are walls |
| `declared_bot_counts.day` | The UTC day, so a count can be read over a range |
| `declared_bot_counts.bot` | The bot's name from the rules file, never text from a request, so the owner sees which crawlers came |
| `declared_bot_counts.path` | The cleaned path the event would have stored, so the owner sees which pages a crawler read. Text a stranger wrote, the same text `events.path` holds. Null for the bot's row of paths past the cap of 200 a day for each server process, and events that named no page |
| `declared_bot_counts.count` | How many. Added to, never set |

No user agent, address, hash of an address, visitor id, session, referrer,
query, event name or property is stored. The user agent is read to name the
bot and then dropped, as it is for a person once the visitor hash is made.
**No retention.** Nothing removes old counts yet, and the table has no window.
A site grows by at most 201 rows a day for each bot that visits it, for each
server process, so the paths a busy site's crawlers read in a year can be
several hundred thousand rows. The native purge excludes these counts.

**The counts of the traffic rules (`#114`).** Migration `0030` adds
`traffic_rule_counts`, one row for each site, UTC day and rule name, written
by the traffic counter about once a second (see "Traffic rules").
`TrafficCountStore` is the only code that reads or writes it. The rules are a
key of `sites.settings` and have no column. A range there is the operator's
own data.

| Field | Why it is stored |
|---|---|
| `traffic_rule_counts.site_id` | The site the event named. A site's rows go with the site. Sites are walls |
| `traffic_rule_counts.day` | The UTC day, so a count can be read over a range |
| `traffic_rule_counts.rule` | The name of the rule that matched, which the operator chose, so the owner sees each rule work. Never text from a request |
| `traffic_rule_counts.count` | How many. Added to, never set |

No user agent, address, range, hash of an address, marker, visitor id,
session, path, referrer, query, event name or property is stored. The client
address is compared with a rule's range in memory at ingest and then dropped,
as it is for every event once the visitor hash is made, and the leak suite
(`address-leak.itest.ts`) plants one in each family and finds it in no
column and no log line. **No retention.** A site grows by at most 50 rows a
day, one for each rule.

**The kind of actor (`#249`).** Migration `0036` adds one column to `events`
and one to `sessions`, and splits the indexes the reports read by the kind:
people in the shape they had, and a twin of every other kind. See "Where the
kind lives" under "Bots and scrapers" for the decision.

| Field | Why it is stored |
|---|---|
| `events.kind` | `person`, `agent`, `bot` or `crawler`, `person` by default, by a check. The event statements of the reports read `events` alone, so the kind is on the row they read. An event of a session has its session's kind, which `insertBatch` copies from the stored session row |
| `sessions.kind` | The same four, by a check. The session metrics and the count of visitors from session rows read `sessions` alone. The row is the one place a session's kind is decided |

The indexes split are `events_site_time_cover`, `events_site_path_visitor`,
`events_site_name_time`, `events_site_time_no_session`,
`sessions_site_started_cover`, `sessions_site_landing_page` and
`sessions_site_exit_page`. Each keeps its name and its columns, gains
`where kind = 'person'`, and gets a twin named `_other` with the kind after
the site and `where kind <> 'person'`. `events_site_server_time` and
`sessions_site_long` are not changed. Then the two columns are analyzed,
because without statistics Postgres guesses that a kind holds half a percent
of the rows, and a partition no longer written to is not analyzed again.
**What it costs on an install that holds data.** The columns have a constant
default, so no row is rewritten, and the checks are added `not valid`, so
they read no row: every row there is has the default, and every row written
later, in an old partition or a new one, is held to them. Each people index
is built again and each twin is built, and every build reads each partition
once. The migration transaction holds an exclusive lock on `events`
and `sessions` until commit. Stop traffic before upgrading. Measured
on 2026-12-11 on a copy of the demo data at 1,980,247 events and 645,231
sessions, Postgres held to one core and 1 GiB on a Mac: the whole file took
20.5 s, about 10 s for each million events, where the first layout of the
kind took 17.8 s on the same data. The database grew from 1,718 MB to 2,497 MB
while it ran and was 1,499 MB after, because the indexes built anew are
smaller than ones that grew with their rows. The people indexes are the
size they were, and the twins start empty and fill as the backend marks activity as agent.
Larger installs are estimates.
The old indexes stay until the transaction commits, so an upgrade needs
free disk of about the size of the indexes it builds, and about
`max_wal_size` more for the write-ahead log the builds write (1 GB by
default). A shortage rolls the transaction back. Before `#307`, Compose
could report the server unhealthy after about 80 seconds during an
index build. Now it waits for `migrate` to exit successfully. See the
[operator notes](agent-reference.md#database-upgrades). The migration's
own comment has each statement's time.

`insertBatch`, `insertServerEvents` (`#73`), `linkSession` and `eventActors`
(`#79`), `timeSeries`, `breakdown`, `liveVisitors`, `actors` (`#68`), `journey`
(`#74`) and the partition check are built
behind `EventStore`. The other operations are declared and reject with a "not
implemented" error until `#87` and the issues after it build them. The query
surface (`#13`) is described under "The query surface" below. `siteActivity`
(`#118`) reads the activity of the sites it is given and no others. A test fails
when any module other than the `EventStore` implementation imports the event
table module.

### Historical aggregates (`#396`, migration 0046)

`HistoryStore` keeps a separate revision of Plausible reports for one site.
The [inspector](plausible-notes.md) still reads only. The import operations
below can stage and select a revision. Querying the selected reports is `#399`. They supply no events, sessions,
identity links, freshness signals, collection dates, payments or attribution
jobs. A payment before native collection still counts as `before_install`.

**Contract version 1.** One dataset records the source domain, Stats API
version, site reporting zone, inclusive dates, exclusive local cutoff,
creation and first publication times and the fingerprint of the sanitized
plan. The interval starts on or after 2000-01-01, spans at most 3,660 days
and ends before the cutoff. The cutoff is at most today in the site's zone.
A day is a calendar date, including on clock changes. A slice names one
report and day, except that `total` covers the exact interval. The report
determines the ordered labels and the source's integer counts.

| Report | Labels in order | Counts |
| --- | --- | --- |
| `total`, `day` | None | Visitors, visits, pageviews |
| `page`, `source`, `country`, `device`, `campaign` | The named dimension | Visitors, visits, pageviews |
| `page_source`, `page_country`, `page_device`, `page_campaign` | Page and the second dimension | Visitors, visits, pageviews |
| `goal` | Configured goal in this plan | Converting visitors, events |
| `page_destination` | Page and outbound destination | Visitors who clicked, clicks |

A total, a page and a page by source are alternative views of traffic.
Never add them or infer a joint breakdown from separate lists. Visitor
counts are distinct within their own row. Summing days or goals can count
one person more than once. Keep visits and pageviews as reported. No
rounded ratio supplies a missing count, and these rows alone cannot
establish a conversion rate for a different group.

**Coverage.** Each slice records expected rows and whether the source
included imports, excluded them or left that unknown. `complete` contains
the declared rows. `empty` requires evidence of no results at this exact
grain. `partial` includes unfinished uploads and blocks publication.
An unavailable or unrequested slice is `missing` and stays unknown even
in an active dataset. An empty response across many days cannot establish
a zero for each day. Goal coverage extends only to the goals selected by
the plan. The store checks shape and delivery. A caller must still check
source completeness, sampling and the meaning of the plan before activation.

**Bounds and privacy.** A dataset holds at most 50,000 slices and two
million rows, at most 100,000 per slice. Counts are nonnegative safe
integers. Only named fields are accepted. Source domains use lower case
ASCII and at most 253 characters. Pages and destinations allow 256 ASCII
characters, with simple paths and only a host before the destination path.
Other labels allow 128, countries two upper case letters or `(none)`.
The shared validator refuses credentials, queries, fragments, percent
escapes, email, phone and IP patterns, UUIDs and long token-like strings.
This conservative rule also excludes some public paths. Treat a refusal as
a gap. Never truncate a label or count the slice as complete after dropping
a row. A short name or private reference can look like an ordinary word.
Only import reports whose labels are suitable for retention. Keep credentials
and provider payloads out of the plan and never log inputs or database
errors. The store returns fixed error reasons.

**Publication and lifetime.** Preview names a revision explicitly. Upload
ordered chunks of 500 rows, except for a shorter last chunk. A retry of
the same position and SHA-256 digest succeeds without writing. Changed
content or repeated dimension keys conflict. Each write locks the site.
Activation checks the plan fingerprint, every slice and the site's revision
counter before switching one pointer in a transaction. The new revision
replaces all reports, so obsolete labels disappear together. Pin its id
across a read. Rollback names the current id and either a previously
published revision or no history. Each switch advances the counter,
invalidating older staged replacements.

Archiving hides the data. Changing the slug or reporting zone hides mismatched
revisions from report reads and blocks their activation or rollback into use.
Restore the original slug and zone or
prepare a new dataset. Explicit removal deletes one inactive dataset and
its slices, chunks and counts. Deleting the site deletes all its history.
Native retention does not prune these tables. A whole database backup
includes staged and old revisions as well as the current one. Restoring
it can bring back removed data.

On scratch PostgreSQL 19, one dataset with seven slices and five rows
used 172,032 bytes at migration 0046 and 180,224 bytes at 0048 across the
five tables including indexes, measured by
`pg_total_relation_size` in `pg-history-store.itest.ts`. This includes the
initial allocation and does not estimate the cost per row.

### Verifying a Plausible copy (`#402`)

`GET /v1/sites/{id}/history/{import_id}/verify` needs the site's
`manage` permission. One repeatable-read snapshot binds the receipt,
current selection, property declarations, slices and actual aggregate
rows. For each slice send counts and the SHA-256 digest of a compact
UTF-8 JSON array of tuples. Sort the serialized tuples by JavaScript
string order. Each tuple holds labels, visitors, visits, pageviews,
events, page ID and link ID in that order. Use null in every absent slot.
This keeps paths out of the answer and exposes differing rows even if
the batch receipts and totals still match. Treat digests as sensitive.
The server refuses more than 5,000 slices or 20,000 rows.

The CLI projects raw Stats results by wire dimension and metric name
independently from upload batches. The planning reader still supplies
echo checks, paging, label rules, allocation and the reviewed fingerprint.
The [owner's parallel check](migration.md#owner-comparison-sheet) uses
three separate native queries with `read` and three Stats queries plus
each site's metadata. There is no common snapshot across systems. Both
checks are operator reads with no stored results or activation authority.

### Plausible import management (`#398`, migration 0048)

Under `/v1/sites/{id}/history` every operation needs the owner or a
`manage` key for that site. Writes using the owner session also require
CSRF. The CLI's apply and activation checks read the site, so give that
key both `read` and `manage`. Archived sites answer 404. One-off imports
have no config entry. The CLI alone talks to the source with its Stats
key and rechecks the approved plan before apply and activation. The
server verifies delivery against the manifest. It cannot independently
establish what the source returned, its completeness or its sampling.

1. `POST` starts a revision. Supply the destination slug, source domain,
   API version, reporting zone, dates, exclusive cutoff, plan fingerprint
   and ordered slices. Each slice gives the expected digest of every
   batch. Partial or entirely missing plans are refused. A verified empty
   slice is allowed. The normal 2 MiB limit applies to each request.
2. `POST /{import_id}/chunks` sends the typed rows in index order per
   slice. Each position accepts only the digest declared at the start.
   The server and CLI hash compact UTF-8 JSON with SHA-256 using the
   field order documented in OpenAPI. A repeat is safe even if a reply
   was lost after commit. Start the same apply again to resume it.
3. `GET /{import_id}` returns expected and stored counts, the active id,
   state and selection details. Recover a lost id with `GET /v1/sites/{id}/history?plan=...`
   using the exact reviewed fingerprint. This also finds stale revisions
   when a fresh provider read no longer matches. Neither read returns
   labels. An incomplete staging area cannot change current reports.
4. `POST /{import_id}/activate` requires confirmation, the original
   destination slug, plan fingerprint and the independently computed
   manifest hash. The site lock protects validation and selection. A
   concurrent switch makes pending revisions stale even if later undone.
   A changed mapping or refreshed day needs a new plan and revision.
   Only the selected revision defines history before its cutoff. Native
   data from that day onward stays where it is.
5. Preview the current import and the requested replacement before
   `POST /{import_id}/rollback`. Confirm with the active import's
   generation and specify a previously published matching import on
   the same site, or null for native only. `DELETE /{import_id}` requires
   its own confirmation and the preview generation of that inactive
   revision. This permanently deletes its receipt and data. Refresh
   the preview after a change. A mismatched revision stays visible to
   management so it can be deselected and removed.

Migration 0048 stores a unique receipt per site and plan with the original
target slug and manifest digest, plus the ordered batch digests per slice.
The preview generation binds the destination settings, revision, selection
counter and delivered row count. The CLI requires a separate digest of the
operator preview for rollback or removal. After an interrupted operation,
check status before repeating a change. See the [recovery guide](migration.md#stage-and-recover-an-import).

### Coverage on Overview (`#401`)

Only the site's Overview reads the `history=combined` and
`history=imported` URL options. The default keeps the native requests.
The opt-in views use the generated totals, daily series and breakdown
queries even without native activity. They omit session reports. They ask for no conversion joins, and use page views for
rankings unless an event filter requires visitors. Each card must match
the site, dates, source mode and revision. The prior period must have
the same number of days immediately before the current period.
Missing or inconsistent evidence fails that read. Titles and filters
use the usual visitor text and URL rules. No provider credential,
weekly preview or change to the stored data is involved.

### Traffic queries with history (`#399`)

Only `totals`, `timeseries` and `breakdown` under
`/v1/sites/{id}/query` accept `history`. The usual site and read scope
checks apply. Omit the option for the original query and response.
`native` uses that query with evidence. `imported` selects the active
revision alone. `combined` reads it strictly before the local cutoff,
then reads native data, or uses native throughout without a selection.
A missing slice before the cutoff stays missing even on a day when the
native tracker also ran. A changed slug, reporting zone or archive state
invalidates a selection. The two sources and the preceding comparison
period share a repeatable read snapshot on the query pool. Pagination
uses the current snapshot of each request. Check the revision id and
expect recent native activity to change between requests.

Combined and imported series default to local days. PostgreSQL cuts the
buckets at the site's midnights. Imported hourly points are unavailable.
Each day records its source, report, earlier-import policy and coverage.
A period row is eligible only over exactly its own dates, including when
that span forms just the imported component of a mixed total. Its
`total` marker on multiple days identifies one period measurement.
A missing period row permits summing covered daily page views. Never
combine daily, grouped or cross-source visitors. The response gives
separate components of a total and null for a distinct count outside
its measured scope. Native bounce uses the existing underlying counts.
The import supplies no compatible bounce denominator. Counts outside
the safe integer range become null with `unsafe_sum`.

Use only the exact reports and equality filters in the
[overlap guide](migration.md#compare-the-overlap). The reader joins
no marginal distributions. It combines matching labels byte for byte,
filters both inputs before grouping, then sorts and paginates once.
A missing day, unsupported sort or unsupported combination can withhold
a ranking. Inspect `history.unsupported` before treating it as empty.
Imported goals name the operator's selected subset. Absence of a goal
is unknown. Native placements need no destination property, so a mixed
breakdown cannot silently discard clicks without one. Stable IDs use
the separate ownership allocation below. No import supplies a kind,
conversion cohort, journey, funnel step or revenue touch.

On scratch PostgreSQL 19, a synthetic archive of 100 days with 1,000
page and source pairs each used `history_chunk_values` to scan one
day of one site and revision. The page predicate removed 998 rows
before ranking the two sources. One warm `EXPLAIN ANALYZE` took 0.117 ms
of execution and hit 23 buffers. Ten warm native-only calls for that
empty native day had a median near 3 ms locally, including round trips,
and issued no history SQL. These measurements cover only the synthetic fixture.

### Stable application labels on imports (`#400`, migration 0051)

The [mapping guide](migration.md#map-historical-ownership) defines the
operator's optional local JSON input. The plan binds the source and
destination, zone, a SHA-256 digest of the local input and the resulting
allocations. No owner, validity claim, redirect or private URL is sent.
For each original historical row the CLI may append `page_id` and, on
a resolved outbound row, `link_id` after the metrics in that order.
The receipt covers these codes. A site's tracking plan must declare the
public string properties. The storage transaction checks that declaration
and the activation transaction checks it again with agreement across
the revision's batches and joint reports. An import can label aggregate
data. It has no effect on access, accounts or identity links.

The nullable columns on `history_values` leave unallocated rows available
to site reports and preserve the original grain. An exact page code
selects those rows under the active site's revision and range. The
`history_page_allocations` partial index covers that lookup. Link
filters additionally require the page and outbound event. A grouped
query first checks whether contributing provider tuples have collapsed.
Any merged group makes a distinct ranking unavailable. A missing mapping
is never inferred from today's path. No mapping lookup joins a visitor,
a current account or another site.

## API conventions

Set by `#25` and followed by every route written after it.

**Prefixes.** `/v1` holds management and query routes and is its own route
group. `/api/event` (ingest) and `/script.js` (the tracker) are public and
unversioned. `/api/event` is the real endpoint since `#15` (see "The event"
under "Collecting"), `/script.js` is the tracker (see "Browser" under "Collecting"), and any other method or path under them answers 404. `/health` is
the server's own probe. Every other path goes to
the dashboard. A route added under a reserved prefix has to be registered
before the catch-all that forwards, and `createApp` takes the place for that.

**Routes are their own documentation.** A route is defined with
`createRoute` from `@hono/zod-openapi` 1.6.4 (published 2026-12-04, checked
with `npm view` on 2026-12-06, and the package manager's release-age guard
did not hold it back), with zod schemas for params, query, body and every
response. The OpenAPI 3.1 document is generated from those definitions and
committed as `apps/server/openapi.json`. `pnpm openapi:generate` writes it
with sorted keys and a trailing newline so the text is stable.
`pnpm openapi:check` and a unit test compare the committed file with what the
routes generate. CI will run the check once `#31` lands. The dashboard and the
CLI are built from this document. A schema from `packages/core` is used in a
route as it is. Do not call `.openapi()` on it. The extension that adds
`.openapi()` is applied when `@hono/zod-openapi` loads, and a schema made
earlier does not get it. Seen in the stack test on 2026-12-06 when the entry
point imported `packages/core` first. Use `.meta({ id })` to name a
component.

**One error shape.** Every error the server itself produces has this body.

```json
{ "error": { "code": "not_found", "message": "Nothing is served at this path.", "request_id": "..." } }
```

| Code | Status | When |
|---|---|---|
| `bad_request` | 400 | A request target that is not a plain path or that holds a `.` or `..` segment, also as `%2e` (`#164`), a body that is not JSON, anything the HTTP layer refuses before the app runs, and a request the Node parser refuses (no Host header, an unknown method, garbage, a header that is too large). Every one of these is 400, even where Node would say 431, so a code maps to one status |
| `validation_failed` | 400 | The request is readable and does not match the route's schemas. The body may add `fields`, the names of schema fields that failed |
| `not_found` | 404 | A reserved prefix with nothing behind it, an unknown path under `/v1`, or a record such as a site that does not exist |
| `conflict` | 409 | A value that has to be unique is already held by another record, such as a site's slug or host name. `fields` names the schema field and the error never says which value |
| `bad_gateway` | 502 | The dashboard did not answer |
| `internal_error` | 500 | An error nobody expected |
| `busy` | 503 | Every connection of the query pool was in use for two seconds, or the database said it is out of a resource (SQLSTATE class 53, such as shared memory or disk full, `#157`), so the query was not answered. Ingest, the site routes and `/health` are not affected. Try again in a moment (`#13`) |
| `query_timeout` | 504 | A query ran past its time limit and was stopped (`#13`). The message says to try a shorter range or fewer filters |
| `unauthorized` | 401 | No live session of the owner on a route that needs one, a wrong bootstrap token on the claim, or a wrong email or password on the sign-in (`#47`) |
| `forbidden` | 403 | A write made with the session's cookie without its CSRF token or with a wrong one, or a claim, sign-in or sign-out from a page on another origin (`#47`), or a request to `/v1` or the dashboard whose `Host` is not this server's (`#164`) |
| `rate_limited` | 429 | Too many attempts at the claim or the sign-in, for the whole install (`#47`) |

The list lives in `packages/core/src/errors.ts` so the CLI and the dashboard
read the same one. A new code is a deliberate change there and in its test.
A validation failure is 400 and not 422, so a client has one class for "fix
the request" and reads the code for the kind. The messages are fixed text.
Neither a value nor a key from the request, nor the message of an exception,
ever appears in an error. `fields` holds schema field names only. A list index
is written as `[]`, as in `filters[].dimension`, so no number is echoed.

A key the schema does not take, on a strict body or a strict query, is the
client's word and is never echoed (`#305`). `fields` names where it is instead,
with the path of the object that holds it and the fixed word `(unknown)` in
place of the key. An unknown key at the top of the body or the query is
`(unknown)`, one inside a filter is `filters[].(unknown)`, and one inside
`range` is `range.(unknown)`. `range` is a choice of two strict objects, and
a mixed one such as `{ "preset": "7d", "to": "2026-01-02" }` is named as an
unknown field of the shape it nearly matched, `range.(unknown)`, although `to`
is a field of the other. The word cannot be a field name, because a field name
is only letters, digits, `_` and `-`, so it never holds a parenthesis. When any
name is one of these, the message is the
fixed text "The request did not match the schema. A field this route does not
take is named (unknown) in fields, after the object that holds it." The fields
a route does take are in its schema in the OpenAPI document. Every validation
hook answers through one function, `sendValidationFailure` in
`apps/server/src/errors.ts`, with the names from `failedFields`, or from
`planFields` for the tracking plan, whose maps have keys the client chooses.
The bodies of `/v1/page-requests`, `/v1/identify`, `/v1/events` and the claim
and sign-in are not strict, as ingest is not, so an unknown key there is dropped
and never refused. No query schema is strict today, so an unknown query
parameter is ignored rather than refused (`#319`). A schema that accepts keys the client chooses,
such as a record, would name them in a path, so a route that uses one under
the default hook needs its own review.

**Request ids.** The server makes an id for every request, a random UUID, and
returns it as `x-request-id` on every answer. That includes routes, errors,
refusals made before the app runs, 404s and pages forwarded from the
dashboard, where an `x-request-id` from the dashboard is replaced. An id sent
by a client is dropped and never used, never logged and never passed on,
because it is text written by a stranger.

**Who may call a route (`#47`, `#55`).** Every route under `/v1` sits behind one
gate (`authGate` in `auth/routes.ts`), except the claim and the sign-in, and
the Stripe webhook, which its signature gates (`#29`, `SIGNED_V1`). It
takes the owner's session cookie, with its CSRF token on a write, or an API
key in `Authorization: Bearer`. A route documents 401 (no live session and no
live key) and 403 (a missing CSRF token, or a key without the route's scope),
and a route test checks both are in the document for every gated route. A
route a key may use has a rule in `KEY_RULES` (`auth/keys.ts`) naming its
scope, and a route with no rule refuses every key, so a new route is closed
to keys until its author adds one. A route of one site names the site's id as
its first path parameter, which is what the gate compares with a key's site.
A route handler reads who is asking from `accessOf` and `onlySiteOf`
(`auth/access.ts`), never from the headers.

**The walking skeleton.** Built by `#34` as the thinnest path from a browser to
a page. `POST /api/event` was replaced by `#15`, `/script.js` by `#27`, and the
all-sites count route `GET /v1/query/totals` and its store method by the
summary route of `#118`, which removed them.

- `GET /script.js` serves one classic script that `packages/web` builds with
  `tsc`, with `content-type: text/javascript; charset=utf-8` and
  `x-content-type-options: nosniff`. See "Browser" for the tracker.

Since `#47` every `/v1` route but the claim and the sign-in needs the owner's
session, and the server passes a dashboard page on only for it. See "The
owner's sign-in" under "Security".

**The home page (`#118`).** `/` is the Sites page. It is rendered at request
time and makes three API requests, `GET /v1/auth/session` once for the
owner's CSRF token and the sign-out button (`#47`), `GET /v1/sites` for the
layout's switcher and
`GET /v1/sites/summary` for the rows, at the address in `METRICS_API_URL`,
which the compose file sets to the server on the compose network
(`http://server:3210`). The page uses `decideHome` in `apps/dashboard/lib/home.ts`
to keep the list visible on an explicit request through `/?sites=all`.
With exactly one site that is not archived and the default view, `/` redirects
to `/s/<slug>`, so a one site install lands on its Overview. With no site it
offers **Add site**. With a search or the archived toggle in the
address it shows the list, even for one site. When the list cannot be read it
says so and never shows a zero. The page answers with a normal status in every
case. The server's `/health` and the dashboard container's own health check
ask the dashboard for `/up.txt`, a static file in `apps/dashboard/public`
(`#157`), with `HEAD` and `redirect: "manual"`, counting any status under 500
as up. They no longer ask for `/`, which asks the API for every site and its
summary, two heavy reads every ten seconds. The view (search, sort, direction, archived) lives in the
address and nowhere else, parsed by `lib/sites-view.ts`. Each card shows visitors
and net live revenue by currency for the last 24 hours (`#171`). A plain SVG
line shows hourly visitors. A site that never received an event shows its
setup state in place of visitor numbers and the line. It can still show
revenue. A silent site has a line that ends flat. Visitors are never added up across sites. The
totals line shows page views only.

**Site setup (`#558`).** The signed-in owner can post one host and the
chosen settings to `POST /v1/sites` from the Sites page. A dedicated
same-origin generated client requires owner CSRF and rejects redirects.
The read client cannot create a site. Only a matching creation response
opens `/setup/<slug>`. Setup reads the active site by exact slug,
projects the public tracking fields for the instructions and checks
hostname activity, native totals and the first saved funnel. Refreshes
are bounded. A stored browser event can come from any page on the host.
This flow creates no API keys and sends nothing to an agent.

**[Local MCP](mcp.md) (`#41`).** The owner can copy a site-specific
prompt and a configuration template without a secret. The host starts
one process over stdio with a trusted origin, site UUID and private key.
The generated client refuses redirects. The server exposes selected
public tracker settings, aggregate reports and previews. Visitor labels
and raw API errors stay out of responses. The application edit and
browser test need separate tools and owner permission.

Only explicit setup mode exposes `confirm_setup`. Each call in that
mode checks the key grant for exactly read and manage on this site.
The process keeps one preview for five minutes. It compares settings,
rechecks prerequisites and consumes a matching preview before writing.
The client must obtain the owner's approval. The preview ID alone
cannot establish that. A goal uses guarded creation. A new seven-day
funnel uses POST with dashboard ownership and cannot replace a slug.
Other settings checks are snapshots and do not lock the site across
requests.

**Logs.** One JSON object per line on stderr, written by
`apps/server/src/log.ts`. The set of fields is closed and typed, and the
logger copies each one by name, so a field that is not listed cannot reach a
line. A request line holds `time`, `level`, `event`, `request_id`, `method`
(a standard one, else `OTHER`), `route`, `status` and `duration_ms`. `route`
is the matched pattern, such as `/health`, or one of the fixed names
`(dashboard)` for a forwarded page, `(sign-in)` for a page sent to the
sign-in page for want of a session, `(gate)` for a `/v1` request the session
gate refused (`#47`), `(host)` for a request whose Host is not this server's
(`#164`), `(reserved)`, `(refused)` for a target
the app or the adapter turned away, `(malformed)` for a request the Node
parser refused before any handler ran, and `(unmatched)`. A refusal made
before the app runs has no method and no duration, and for a malformed
request only the parser's code is logged, never its message, because that can
quote raw bytes. An unexpected error adds its class name and driver code. The
boot and shutdown events use the same logger. So does `fatal_error`, which
`fatal.ts` writes for an uncaught exception or an unhandled rejection outside
any request, by class and code only, before exit 1. A line never holds an
address, a user agent, a cookie, an authorization header, a key, a path, a
query, a body, any other header or the message of an error, because each is
written by a stranger or can carry a value. The leak test `log-leak.test.ts`
drives a request that carries all of them through every kind of answer the
server makes and fails if any appears. It lists the fields it covers, and a
field added to the logger later is not covered until the test lists it.

**Shutdown.** `apps/server/src/shutdown.ts` is the hook. Code that holds
something to drain registers a named handler when it starts. On SIGTERM or
SIGINT the server stops accepting connections, then runs each handler once in
reverse order of registration, so what was set up first is torn down last.
The database pool is registered first. A second signal runs nothing again. A
time limit of 8 seconds covers the whole run and forces exit code 1 when a
handler hangs. A handler that throws is logged by class and code, and the
rest still run.

## The query surface

Built by `#13`. One surface that the dashboard, the CLI (`#100`) and agents all
read, so the numbers cannot drift apart. It answers for one site at a time.
The Overview page (`#33`) reads it. The Sites page (`#118`) reads the summary of
every site (see "The summary of every site" under "Many sites"), and the CLI
reads conversion breakdowns (`#51`).

**Three routes, not one.** They are `POST /v1/sites/{id}/query/totals`,
`/timeseries` and `/breakdown`. The answers have three shapes. A total is one
number for each metric, a series is a list of buckets and a breakdown is a page
of rows. One typed route would answer with a union of three shapes that a
generated client has to take apart, and its request would carry fields (an
interval, a sort, a page) that mean nothing for two of the three kinds. Each
route has its own schemas in the OpenAPI document and shares the range, the
metrics and the filters. They are `POST` because a filter is a structured value
and a query string would need a made-up syntax for it. They only read. Like the
site routes they need the owner's session since `#47`, and the session's CSRF
token too, because every `POST` made with the cookie needs it. An API key with
the `read` scope reads them too, with no CSRF token, and a key restricted to
another site gets 404 (`#55`). The site in the address is
the only site a query can read, an archived site can still be read, and an
unknown or malformed id answers as the site routes do (404 and 400).

**Overview conversions (`#51`).** In a breakdown, `conversions: true` requires
`visitors` in the metrics. The CLI asks for this with `query conversions`.
The site's current tracking plan applies to the whole selected range. With
no marked events, eligible rows include `revenue` alone. With marks, each row
adds `conversions.visitors`, `conversions.rate` and `conversions.revenue`.

The same flag on native totals and time series requires `visitors`.
Each period and bucket can include `conversions.visitors` and
`conversions.rate`. The two fields are absent without marks. Count a
visitor once in each period independent of the number of sessions,
channels or marks. Require both the qualifying traffic and the matching
goal inside that period or bucket. Use the same ordered bucket start
instants as the denominator, including separate starts for a repeated
hour. Read all buckets together on one snapshot. The dashboard adds no
per-row requests. Unsupported revenue scopes retain the traffic window
for change comparisons and omit the money query.

For the numerator, take the same events as the traffic breakdown after
filters and require a marked event with the same site, visitor and session
inside the same range. Both use the selected actor kinds. Count each daily
visitor ID once per label, no matter how many events or qualifying sessions.
The marked event itself can have another page or name. A sessionless server
event cannot qualify. The denominator is that row's visitor count. The rate
is null when the count is zero. This describes co-occurrence in a session
and says nothing about which event came first.

Money is independent. Use live attributed rows in the same local date
range by occurrence time. Match **first touch** to the labels on the
requested traffic page, including a missing label. The query never pages
money separately. A row with no attribution cannot become a missing-label
match. Keep currencies separate with the Revenue report's settlement and
net rules. Show the base currency even at zero. Each amount holds
`currency`, `minor_unit_digits` and `net_minor`, null for an unsafe sum.
Revenue is unavailable (null) without a live webhook or stored live money,
for kinds other than people, or when the label or a filter falls outside
channel, source, campaign and entry page. A top or exit page never receives
a copy of a payment. Use the Revenue page for unexplained rows and its
separate new-customer conversion rate.

The traffic page, marks, matching sessions and money share a repeatable
read transaction, with the same time limit as the other reports. Each
statement handles the entire page of labels. A change to a mark rewrites
no events and takes effect at the next read.

**Live (`#33`, `#520`, `#530`).** The site rail uses the generated client in
the signed-in browser for a count on Overview and other site pages.
It waits 30 seconds between requests. Hiding the tab cancels the request.
The rail keeps at most ten consecutive counts in memory. It clears them
when the tab is hidden, the site changes or a reading fails or expires.
On Live the page owns the request and the rail never polls. Live uses
the default traffic kind and schedules a read 15 seconds after the last
request finishes. Hiding or pausing the tab cancels pending work.
The chart keeps at most five minutes of observations in memory.
The route `GET /v1/sites/{id}/query/live`
answers the number of distinct visitor ids with an event in the last five
minutes, the window it used (`window_seconds`, `since`, `until`) and the same
freshness block. It takes an optional list of distinct comma-separated `kinds`,
defaulting to people. It takes no range. A
range is whole days in the site's zone, so the five minutes cannot be asked of
the three routes above. The window ends at the server's clock, which a test
sets, and both of its ends are included, so an event exactly five minutes old
counts. An event with no visitor id is not counted. It is the same count as
`visitors`, so a visitor id lasts one day in the default mode and the number is
not a count of people. It reads through the same query pool with the same time
limit and answers 503 `busy` and 504 `query_timeout` in the same way. It reads
the site in the address only, and an archived site can be read.

**Live countries (`#531`).** The Live tab requests `?countries=true` in both Privacy and Extended
mode. Omit the option or pass `false` to skip the session lookup and
leave `countries` and `country_lookup` out of the response. The query takes
the latest matching event per visitor ID, breaking ties by the highest
event ID. It uses the country recorded when the associated session
opened. The session must match the site, session ID, visitor ID and
traffic kind.
Missing or mismatched sessions, unknown locations and unrecognised
codes share one `null` country. Only supported country codes can appear.
The `country_lookup` block reports the server's DB-IP file month, status
and attribution URL at the end of the window. A session can still have
a country from a previous lookup after the operator disables lookup.

Each row contains `country`, `visitors` and `recent`. A single statement
produces all the groups and their counts sum to the total. The largest
groups come first, with ties ordered by country code and null last.
A quiet site returns an empty list. `recent` counts distinct visitor IDs
in the group with activity in the final 15 seconds, including both ends.
An existing visitor can be active again. Polls are snapshots and can miss
activity between reads. No individual times, identifiers or coordinates
are sent.

**Actors (`#68`).** `POST /v1/sites/{id}/query/actors` lists the actors of one
site over a range, one page at a time. An actor is a user, or a visitor id
whose sessions nobody identified, by rule 6 of "The account is the root". A
session linked to a user belongs to that user, and all of a user's linked
sessions are one row. A session with no link belongs to its visitor id, and
each visitor id is its own row, so two users behind one network are two rows
and a visitor id that two users share stays a row of its own, marked
`shared`. A server event belongs to the user it names. A row holds the actor
(the user id, which is text the site chose, or the visitor id in hex), the
type, `kind` (the first of `person`, `agent`, `bot` and `crawler` among the
sessions and server events of the row, so evidence of a person wins), `first_seen`, `last_seen`, `sessions` and `first_source` (the channel
and the source of the earliest session), and nothing a visitor wrote. It
counts the sessions that started in the range, as the `sessions` metric does,
and the server events received in it. A visitor id lasts one day in the
default mode, so a visitor row is one day of one browser on one network and
never a returning person, and the route's description says so. The body takes
the range, `filters` on its opening device, where a session came from and where it landed
(`device`, `browser`, `os`, `country`, `channel`, `source`, `referrer_host`, the five `utm_` fields and
`landing_page`, which keep an actor with at least one matching session),
`has_event`, `identified`, `paid`, `sort` (`last_seen` or `sessions`), `direction`,
`limit` (25, at most 100) and `cursor`. A filter on `kind` (`#249`) chooses
the kinds of the sessions and server events a row is made of, as it chooses
what a report counts, people by default, so an actor with sessions of two
kinds counts only those of the kinds asked for, and its first source is the
earliest of those. The kinds are part of the cursor's fingerprint. `paid` (`#18`) keeps the
actors a live payment resolves to, or those it does not (see "Joining money
to an account"). Two statements answer a page. The first groups the
sessions that started in the range, through `sessions_site_started_cover` or
another index by site, kind and start, and the server events through
`events_site_server_time`, and sorts the groups and takes the page. The
second reads the first source and the shared mark of the page's rows only.
`store/actors-plan.itest.ts` holds that each reads one site's rows through an
index that starts with the site.

**The first cursor (`#68`, `#202`).** The actors list uses keyset paging. The
first page sets `as_of` to the earliest of three times for this server process.

- Five seconds before its clock.
- The oldest `receivedAt` in this site's write buffer, including batches
  being flushed or retried. Entries that only update freshness do not count.
- The oldest link time still being handled by the identifier for this site.
  This includes browser, backend and payment calls during waits for a
  session write or lock. Each call leaves the pending set on success,
  refusal or failure.

Only sessions started, events received and links made strictly before
the cutoff count. A write at exactly the cutoff stays out of every page.
`query/actors.itest.ts` releases a delayed flush and a delayed identify
between pages, checks the original order and ownership and verifies that
a fresh list sees the changes. Neither delay holds back another site.

A session that went on after `as_of` has its last activity read from its
events before it. A preset range is cut at `as_of` too. `next_cursor` holds
`as_of`, the key of the last row (the sort value, the last seen time, the type
and the actor) and a fingerprint of the body and of the site's time zone, as
base64url text with an HMAC-SHA-256 under a key derived with HKDF from
`METRICS_ENCRYPTION_KEY`. A cursor of another site or body, one made before
the site's time zone changed or one changed by a byte is refused with a
400 that names `cursor` and never its value. Only `limit` may change between
pages.

The cutoff stays fixed. It cannot cover another process, requests that
have yet to reach the buffer or identifier, or direct writes such as
server events sent later with their own `time` before `as_of`. Those can
still move a row across the cursor, causing a repeat or a gap.
A session's current kind is read on each page. A backend mark
can move a row between pages, so restart the list after marking (`#250`).

**The journey (`#74`).** `POST /v1/sites/{id}/query/journey` answers one
actor's story on one site, with the body `{ type, actor, limit, cursor }`,
where `type` is `user` or `visitor` and `actor` is the user id or the visitor
id in hex. It is in the body because a user id may hold a slash. It reads
with the `read` scope, like the actors list. A user's journey is every
session a proven identify linked to the user before `as_of`, found through
`identity_links` by site and user and never by a visitor id, and the user's
server events. So no anonymous session and none of a shared visitor id's
joins it, and two people behind one network who signed in have two journeys
(`query/journey-scenarios.itest.ts` runs the scenarios of `#79` through ingest
and the linker). A visitor's journey is the sessions of that visitor id that
no link names, with `shared` when the visitor id was linked to two users
before `as_of`. An unknown actor is an empty journey and 200.

The answer is one stream in a stated total order. At the top a session is
placed by its start and a server event by its own time. At the same instant a
session comes before a server event, sessions are ordered by their id in byte
order and server events by their id as a number. Inside a session the steps
are ordered by time, then by the event id. A server event belongs to no
session, so one sent while a session went on comes after that session and its
steps. A session holds its start, end, page views and events, its source (the
channel, the source, the referrer's host, the campaign values and the landing
page), its link (the user, when and by
which proof) and its steps. A step is a page view or a custom event with its
path, host name and properties. A server event has its name, path, host name
and properties. `declared` marks each event name and each property key
against the site's tracking plan (`#192`), null on a page view's name. A
property is declared only when the plan declares its key with the type its
value has, so a declared number key that carries a string is marked false.
Each session carries the five opening device fields (`#50`). Money (`#210`) is placed by when it moved, after
a session and a server event of the same instant, and money of one instant
by its id in byte order (see "Money in a journey" below).

A page holds at most `limit` things (50 by default and at most 200), where a
session header, a step, a server event and a movement of money each count once. A session cut by
the end of a page comes again at the top of the next page with its header,
marked `continued` and not counted, and with the steps the page before did not
hold. The cursor is the position of the last thing on the page (the time in
microseconds, the kind, the id and the step's time and id inside a session),
the site, a fingerprint of the actor and `as_of`, signed like the actors
cursor under a key of its own (HKDF info `molted-metrics journey cursor v1`),
so an actors cursor is refused here and a journey cursor there. Its payload
holds no user id. A cursor of another site or another actor, or changed by a
byte, is refused with a 400 that names `cursor` and one fixed message. A
journey keeps the five-second delay. A write that takes longer can still
cause a gap or repeat here. Only the actors list checks pending writes
(`#202`). `query/journey.itest.ts` pages a
journey at every limit from 1 to 16 and checks that the pages put together
are the journey, with no gap and no repeat, also while events arrive between
pages. A user's journey also answers `traits` (`#178`), each with its key,
value, source and when it was last written, in byte order of the key. They
are the values stored when the page is read, not as of `as_of`, on every page,
less those the site's settings now hide (see "Traits"), and a visitor's
journey has none. The headers are read by site through `sessions` with the links, the
steps of each session through `events_site_visitor_time` with the session's
visitor id, site and time bounds, and a user's server events through
`events_site_user_server_time`. `store/journey-plan.itest.ts` holds that each
reads one site's rows through an index that starts with the site.

**Progress through a saved funnel (`#87`).** `POST /v1/sites/{id}/query/funnel`
takes `slug`, `range`, optional entry `filters` and an optional session
`dimension`. See [Funnels](#funnels) for counting, timing and paging.

**Paths before a purchase (`#67`).** `POST /v1/sites/{id}/query/buyer-paths`
takes `range` and optional `limit`, with the same access and time limits
as the journey. The range selects payment days in the site's reporting
zone. Both explicit dates are included. The query takes `as_of` five
seconds before the server clock. Payments must have occurred and been
received before it, and account links must have been made before it.

For each account on this site, find the earliest stored positive, live
`payment` by `occurred_at`, then test whether it is in range. A repeat,
another currency or a tie cannot add a buyer. A renewal does not start
a path and a refund does not remove one. This count can differ from new
customers in `#65`. It uses only accounts, with the journey's ownership
rules. An explicit `user_id` wins. Otherwise only the linked user of the
checkout session can own the payment. A customer reference, an unlinked
checkout or a visitor id by itself supplies no account.

This report trusts stored links. The [accepted risk in `#259`](#the-ids-of-a-page)
applies here too. A buyer behind a shared network can supply checkout ids
for another visitor's session. If the payment linked that session to the
buyer's account, its pages can enter the buyer's sequence.

Each account contributes once to `buyers`. Take its last five retained page
views strictly before payment, including earlier days outside the range.
Use the site's links to that account, only sessions and events currently
labelled `person`. Within each session the step lookup checks both site
and session id and the same bounds and visitor as `#74`. A visitor id
cannot add a session. A later account link or override can change a past
result. A link need not precede the payment.

Order the steps across sessions by reception time, then event id, keeping
repeated paths. Group equal arrays of paths across the site's hosts. Rank
by buyer count descending, then by the paths in byte order. `truncated`
counts buyers in each row with more than five retained views. Expired
history or missing links can still shorten any path. Buyers with no
eligible pages count in `without_pages` and have no ranked row. Divide
a row's buyers by all `buyers`, including those without pages or outside
the top rows. `has_more` reports further sequences. For no buyers both
counts are zero and the rows are empty. The query reads stored data on
the query pool and returns no account, visitor, session or payment ids.

**Time to first purchase (`#566`).** `POST /v1/sites/{id}/query/purchase-time`
takes `range` and uses the Extended access, payment ownership, cutoffs and
first buyers of `#67`. The query also counts positive live payments without
an account in the range separately as rows. Per first buyer it finds the
earliest retained linked person session starting strictly before payment.
No event is required. The same link limits apply, including `#259`. Earlier
history may be absent and later links or relabelling can change the answer.
Postgres computes a continuous median in elapsed seconds from session
start to payment, averaging the middle two observations for an even count.
The bucket boundaries are 1, 24 and 168 elapsed hours, inclusive on the
lower end. Buyers with no earlier eligible session contribute only to
coverage. The report returns no individual rows or account identifiers.
With one eligible buyer, the median reveals that buyer's duration.

**Money in a journey (`#210`).** Both kinds of journey hold the actor's
money, live unless the body's `mode` is `test`, as the revenue routes take
it, and the answer says which in `mode`. The cursor is bound to the mode, so a
cursor of test money is refused for live money. Live money keeps the
fingerprint of the actor it had before, so a cursor made then still opens.
Who a row belongs to is read when the page is read, from the row as it is
stored then and from the links and shared marks made before `as_of`, never
from its attribution. Each row of this table is a test in
`query/journey-money.itest.ts`.

| How the row is tied | Whose journey | Why |
|---|---|---|
| `user_id` U | U's, and no visitor's, whatever session it names | The account is the root |
| no `user_id`, a checkout session linked to user U before `as_of` | U's | Rule 6, the session's linked user |
| no `user_id`, a checkout session of visitor V that no link names, V not shared before `as_of` | V's | Rule 6, the session's visitor id |
| the same, V marked as shared before `as_of` | nobody's | A shared visitor id is never the actor of money |
| an account whose linked sessions come from several visitor ids | the user's, and none of those visitors' | A visitor's journey leaves out linked sessions and money with `user_id` |
| a refund, a dispute or a reversal that names neither | its payment's, one step, by the provider's payment id in the same site, provider and mode | The provider ties it to one payment |
| any other row that names neither, such as a renewal tied only through its customer | nobody's (`#326`) | The customer can name several actors |
| a first invoice that holds its checkout session (`#277`) | nobody's until the hold ends | No rule reads a held session |

The rule is the one the list of revenue rows (`#310`) gives its actors by,
written twice and held equal by test (see "Who owns a row of money"). The timeline reads `mode=test` from
its address and shows the Revenue page's test money band, and the list's
links carry the mode.

**What has no branch.** The Revenue page and the timeline read links at two
`as_of` times, the list's first page and the timeline's own. A link made
between the two moves money of a checkout session from a visitor to a user,
so a row's link can land on the visitor's timeline after the money left it.
It is rare, a reload of the Revenue page fixes it, and nothing is built for
it. In the same way, the list shows money as soon as it is stored, and a
journey is taken five seconds before the server's clock, so money stored in
the last five seconds is in the list and not yet on the timeline its row
opens. A reload a few seconds later shows it.

So a repeat that names the account, or the end of a hold, puts money on a
journey the next time it is read, a link moves money of a checkout session
from the visitor to the user, and a shared mark takes it off the visitor. A
recompute that attributes money changes its `attribution_state` and nothing
about whose it is. A row is placed by `occurred_at`, which never changes, so
no cursor shows it twice. An entry holds `revenue_id`, `type`, `at`
(`occurred_at`), `amount_minor` (never negative, the type gives the
direction), `currency` and `attribution_state`. It holds no provider ref,
no account id, no label of a touch and no settled amount, so nothing in it is
text a sender or a visitor wrote. It holds no session of the touches either.
Money that copied its customer's or its payment's snapshot holds the
sessions of whoever paid first, so a refund that names another user, or a
visitor's checkout on a customer a signed-in user paid first, would show that
other actor's session and link the two with no proven identify (review of
`#210`).

The statement `-- journey money` reads a user's rows by the site, the mode
and the account id through `revenue_events_user_time` (migration `0035`), the
rows of the user's linked sessions through `revenue_events_session`, a
visitor's through its sessions and the same index, and refunds through
`revenue_events_payment`. It reads all of the actor's own rows on every page,
not only those after the cursor, because a refund after the cursor is found
through a payment before it. That is the money of one account or one visitor
id, never of the site. `store/journey-plan.itest.ts` gives both sites money
of the three kinds and holds the statement to the site's own rows. Without
the new index it read the site's money by time and removed 22,538 rows by
filter on one page, against a bound of 2,000.

The steps of a page are planned from the counts of the sessions on it, so a
page reads at most one step more than it has room for, whatever the sessions
hold (`store/journey-steps.itest.ts` holds 201 sessions of 300 steps to a page
of 200 to 201 rows). The counts only plan the reads. A session that held as
many steps as were read, while the page has room for more, is read again to
the page's end, so a wrong count never drops a step. Two costs are not bound.
Each page reads every link of a user to find the next sessions, so a user id
linked to thousands of sessions, such as a test account the whole team signs
in with, has slower pages. The steps of a session are read through the index
by site, visitor id and time and kept by the session, so a visitor id with
many sessions on one day reads the events of its other sessions in that time
too.

**The request.** `range` is a preset (`today`, `yesterday`, `7d`, `30d`, `90d`)
or two dates, `{ "from", "to" }` as `YYYY-MM-DD`, both days included. It is cut
in the site's time zone. `7d`, `30d` and `90d` end today, today included.
`metrics` is a list from the fixed list below. `filters` is a list.
`compare` (totals and series only) adds the period of the same number of
calendar days just before the range, cut in the same zone, so a comparison that
crosses the day the clocks change is 73 hours when the range is 72. A series
takes `interval`, `hour` or `day`, and chosen from the range when left out
(hours for two days or fewer). A breakdown takes `dimension`, `property_key`,
`sort_by`, `direction`, `limit` and `offset`. A body is strict, and a key the
schema does not know is refused.

**Metrics.** The list is `visitors`, `sessions`, `pageviews`, `events`,
`bounce_rate`, `avg_session_duration` and `views_per_session`. It is written
once, in `apps/server/src/query/definitions.ts`.

| Metric | What it counts | Time column |
|---|---|---|
| `visitors` | Distinct visitor ids among the events. Events with no visitor id are not counted | `events.received_at` |
| `pageviews` | Events of type page view | `events.received_at` |
| `events` | Events of every type, page views included | `events.received_at` |
| `sessions` | Sessions | `sessions.started_at` |
| `bounce_rate` | Sessions that were a bounce, divided by sessions, from 0 to 1 | `sessions.started_at` |
| `avg_session_duration` | Mean of `duration_seconds` of the sessions | `sessions.started_at` |
| `views_per_session` | Sum of `pageviews` of the sessions, divided by their number | `sessions.started_at` |

A rate or a mean over no sessions is null and never zero. A count over nothing
is zero. `visitors` counts distinct ids. An id lasts one day in the default
mode, so a person who comes back on another day is counted once for each day
in the range, and the number is not a count of unique people. In a series a
visitor who is in two buckets is counted in both, so the buckets can add up to
more than the total. A session is counted in the range where it started. One
that started before the range and runs into it is not counted, and one that
starts inside it and runs past its end is counted whole. An event is counted
by the time the server received it, so a session that crosses midnight has its
events in two days and its start in one. For that reason `pageviews`, counted
over events, can differ from the sum of the `pageviews` kept on sessions that
`views_per_session` reads, for an event that belongs to no session (a row from
before migration `0005`).

**Dimensions.** `channel`, `source`, `referrer_host`, `utm_source`,
`utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `landing_page` and
`exit_page` are on the session. `page_path` and `event_name` are on the event,
and `event_property` is one key of its properties, named by `property_key`.
`device`, `browser` and `os` (`#50`) are session dimensions. They filter
and group by the labels above, without versions. `country` (`#53`) is a
session dimension too. A country breakdown (including Live), or a country
filter on totals, a series, a breakdown or the actors list, adds
`country_lookup`. It gives the current server's file month or null,
`attribution_url` and `status`.
Status is `unconfigured` without a file, `current` in the release month
and the following month, then `stale`, on UTC calendar boundaries.
These describe the file on the server answering now. Historical country
rows stay readable after disabling the lookup. A breakdown by `kind` (`#113`) counts all kinds with activity unless
a kind filter narrows them. For a session metric it groups sessions.
For an event metric it groups events, including server events that have
no session. The same visitor may occur in multiple rows. A breakdown by
`event_name` has only custom events, because a page view has no name, and one
by `event_property` has only events that carry the key.
For `event_name` only, `rows[].declared` (`#100`) marks an exact own name
in this site's current plan. A missing plan or name gives false. The
Privacy route still refuses labels outside the current public plan.
A declaration says nothing about the trustworthiness of a property value.

For Extended native `event_name` breakdowns, `event_details: true` (`#59`)
adds `rows[].details` on the same snapshot with the same filters. The
`actors` count uses the event account, then the account linked to the
session, then the unlinked visitor ID. A row without any of these still
counts toward event totals. No actor identifiers leave the store.
`properties` holds the ten most frequent keys and up to five values
each, with counts and ties broken in byte order. As with property
breakdowns, values compare as text. Treat keys and values as untrusted.
Privacy refuses details. The CLI exposes them on `query events` only
with `--details --json --include-untrusted`.

**Which metric with which dimension.** A fixed table in code, used for a
breakdown and for a filter alike, and anything else is refused with
`validation_failed` and the fixed message "This metric cannot be asked with
this dimension." A session has no page path, event name or property, so a
session metric takes session dimensions only. An event metric takes the event
dimensions, and a session dimension too, read through the session the event
belongs to (a left join on the session id and the site). An event with no
session has null for it. `pageviews` is not asked by `event_name`. A breakdown
takes metrics of one table only, because the two are counted over different
rows and different times. Totals and series may mix them, and the two parts are
computed separately and put side by side. 119 pairs, 106 allowed.

| Metric | Fourteen session dimensions | `page_path` | `event_name` | `event_property` |
|---|---|---|---|---|
| `visitors` | yes | yes | yes | yes |
| `pageviews` | yes | yes | no | yes |
| `events` | yes | yes | yes | yes |
| `sessions` | yes | no | no | no |
| `bounce_rate` | yes | no | no | no |
| `avg_session_duration` | yes | no | no | no |
| `views_per_session` | yes | no | no | no |

`visitors` by `page_path` counts the ids of every event that has the path, a
custom event with an address included.

**Filters.** `eq`, `neq`, `contains` and `in`, on any dimension that is
available, joined with AND. `neq` keeps a row that has no value. `contains` is
case-insensitive, and `%`, `_` and the backslash in the value are escaped, so
they mean themselves.

**The kind of actor (`#249`).** A filter on `kind` chooses which kinds a report
counts, with `eq`, `neq` or `in` and the values `person`, `agent`, `bot` and
`crawler`. Any other value, and `contains`, is a `validation_failed` that
names the field and never the value, with the fixed message "A filter on kind
takes person, agent, bot or crawler, with eq, neq or in." The kinds counted
are the ones that pass every filter on `kind` of the request. With no such
filter they are `person`, so a filter on `kind` replaces the default, and
`neq` with `bot` counts people, agents and crawlers. Two filters that leave
no kind count nothing. It goes with every metric, because both tables hold
the kind. An event metric reads the kind of the event and a session metric
the kind of the session, and an event of a session has its session's kind
(see "Where the kind lives" under "Bots and scrapers"). The store reads a
request with no kinds as people only, so a caller that names none counts
people. Marked agent activity is outside that default. The live count takes kinds (`#116`). The sites summary counts people.

**Buckets.** The buckets of a series cover the range exactly, with no gap and
no overlap, and each row goes to the bucket whose start and end hold its time,
so a series adds up to the totals (for a count that adds, such as `pageviews`,
`events` and `sessions`). A day bucket runs from local midnight to local
midnight and a series has one for every day of the range, so a day with 23 or
25 hours has that length. When midnight happens twice (the clocks go back from
01:00 to 00:00) the day starts at the second one, which is the rule Postgres
uses for an ambiguous local time, so the first pass through that hour counts in
the day before. When there is no midnight the day starts at 01:00. An hour
bucket is one hour from the start of the range, counted in elapsed time, and
the last one ends where the range ends, so it is shorter than an hour when the
range is 23.5 or 24.5 hours long (Lord Howe on the days its clocks change). The label
is the local day, or the local hour, and the repeated hour on a day with 25
hours has the same label twice, told apart by `start`. A bucket with nothing
in it is there, with zeros and nulls, and buckets in the future are zeros.

**How visitors are counted (`#158`).** `visitors` is a count of distinct ids,
and Postgres counts those by sorting every row, which for a site's events of
90 days does not fit in memory. So wherever visitors are asked for, the
statement counts in two steps, one row for each visitor id first and the rows
after, which Postgres does with a hash. The answer is the same number, and
`query-equivalence.itest.ts` keeps the statements as they were before `#158`
and compares every rewritten one with them on the same rows of a real
Postgres. The rows are the hand-worked fixture, a slice of the demo data, and
rows made for the edges of a range in UTC, Havana, Lord Howe and Kolkata. A request
gets one of these statements, and the request alone decides which. A test
for each line of the two lists reads the SQL a request made.

For totals and a series:

- Session metrics, and event metrics without visitors, read the range in one
  pass, as before.
- Visitors with no filter on a session dimension are read bucket by bucket.
  For each bucket the events from its start to its end come from the index by
  site and time. Because the buckets tile the range, that is the bucket an
  event was given before.
- Visitors alone, with every filter on a session dimension (`#163`), are
  counted from the session rows (below), bucket by bucket. A session that
  starts and ends in one bucket inside the range gives that bucket and its
  visitor id from the row alone. The events of a session that the range or a
  bucket's edge cuts are read, one session at a time, and give their own
  buckets. Measured 2026-12-09 on 90 days by day for a site with 1.24 million
  events, through the API with the timing mark's limits and filtered to the
  channel that half of the sessions have, it took 520 ms before and 240 ms
  after.
- Visitors with another metric beside them and a filter on a session
  dimension, or with filters on both kinds of dimension, join the events to
  their sessions once and count in two steps.

For a breakdown:

- Session metrics, and event metrics without visitors, as before.
- Visitors alone by a session dimension, with no filter on an event
  dimension, are counted from the session rows (below).
- Visitors by a session dimension with another metric beside them, or with a
  filter on an event dimension, cut the events down to one row for each
  session and visitor id, join those to their sessions and count the distinct
  ids at the end.
- Visitors alone by page, with no filter on a session dimension, are counted
  as before, by walking the index by site, path and visitor id.
- Visitors by any other event dimension, or by page with another metric or a
  session filter, are counted in two steps.

**Visitors from session rows, and the three things that rests on.** A site
has about three events for each session, and a session row holds the visitor
id and the session's dimensions. So visitors by a session dimension are
counted from `sessions`. The sessions that start in the range and were last
active before its end give their value and visitor id from the row alone.
The sessions a range cuts (open at its start, or still open at its end) are
checked against their events in the range, because a row cannot say whether
such a session has an event inside. Events with no session make the row with
no value. A session's kind is read from its row and an event's from the
event, which is the same answer only while an event of a session has its
session's kind, which the store keeps itself (see "Where the kind lives").
It is the same answer as counting events only while three things
hold for every stored row, and `session-invariants.itest.ts` holds each on
the write path, through ingest, the resolver, the buffer and a real Postgres,
also when the clock steps back, when a batch is split around a refused event
and when the buffer is full:

1. An event carries the visitor id of its session.
2. An event's time lies from its session's start to its last activity. The
   store keeps this itself (see "Visitors and sessions" under Storage).
3. A session row and its events exist together. An event that names a
   session has that row, and a session row has at least one event.

The retention job (`#102`) and individual deletion (`#104`) must remove a
session when its last event goes,
or the third stops holding and these statements must go. On a running
install, rows restored, imported or changed by hand can break any of them
without an error. The `doctor` check `invariants` (`#185`) counts the rows that
break each, for each site. A filter on an event
dimension, or another metric beside visitors, cannot be answered from
session rows, so those requests take the statement that needs none of the
three.

The series of visitors under a filter on a session dimension (`#163`) rests on
the same three. It also reads a cut session's events only from its start to
its last activity, which is the second. A session that started before the
range is found when it started within 24 hours of the range's start, or
beyond that through the index of sessions that last 24 hours or longer. One
that started earlier and lasted less than 24 hours ended before the range,
by the second, so the search misses no session with an event inside. The
oracle holds both edges of the 24 hours. Totals and breakdowns under such a
filter still join every event of the range to its session, because page
views and pages are on the events. Reading the sessions first within the 24
hours before joining was measured on 2026-12-09 and not chosen: visitors by
page over 90 days took 700 ms that way against 600 ms for the join, because
the planner then also removes duplicate session ids, and it only won for a
week (52 ms against 120 ms).

*When a condition is broken.* Nothing fails and no error is shown. Visitors
by a session dimension then count the session rows where the events say
otherwise, so the same question asked with a second metric beside visitors,
which reads the events, gives a different number of visitors for the same
value. Nothing checks the three at run time. The tests of the write path
hold them for what the code writes, and migration `0011` widened the rows
written before it, once, on the session's own site only. A row changed by
hand or by a later writer that skips `insertBatch` is not checked again.

*A clock that steps back now lengthens a session.* Before `#158` the session
row kept the span the resolver had made, and an event received before its
session's start was left outside it. Now the row is widened to that event,
so the session's span and its duration grow by the step. The old code kept
the shorter span and duration.

**Limits,** each a named constant in `query/definitions.ts`:

| Limit | Value | Where it is held |
|---|---|---|
| Time for one request | 10 seconds, `LIMITS.statementTimeoutMs`, for each statement and for the whole read-only transaction, so a request that compares two periods has 10 seconds in all | `PgEventStore`, `set_config('statement_timeout', ...)` and `set_config('transaction_timeout', ...)` inside the transaction, for that transaction only |
| Connections for queries | 4, `QUERY_POOL_SIZE` in `db/pool.ts`, a pool of its own beside the 10 of the rest of the server. A query waits 2 seconds, `QUERY_POOL_WAIT_MS`, for one and then answers 503 `busy`. A request holds one connection, comparing included | `db/pool.ts`, `main.ts` |
| Size of a JSON body under `/v1` | 2 MiB, `MAX_V1_BODY_BYTES`, which holds the largest legal query (about 258 KB in ASCII and 1.55 MB with every character escaped). Over it answers `bad_request` | `app.ts` |
| Longest range | 366 days | the route, and again in the store |
| Hourly buckets | ranges of 31 days or fewer | the route, and again in the store |
| Filters in a request | 10 | the schema |
| Values in an `in` filter | 50 | the schema |
| Length of a filter value | 512 characters | the schema |
| Length of a property key | 64 characters, as in the event schema | the schema |
| Rows on one page | 25 by default, 100 at most | the schema, and again in the store |
| Rows reachable in a breakdown | 1000 over all pages | the schema, and again in the store |

A query whose connection wait runs out answers `busy` (503) and is logged by
class only. A body that is not read as JSON, because its content type is
something else or is missing, answers `bad_request` on every `/v1` route. A
preset that includes today, with `compare`, puts a day still in progress
against whole days, so its numbers are lower until the day ends. A property
value is compared and grouped as text, so the number 1 and the text "1" are one
row. A query that hits the time limit answers `query_timeout` (504) with the fixed
message "The query took too long and was stopped. Try a shorter range or fewer
filters." The log line has the route pattern, the class and the driver code,
and nothing of the request. A breakdown pages by an offset. Rows are ordered by
the sort, then by the value in byte order, so ties never reorder and a page
never repeats or drops a row. An offset is simpler than a cursor and is enough
for a table that ends at 1000 rows. It can repeat or drop a row if events
arrive between two pages, which a cursor alone would not prevent for a sort by
a count either. The actors list (`#68`) has the first cursor, and it holds the
time of its first page as well, which is what keeps its rows still (see "The
first cursor" above).

**What keeps a request out of SQL.** A metric, a dimension, a filter operator,
a sort field and a direction are each a member of a fixed list, checked by the
schema. Each one then selects a fragment of SQL from a map written in
`store/pg-query.ts`, which refuses any key that is not its own. A filter
value, a property key (`properties ->> $n`), a date, the time zone and the
limits are bound parameters. The only identifiers made at run time are
`m0`, `m1` and so on, from a counter. All of this is inside the `EventStore`
implementation. The lists in `store/import-boundary.test.ts` distinguish
direct table access from using the query builder. Only `pg-event-store.ts`,
`pg-history-query.ts` and `pg-marker-comparison.ts` can import the builder
in production. The latter two reuse the native queries without direct
event table or identity link access. The test fails when an unlisted
source file imports the table module or the query builder, or when
another source file that is not a test holds text that names
an event table after `from`, `join`, `into`, `update`, `delete from` or `table`,
or as the first argument of a Kysely call such as `selectFrom`. The text scan
reads raw text. It does not see a table name built from parts or taken from a
variable, SQL held in a file that is not JavaScript or TypeScript (the
migrations, for one), or a statement that reaches an event table through a
view or a function. A test file may name a table, because it checks the
database directly.

**What comes back.** Every value in a row is text a stranger wrote and is
returned as a JSON string exactly as stored. A client must render it as text
and never as HTML or as a link. Every answer carries
the freshness block, which "Freshness" below describes.

**Plans.** The totals, the series and a breakdown on a fixture of 40,000 events
of one site among 200,000 read the one month in the range through the index by
site and time that carries the reports' columns (`events_site_time_cover`,
since `#158`), and the sessions queries and the count of visitors from sessions
read `sessions_site_started_cover`, or `sessions_site_landing_page` and
`sessions_site_exit_page` alone for visitors by entry and exit page. The
fixture is vacuumed first, as
autovacuum leaves a table, because Postgres reads such an index alone only
for rows a vacuum has seen. Whether Postgres alone is fast enough at the
target size is not tested here. The timing run does that (`#52`, and `#158` for
the run after the change).

## Security

- First run: the server is claimed once, with a bootstrap token that only
  someone with access to the machine can read. Built by `#47`, see "The
  owner's sign-in" below.
- Dashboard sessions are cookies with `HttpOnly`, `Secure` and `SameSite`.
  These belong to the operator's own sign-in, not to visitors.
  State-changing requests from the dashboard carry a CSRF token. Built by
  `#47`.
- API keys are stored hashed, shown once, and scoped. Built by `#55`, see "API
  keys" below.
- Integration secrets are encrypted with a key from the environment. The
  first is a site's identify secret (`#55`).
- The ingest endpoint is public by nature. It has a cap on size and on time
  for a body, limits on rate for each site and each routable client address
  (held as a keyed hash in memory for at most an hour, never stored), a
  check of the page's host name against the site's list, and it never
  reflects input. Every drop is counted by reason. The host name check stops
  accidents. It is not authentication. Someone with many addresses can fill
  a site's limit and get its real events dropped until it refills, and
  anyone with the public site key can add to its drop counts within the
  limits. Built by `#66`, see "Ingest limits".
- The Stripe webhook is public by nature too and gated by its signature. It
  holds at most 16 bodies in flight for the whole server and 4 for each
  globally routable client address, whose keyed hash (its /48 for IPv6) is
  held in memory only while that address has a body in flight, never stored
  or logged. 4 more are kept for Stripe's published webhook addresses
  (`#318`), which are never a gate on their own. Built by `#29`, see "Stripe
  adapter".
- The server passes a dashboard path through only for a signed-in owner,
  except the sign-in page and its assets. The dashboard has no auth logic
  of its own.
- The dashboard ships a strict content security policy, with a per-request
  nonce for the inline script Next.js needs, and loads nothing from another
  host. Safe rendering of visitor text is built with the first
  page that shows any, not in a late review. See "The content security policy
  of the dashboard" below.
- Every guard has a test that was seen to fail.

### The owner's sign-in (`#47`)

**One owner, claimed once.** While no owner exists, `GET /v1/claim` answers
204 and `POST /v1/claim` takes the bootstrap token, an email and a password
and makes the owner. It does not sign in. The token is
`METRICS_BOOTSTRAP_TOKEN` from the server's environment, which `pnpm init:env`
writes and the environment check requires, and it is compared in constant
time over the SHA-256 of both values. After the claim both routes answer 404,
also with the right token, for as long as the owner exists. The `owner` table
holds one row at most, by a check on its key, so two claims at once cannot
both win. A server with no token refuses the claim as if the route were not
there. The token works whenever the install has no owner. A backup from before
the claim restored over the database, or the owner row deleted by hand, opens
the claim again to anyone who holds the token. The owner may change
`METRICS_BOOTSTRAP_TOKEN` in `.env` after the claim, and should when the old
value may have been seen. The server reads the new one at its next start.

**The password** is hashed with argon2id from Node's own `crypto.argon2`, with
19 MiB of memory, two passes and one lane, a 16 byte salt and a 32 byte hash,
stored as a PHC string (`auth/password.ts`). No package is added for it.
Checked on 2026-12-08: the Node 26.14.0 documentation
(nodejs.org/docs/latest-v26.x/api/crypto.html) gives `crypto.argon2` no
stability marker of its own, so it has the module's "Stability: 2 - Stable",
and it prints no warning. The parameters are one of the minimum configurations
of the OWASP Password Storage Cheat Sheet, read the same day in the
CheatSheetSeries repository. A new password has at most 1024 characters and
at least 12 that are not white space (`#164`). A sign-in
with a wrong email still checks the password against a stand-in hash, so a
wrong email and a wrong password take as long and answer the same 401.

**The session.** `POST /v1/auth/sign-in` sets `mm_session`, a random 32 byte
token in base64url, with `Path=/`, `HttpOnly`, `Secure`, `SameSite=Lax` and a
life of 30 days, and answers the session's CSRF token. Only the SHA-256 of the
token is stored. The cookie is always `Secure`. Checked on 2026-12-08: the
Chromium that Playwright drives here (158.0.8127.88) keeps a `Secure` cookie
set over plain `http://localhost:<port>` and `http://127.0.0.1:<port>`, also
one set by the answer to a form post, and sends it back, so a local install
works. A public host name needs TLS in front of the server (`#85`). Safari and
Firefox were not tried. `POST /v1/auth/sign-out` deletes the session's row, so
the cookie replayed later finds nothing, and clears the cookie. `GET
/v1/auth/session` gives the owner's email, the CSRF token and the end of the
session to that session only.

**The gate.** Every route under `/v1` needs a live session except four
method and path pairs, `GET`, `HEAD` and `POST /v1/claim` and `POST
/v1/auth/sign-in` (`PUBLIC_V1` in `auth/routes.ts`), and one route that its
own signature gates instead, `POST /v1/integrations/stripe/{site}` (`#29`,
`SIGNED_V1` in the same file, one path segment deep and `POST` only). The
route walk checks it answers 400 to a request with no signature, whatever
cookie or key it carries. The gate runs on the
whole prefix before any route, so an unknown path answers 401 too. A `POST`,
`PUT`, `PATCH` or `DELETE` made with the cookie must also carry the session's
CSRF token, in `x-csrf-token` or, for a form, in the field `csrf_token`,
compared in constant time, or it answers 403. That includes the query routes,
which are `POST` requests that only read, so the dashboard's server client
reads the token from `GET /v1/auth/session` once for each request and sends it
to those three routes and to no other call (`#164`). There is no environment switch, header or flag that turns
the gate off. A test walks the OpenAPI document and the app's route table and
calls every `/v1` route without a cookie, and every one outside the public
list must answer 401. API keys (`#55`) join the same gate, see "API keys"
below.

**Forms.** The claim, the sign-in, the sign-out and, since `#147`, the pin of a
site are plain HTML forms with no script, posted by the browser to those
fixed paths. Each route takes JSON for the API or a form, and answers a form
with a 303 to a fixed page of the dashboard: `/` after a sign-in or a pin,
`/sign-in` after a claim or a sign-out, and
`/sign-in?error=claim`, `?error=sign-in`, `?error=invalid` or `?error=busy`
when a form was refused. The page shows a fixed sentence for each of those
words and nothing for any other value. A form must show that it came from a
page on this origin, with `Sec-Fetch-Site: same-origin` or an `Origin` whose
host and port are the request's `Host`, and any request that a browser marks
as made by a page on another origin is refused with 403. That stops a page
elsewhere from signing a person in to an account of its choosing.

**The attempt limit (`#47`, `#164`, `#317`, `#341`, `#367`).** The claim and the sign-in each
have four limits, held in memory and forgotten at a restart. Each client may
make 10 attempts in a sliding minute and 240 in the last day, and the whole
install 60 in a minute and 1,440 in a day. The day is the last 24 hours,
counted in buckets of an hour, so an attempt leaves it between 23 and 24
hours after it was made. At most 1,440 failed attempts fit in any 23 hours, and up
to 2,880 in some 24 hours (240 and 480 for one client). 1,440 a day is the
long-run rate. Every limit is checked before any of them counts,
so an attempt that one refuses is counted by none, and a limit opens again
once the attempts it counted have left its window. Over any limit the answer is the same 429
`rate_limited` with the fixed text "Too many attempts. Try again later.",
whatever the body holds, and a form is sent to `/sign-in?error=busy`. The
answer does not say which limit was hit. The numbers are not settings. An
operator who wants stricter ones sets them at the reverse proxy (`#85`).

A sign-in counts against all four limits while the server checks the
password and creates the session. Once the session exists, the server gives
that attempt back to the client's day and the install's day (`#367`). A script
that signs in every few minutes can keep doing so without spending the day.
A full day still stops a correct sign-in before the password check. Both
minute limits keep every attempt because even a correct password costs the
work of a hash. The claim keeps all four counts even when it succeeds once.

Each sign-in holds a function that can subtract one from each of the two
hourly counts it raised, once. It needs no address, client hash or request
to do that. Checks can finish in any order. When an hour falls out of the
day, a new hour gets a new counter in its place. A late success can reach
only the old counter. A wrong password, a wrong email and a session the
server could not create all leave their counts in place.

What is held, and why. A client is known by its address as `client-address.ts`
reads it, so the trusted proxy rules of ingest apply. The address is reduced
by `addressBucketKey`, the one place the ingest limits and the Stripe webhook
reduce it too (`#317`). An IPv4 address stays whole, an IPv4-mapped address is
the IPv4 address it holds, and an IPv6 address is its /48. The result goes
straight into an HMAC-SHA-256 with a key of 32 random bytes made when the
server starts and never written anywhere, and only the hash is kept, with the
times of that client's attempts in the last minute and its counts for the
hours of the last day, for at most a day after its last attempt, and only for
these two routes. Each route with clients in memory sets one timer to forget
expired clients at the turn of the hour, even if nobody tries again. A
client whose last day count was given back stays until its minute expires.
The timer also wakes for the earliest such expiry. It never keeps the server
running and stops when the last client expires. At a sweep up to 1,440
clients can have an attempt left in the day and up to 60 more can have only
a successful sign-in left in the minute. Each client holds up to 24 hourly
counters. At most 10,000 clients are held either way. When that many are, a new client is held to the
install's caps alone and nothing more is kept. The hash and the address are never stored, never logged and never put in
an answer, and the leak test checks that. The reason to hold anything at all:
with one limit for the whole install, as `#47` first built it, one stranger
sending a bad attempt every six seconds kept the owner out for as long as they
liked.

Why the /48 (`#317`). Guessing is bounded by the install's cap whatever a client
is. The client's limit is there so one stranger cannot fill that cap, and six
clients fill it (60 divided by 10). So the prefix decides how many clients one
stranger holds for nothing. With the whole address, one home line or one
cloud server holds 2^64 of them. A /64 would leave 256 to a home line with a
/56 and 65,536 to a free tunnel broker's /48. A /56 would still leave the /48
256. A /48 makes one free allocation one client. The facts are in "Bursts and
addresses" in `docs/stripe-notes.md`, checked 2026-12-11. Hurricane
Electric's free tunnel broker hands anyone a /48, RIPE-690 recommends a /48
for businesses and a /56 for homes, and AWS gives a VPC a /56. The cost falls
on neighbours. A stranger flooding from the owner's own /48 keeps the owner
out from that network until a minute after the flood. **Assumption, not
checked:** a mobile carrier's pool, a campus or a cloud region can put many
unrelated people in one /48. Such a stranger could keep the owner out from
anywhere with six clients through the install's cap, so the wider prefix
adds little that the cap did not already allow. One person can still hold
several /48s, from several tunnels or cloud accounts, or several IPv4
addresses.

An address that is not globally routable (the ranges of
`SHARED_ADDRESS_RANGES`, which `addressBucketKey` gives no key) and a socket
with no address are a client of their own by the whole address, as before
`#317`. The ingest limits and the webhook give such an address the server's
cap alone, but here that would let a stranger behind a proxy that hides
clients guess 60 times a minute instead of 10. **Behind a proxy that is not
named in `METRICS_TRUSTED_PROXIES`, every person is one client.** That
includes the compose stack reached through a reverse proxy on the host,
because Docker's published port shows every request as coming from Docker's
gateway. One stranger sending an attempt every six seconds then keeps the
owner out of the claim and the sign-in for as long as they like. The fix is
to name the proxy, or the gateway, in `METRICS_TRUSTED_PROXIES`. IPv4 clients
inside a single translation /96 share one bucket unless the operator
configures `METRICS_TRANSLATION_PREFIXES` (`#329`).

What a guesser gets (`#341`, measured on `3e5583a`, 2026-12-11). Before the
day window the install's cap of 60 a minute was the only bound on guessing,
because clients are cheap. That is 86,400 passwords a day and about 31.5
million a year against the one account, whose password needs only 12
characters that are not white space. With the day it is 1,440 a day and
about 525,600 a year, 60 times fewer, however many addresses the guesser
has. The claim gets the same, against the bootstrap token, and only until an
owner exists, since the route answers 404 before the limit after that. The
token `pnpm init:env` writes is 32 random bytes, the server refuses one
shorter than 32 characters of a 64-letter alphabet, and both sides are
hashed with SHA-256 and compared with `timingSafeEqual`, so only a token
picked by hand is at risk. One guess at the sign-in costs one argon2id hash
(19,456 KiB, 2 passes, 1 lane), measured at about 18.5 ms of CPU on an Apple
M1 Max. At the minute's cap that is about 1.1 s of CPU a minute for each
route, and the day's cap brings a sustained rate to one a minute. A refused
attempt hashes nothing and answers in under 0.1 ms, through the minute or
the day alike.

What a flood can still do, and the trade. Every limit that bounds guessing
also counts the attempts of strangers against the owner, so a cap low enough
to bound guessing is a cap a stranger can fill. Six clients are enough to
fill the install's, and one behind a proxy that is not trusted (above). It
costs two things.

- 1,440 attempts sent once keep every new sign-in out for up to 24 hours
  after the last one.
- 1,440 a day keep the owner out for as long as they go on. The buckets line
  up with the clock's hours (`Math.floor(at / 3_600_000)`), so the moment
  the oldest one falls out is public. About 60 places free at the start of
  each UTC hour, and a refused attempt costs the sender nothing, so a sender
  can ask every second and take any place that frees before the owner does.
  The review of `#366` simulated a sender that bursts at each hour, and the
  owner got in 0 times out of 384 tries over four days. Before the day
  window, the same took 60 a minute, 86,400 a day.

Behind a proxy that `METRICS_TRUSTED_PROXIES` does not name, every person is
one client, and it takes 240 attempts once, or 10 at the start of each hour,
where before it took 10 a minute. A restart, the way out below, also gives a
guesser a fresh day, so a lockout that drives the owner to restart buys the
attacker 1,440 more guesses. The trade was taken because the owner has the
machine and a session of 30 days, against 86,400 guesses a day at a minimum
of 12 characters. A way in that a stranger cannot use up is what would
separate the two harms (`#362`), and a success that gives back its count
(`#367`) keeps honest sign-ins from spending the day. A lower day cap would
bound guessing harder and make the lockout cheaper to hold. 1,440 is one
attempt a minute on average, far above what one owner needs. A limit at the
reverse proxy (`#85`) is the place for anything stricter.

The way out of a lockout. Nothing here is a way in over the network that
passes the limit. A session the owner already has is never limited, so an
owner who is signed in stays signed in for the 30 days of the session, and
API keys are never limited either. A restart of the server forgets every
count (`docker compose restart server`), and the owner signs in at once if
the stranger has stopped. If the stranger has not, the restart opens the
minute and the day again for them too, and the place to stop them is the
reverse proxy, or `METRICS_TRUSTED_PROXIES` when every person looks like one
client. `owner:reset` does not lift a lockout. It runs in its own process and
never touches the counts, and it signs every session out, so it is for a
password that may have been guessed, not for a lockout. The limits are held
by each server process, so a second server on the same database
(`METRICS_JOBS=off`) has its own and the install's caps count once for each,
and the way out is to restart every server.

What this does not do. NIST SP 800-63B (pages.nist.gov/800-63-4/sp800-63b.html,
the page dated 2025-08-26, read on 2026-12-11) asks a verifier to disable an
authenticator after no more than 100 consecutive failures, to check a new
password against a blocklist of common and leaked ones, and to require 15
characters for a password used alone. This tool does none of those three. A
check of a new password against a list shipped in the repository is `#360`,
counts of refused and failed attempts that an operator can see are
`#361`, and a second factor, passkeys and an allowlist of addresses are
`#362`.

The token, the email and the password never reach a log line or an answer.
The leak test (`log-leak.test.ts`) drives every answer of these routes and
checks both.

**The Host a request names (`#164`).** A request to `/v1` or to a dashboard
path is refused with 403 `forbidden`, before anything else runs, unless its
`Host` is a loopback name (`localhost`, `127.0.0.1` or `[::1]`, any port), the
compose service name `server` (any port), which the dashboard reaches the
server by and which no public DNS name can be, or the host and port of
`METRICS_PUBLIC_URL`. A Host with no port means the default port of that
address's scheme. Without this check a page on a name an attacker controls
could point the name at this machine (DNS rebinding), and the browser would
send that name as both the `Host` and the `Origin` of a form, which the form
check would take for the same origin. The form check compares the `Origin`
with the `Host` only after the `Host` has passed. The decision is made on the
target as sent, and a target with a dot segment is refused with 400 before it,
because the router resolves such a path, so `/health/../v1/sites` would
otherwise be routed to `/v1` while its text names an exempt path. `/api/event`, `/script.js`
and `/health` take any Host, because sites anywhere send events and load the
script. A public host name must therefore be set in `METRICS_PUBLIC_URL`, or
the server refuses it. An install on loopback needs nothing, since the default
is `http://127.0.0.1:<METRICS_PORT>`. The refusal is logged with the route name
`(host)`. It uses `forbidden` and no new code, because that code already means
"refused for where the request came from" and maps to one status.

**The dashboard behind the gate.** The forwarder passes a dashboard path on
only when the request carries a live session. The exceptions are `/sign-in`,
the files under `/_next/static/`, `/up.txt` and `/favicon.ico`, matched on the
path as sent, and a static path with a dot segment, a percent sign or any
character outside a short list is never open. Every other request is answered
with a 303 to `/sign-in` and the dashboard never sees it. `/sign-in` shows the
claim form while `GET /v1/claim` answers 204 and the sign-in form after. A
signed-in page has a sign-out button in the top bar. The dashboard still has
no auth logic. It forwards the owner's cookie and the CSRF token it read.

**The password reset** is a command run on the machine, never a route and
never an email. In the compose stack it is
`docker compose exec -e METRICS_OWNER_PASSWORD server node
dist/owner-reset.js`, after `read -rs METRICS_OWNER_PASSWORD; export
METRICS_OWNER_PASSWORD` so the password is not on a command line, and in a checkout `pnpm owner:reset` with
`METRICS_DATABASE_URL` and `METRICS_OWNER_PASSWORD` in the environment. It
reads the password from the environment and never from an argument, sets the
new hash and deletes every session in one transaction, prints how many
sessions it signed out, and sends nothing. It does not lift the attempt
limit, which only a restart of the server forgets (see "The attempt limit").

For HTTPS at the edge, see [operations](operations.md) (`#85`). See [setup](#resuming-setup-95) for command-line claims.
More than one person is outside v1. API keys are `#55`, below.

### Site changes and deployments (`#449`)

[The marker contract](site-markers.md) uses five operations under
`/v1/sites/{id}/markers`. The dashboard and CLI share the generated
API types. Full dates use the current site zone. Results sort by
instant and UUID with a bounded page and a cursor tied to site, zone,
window and anchor time. Readers need read scope and operators need
manage for manual creation, corrections and removal. Delivery rejects
owner sessions. A job attests success on production and holds a
separate standalone key. No provider credentials or callbacks.

A site row lock serializes changes with policy and archive decisions.
`sites.settings.marker_automation` must be boolean true to accept a
delivery. Marker writes never enter the visitor, revenue, tracking or
freshness stores. The separate `site_markers` table holds the site,
random marker ID, UTC instant, category, untrusted public label,
bounded source, automatic flag and revision. A unique per-site SHA-256
reference digest handles retries without retaining provider IDs.
It is for deduplication and offers no secrecy for guessable IDs.
A delete removes every display field. Referenced markers retain only
site, ID and digest to prevent resurrection. An edit or removal blocks
replay even if a later edit restores the earlier metadata. Updates
and deletes require the current revision. Lists are live across page
requests. Recheck after a concurrent change.

### Change comparisons (`#450`)

The [comparison contract](site-markers.md#compare-a-change) reads one
active site and the current marker revision. A repeatable-read transaction
on the bounded query pool checks the site zone and any requested funnel
revision or base currency. Both periods read the same snapshot. The
read route reuses history and native visitor totals, the existing
session conversion query with a single constant grouping label, saved
funnel progression, revenue totals and payment checks. The numerator
deduplicates across all matching sessions. Neither a sum of daily
distinct counts nor a sum across source rows recovers that number.

The owner dashboard calls the generated client from one change panel.
A chart question or site change remounts it. A later selection cancels
the previous read and ignores any late reply. This browser client
has an explicit allowlist for list, create, edit, remove and compare
on the current site. The display choices stay in page memory. There
is no customer report surface or delivery permission here.

### API keys (`#55`)

**The key.** A key is `mmk_<id>_<secret>`. The id is 12 characters from
`a-z0-9`, drawn from the system's random source with no bias. It is public,
stored, and shown in the list, and the server finds the key's row by it. The
secret is 32 random bytes in base64url. The full key is in the answer that
made it and in no other answer, line or table. The database holds the SHA-256
of the whole key, and the gate compares the hash of the key it is given with
the stored one in constant time. A key of another shape, an unknown id, a
wrong secret and a revoked key all get the same 401. A request that names an
unknown id still hashes and compares, so it does the same work.

**Why a fast hash.** A slow password hash makes each guess at a short secret
that a person chose expensive. A key is not chosen and holds 256 bits, so a
slow hash makes no guess harder in practice and makes every request with a
key slower. Checked on 2026-12-08, NIST SP 800-63B-4 (August 2025, section
3.1.2.2, pages.nist.gov/800-63-4/sp800-63b.html) asks for an approved hash
for a look-up secret of at least 112 bits, and a salted password hash only for
a shorter one. SHA-256 is approved (FIPS 180-4). The id in the key makes the
lookup one probe of a primary key, so no hash has to be compared against every
row.

**Scopes.** The four general scopes can be combined. Only the owner
can issue or revoke a separate `markers` key, always restricted to one
site. No scope gives another.

| Scope | Gives |
|---|---|
| `read` | Every `GET` a key may use except key lists and import status, plus the read-only query `POST` routes |
| `manage` | Site, marker and funnel changes, pins, key management, the identify secret and historical imports including status. The list of keys is here because it shows every key's scopes and site (`#165`) |
| `markers` | Only `POST /v1/sites/{id}/markers/deliver` on an opted-in site. No access to reports, settings, manual marker edits, key management, money or visitor data |
| `ingest` | Server events (`POST /v1/events`, `#73`), the backend identify (`POST /v1/identify`, `#83`) and reported page requests (`POST /v1/page-requests`, `#89`). The key is the proof of an identify, so an `ingest` key can link the open session of any visitor whose address and user agent it has to any user id, and can mark visitor ids as shared. It is as trusted as the site's backend |
| `revenue` | Revenue events (`POST /v1/revenue`, `#14`). Kept apart from `ingest` on purpose, so a leaked ingest key cannot invent money |

The scope of each route is a rule in `KEY_RULES` (`auth/keys.ts`), checked by
the gate before the route runs. A route with no rule refuses every key with
403. The claim, the sign-in, the sign-out and the session route have none, so
a key never reaches them. `ingest` against `revenue` is tested at the scope
check and through two routes made only in a test that go through the same
gate with a rule each, and on the real routes since `#73` and `#14`.

**One site.** A key may be restricted to one site. It gets 404 for any route
of another site, the same answer as a site that does not exist, so the
existence of a site does not leak. That covers a site, its query routes, its
pins and its identify secret. It gets only its own site from the list of sites
and from the summary, whose `totals` then count that site only. It cannot
create a site (403). It may change its own site's name, settings and archived
state, but not its `slug` or `hostnames` (403, before any uniqueness check).
Those need the owner or a key for every site, for two reasons. A 409 for a
taken value would tell the key which slugs and host names other sites hold,
and a site's host names decide which origins ingest answers. It sees and
revokes only the keys restricted to its own site. A key for every site may do
all of that on every site (`#165`).

**No escalation.** A key may make a key only with scopes it holds itself, and
only for its own site or a narrower one. A key restricted to a site cannot
make a key for every site (403), and one for another site gets 404. The same
rule decides which keys a key may revoke: only one it could have made, so a
`manage` key cannot revoke a key with a scope it lacks (403). The owner may
revoke any key (`#165`).

**Only the key decides.** A request whose `Authorization` header names an API
key, `Bearer` and a value that starts with `mmk_`, is decided by the key
alone, also when the key is bad, and its cookie is not read, so a page can
never lend its cookie to a request that names a bad key. Any other
`Authorization` header, such as `Basic` from a proxy with a password in front
of the server or a `Bearer` value of another kind, is not read for access, and
the cookie decides as if the header were not there, so the owner can still
sign out behind such a proxy (`#165`). A key needs no CSRF token. A
browser does not send the header across origins on its own, and the server
allows no cross-origin request to `/v1`. The Host check of `#164` applies to
keys too. A backend that calls the API through a public host name needs that
name in `METRICS_PUBLIC_URL`, and one inside the compose network uses the
service name `server`.

**Last used and revoked.** The gate writes a key's `last_used_at` when it
accepts the key, at most once a minute, so a busy backend does not write on
every request. The write runs beside the request and is not awaited, so a
write that fails never fails the request. It is logged as
`key_used_write_failed` with the error's class and code, and the shutdown
hook waits for writes still in flight before the pool closes (`#165`). The list
shows it. `DELETE /v1/keys/{id}` sets `revoked_at` and keeps the row, so the
list shows the key as revoked, and the gate refuses it from then on.

**Revoking takes the keys a key made.** Each key records the key that made it
(`created_by_key_id`, null when the owner made it), and the list shows it.
Revoking a key also revokes every key it made, and every key those made, in
one transaction, and the answer says how many keys the call revoked
(`revoked_count`). Without this, a leaked `manage` key could make keys of its
own before it was noticed, and they would outlive its revocation. A key being
made by a key takes a shared lock on its maker's row and checks that the maker
is live, and the revoke locks the row first and repeats its walk until a pass
revokes nothing, so a key made at the moment of the revocation is either taken
by it or refused (401). A key goes with its site when the site is deleted, which only
`demo:reset` does.

**The identify secret.** Each site may have one secret that its backend signs
browser identifies with (`#83` verifies them). `POST
/v1/sites/{id}/identify-secret` makes it or replaces it and answers it once,
with `replaced` true when it replaced an earlier one. Since `#83` the secret a
rotation replaces still checks a proof for 24 hours, and the answer says until
when in `previous_valid_until`, so the site's backend has time to change to
the new one. For a secret that leaked, `?previous=drop` makes the replaced
secret stop at once, and the answer's `previous_valid_until` is null. A key
with `manage` for a site can rotate the secret
and read the new one, and so sign any user id on that site. A `manage` key is
therefore the site's administrator. It cannot be stored
as a hash, because the server has to compute HMACs with it, so it is sealed
with AES-256-GCM from Node's own `crypto` under `METRICS_ENCRYPTION_KEY`
(32 bytes, which the environment check requires as 64 lower case hex
characters), with a fresh 12 byte nonce from the system's random source for
each value, a 16 byte tag, and the site's id as additional data, so a value
copied to another site's row does not open (`auth/secret-box.ts`). Checked on
2026-12-08 against the Node 26.14.0 documentation
(nodejs.org/docs/latest-v26.x/api/crypto.html), a decipher refuses a tag whose
length does not match `authTagLength`, and since v26.0.0 a GCM tag other than
128 bits is refused unless that length is set. Both sides set it. That a
random 12 byte nonce is the length NIST SP 800-38D recommends for GCM, and that
one value sealed for each rotation stays far below its limit on random nonces
for one key, is an assumption from that standard, not checked again here. The row
names the key version it was sealed under, 1 today, so a later change of the
encryption key can still open older values. Changing `METRICS_ENCRYPTION_KEY`
today makes every stored identify secret unreadable, and each must be rotated.

Nothing at boot compares the key with the stored values. The `doctor` check
`encryption_key` (`#186`) does, through `GET /v1/identify-secrets/check`, for
the `manage` scope and for every site, so a key restricted to one site is
refused. The server tries to open every stored value, the current secret of
each site and the previous one while it still checks a proof, with the key it
has now, and answers only how many it tried and, for each site by id and
slug, whether each opened. A key version it does not know counts as not
opening. The text a value opens to is dropped at once. No fingerprint of the
key is stored, because trying the real values tests what matters and stores
nothing new, so no migration was added. The answer, the log lines and the
errors hold no key, secret, nonce, tag or anything derived from one, which
`apps/server/src/doctor/key-check.test.ts` and `key-check.itest.ts` hold by
searching every output for the keys and secrets in text, hex, base64 and as a
SHA-256. The check fails and names the sites when a value does not open, is
`skip` when nothing is sealed and `blind` when it cannot read (see
`docs/doctor.md`).

**What is never shown.** No key, secret, hash or identify secret is in a log
line, a list, an error or any answer but the one that made it. The leak test
(`log-leak.test.ts`) drives the key routes and the identify secret and checks
both. The route walk calls every `/v1` route with a key that is not live, which
must answer 401, and with a live key that holds only `ingest`, which must
answer 403 on every route but `POST /v1/events` (`#73`) and `POST /v1/identify`
(`#83`), the two routes of that scope. A key with every other scope must answer
403 there.

**Not in the config file.** Keys are never declared in `metrics.config.json`,
on purpose, because the file is committed to a repository. The CLI's `keys
create`, `keys list` and `keys revoke` (`#77`) call these routes.

### The content security policy of the dashboard

Built by `#44`. The server sets the policy and the dashboard does not, so the
dashboard keeps having no middleware and no proxy file of its own. For every
request the forwarder passes on, it makes a nonce from the system's random
source (18 bytes, 24 base64 characters, a new one each time), builds the
policy in `apps/server/src/csp.ts`, and sends it to the dashboard as the
request's `Content-Security-Policy` header. Next.js reads the nonce from that
header while it renders and stamps it on its own scripts. Measured on
2026-12-06 and 2026-12-07 on the built dashboard (Next.js 16.5.0, standalone),
a request with the header got the nonce on all 12 script tags and one without
got none. The same policy is set on the answer. Any policy header a client
sends is dropped first, and any policy or report only policy the dashboard
answers with is dropped, so a visitor cannot pick the nonce and a page cannot
weaken the policy. The forwarder's own 502 carries it too. The forwarder also
sets `X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin` on
every dashboard answer. Every answer the server makes itself carries
`X-Content-Type-Options: nosniff` too, set in one place in `app.ts` (and in the
two answers made before the app runs, for a request the parser refuses). A
test walks every route in the OpenAPI document and the error paths and finds
the header on each. `script-src 'self'` makes every same-origin response a
possible script source. `nosniff` keeps JSON and error bodies from ever being
one, so no route may answer attacker-shaped content with a JavaScript content
type. `/script.js` is the one script the server serves and still loads.

```
default-src 'self'; script-src 'self' 'nonce-<nonce>'; style-src 'self';
img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none';
base-uri 'none'; frame-ancestors 'none'; form-action 'self'
```

There is no `unsafe-inline` and no `unsafe-eval` anywhere, no `strict-dynamic`
(scripts that Next.js loads at run time come from this origin, which
`script-src 'self'` allows), no host, no `data:` and no
`upgrade-insecure-requests`, which would turn a local install's own requests
into https. Styles come from the origin and from nothing inline. That works
because the dashboard writes no `style` attribute and no `<style>` element
into its HTML. Recharts writes `style` attributes in the HTML it renders on the
server, so the charts are drawn in the browser only (`ClientOnly`), where React
sets a style through the element's style object, which the policy allows. The
bar list draws its bars as SVG rects. A nonce makes every page render per
request, which every dashboard page does already. A report endpoint for
violations is not built. The browser flow `e2e/visitor-text.spec.mjs` loads the
pages under the policy and counts violations and payloads that ran.

## Decisions

| Decision | Choice | Basis |
|---|---|---|
| Datastore | Postgres only, behind `EventStore` | Footprint evidence above. Capacity is an assumption until measured |
| Server | One Node process, Hono, jobs in the same process on a Postgres-backed queue. The only published port | Judgment. Survived the review |
| Dashboard | Next.js with the App Router, in its own container, with no database access | Decided by the owner, 2026-12-06. The review had kept a static app. What that protected is now a dependency rule and a check |
| Query builder | Kysely over `pg`, sequential SQL migrations | Typed dynamic filters without an ORM. Judgment |
| Default identity | Cookieless daily hash, never used to join people | Stores nothing on the device. Makes no consent claim |
| Root of identity | The site's own user id, with a proven `identify` | The hash collides and a browser call can be forged. From the review |
| Consent setting | Required in the config, no default | The operator has to decide. From the review |
| Bots and scrapers | Label with reasons, never block. Unknown stays a person | Asked for by the owner, 2026-12-06. A wrong label hides a real visitor |
| Sites | Many per install, each a wall. The first page lists them | Asked for by the owner, 2026-12-06 |
| First provider | Stripe | The first site to run this uses it |
| Email | Through Molted, behind an `EmailSender` interface | Proposed, not yet confirmed by the owner |
| License | MIT | Decided by the owner, 2026-12-06 |
| Agent surface for v1 | CLI, config file, HTTP API and local MCP | An agent without shell access can use scoped tools through its host |

## What the review changed

One adversarial review on 2026-12-06, before any issue was filed:

- Identity was transitive across a hash that collides. It is now rooted in
  the user id, links are scoped to a session, and `identify` needs proof.
- The client address and the trusted-proxy setting moved from late
  hardening into the first collection work.
- Subscription money was counted from two events. It now comes from paid
  invoices only, rows are unique on the money object, and live and test
  mode are apart.
- Empty attribution snapshots were final. They are now resolved again.
- Agent customers were invisible. Script-free collection moved into v1.
- Reconciliation compared a number with itself. It now reads the
  provider's own totals.
- Agent-facing output was only marked as untrusted. It is now narrow by
  default.

## Added after the review

Telling bots and scrapers from people was added the same day, at the
owner's request, after the review. It has not been through an adversarial
review of its own. The security review before release covers its guards,
and the bench is where its misses are recorded.

The dashboard moved from a static app to Next.js the same day, by the
owner's decision. That adds a third container. The static app had made it
impossible for a screen to get around the public API. With Next.js that is
a rule with a check behind it: the dashboard package cannot reach the
database or the server's code. The server stays the front door, so the
visitor hash is still computed from the client's own address.

Many sites on one install was made explicit the same day, when the owner
said he tracks about twenty domains. The sites model was already there. The
first page, the walls between sites and the rule for a shared payment
account were not.

## Open questions

The owner chose `@folkstats/cli`, `@folkstats/web` and `@folkstats/node`
for the [release rehearsal](release.md) on 2026-12-15. The registry,
audience and publication decision remain open.

The sale notification question was resolved in `#30`. Keep the
[reduced version](#sale-notifications-30). Widening the content needs a
separate issue and security review.

### The Traffic card (`#116`)

`POST /v1/sites/{id}/query/traffic` needs read scope. It takes a range and
an optional list of distinct kinds. An omitted list means people, like an
omitted kind filter on the other queries. The dashboard reads
`settings.default_kinds` and sends its choice explicitly on Overview and
Visitors. This uses one of ten filter slots. The live count takes comma
separated `kinds`. The sites summary stays people only.

Traffic groups stored events by local day and kind over the range. A day's
denominator is all events of the chosen kinds that day. When bot is selected
the report includes the five most frequent reasons and ten latest bot
sessions starting in range, with their current actor and any override. The
card reads declared bot counts separately from the site's UTC counters.
The card links to the timeline for review. Only the timeline shows
the correction form. The form posts to `/v1/sites/{id}/traffic-override/decision` with
the session's CSRF token. A successful decision or clear goes to that
actor's timeline on the stored site slug. Keys use the JSON routes of `#254`.

Both sessions and server events on the journey carry the effective
`actor_kind`. A form sent from a test-money timeline preserves `mode=test`
on return. The override always applies to the actor across both views.
A site with only declared crawler counters still has the selector and can
show those counts even before the first stored event.
