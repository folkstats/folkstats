# `folkstats doctor`

`doctor` checks an install and says what it saw. It exists so that an agent,
or a person, can check its own work, and so that a check that could not look
never reads as a check that passed. It was built in `#97` (G6). The design is in
"The agent surface" and "The command line (`#77`)" in `docs/architecture.md`.

```
folkstats doctor                  # every site that is not archived
folkstats doctor --site shop      # one site, by id or slug, archived or not
folkstats doctor --json           # one JSON array, nothing else on standard output
```

It needs the server's address and a key with the `read` scope, as every
command that reads does. A key restricted to one site works, and then the
checks of migrations, jobs, the email sender, the email outbox and the one-address warning are `blind`, because
they cover every site. The `encryption_key` check (`#186`) concerns secrets,
so it needs a key that also holds `manage` and reaches every site. With a key
that does not, that one check is `blind` and its fix names the scope, and the
others run as before.

During an upgrade, `doctor` needs a running server. Check the
[one-off migration step](operations.md#upgrade-and-rollback) in Compose
if startup is blocked. Run `doctor` again after the server is listening.

## Statuses

| Status | Means |
|---|---|
| `pass` | The check looked and found nothing wrong. |
| `warn` | The check looked and found a state that is often a mistake and sometimes intended, and it cannot tell which (`#290`). A line below it says what to look at. Read it and decide. It does not change the exit code. |
| `fail` | The check looked and found something wrong. A line below it says what to do. |
| `blind` | The check could not look. It says nothing about whether that part works. **It is not a pass.** |
| `skip` | The check did not run. Either a check it needs was `blind` or `skip`, or there was nothing to look at, such as a site that is archived. |

In the text output `warn`, `fail` and `blind` are written in capitals, `pass`
and `skip` in lower case, and every `blind` message starts with the words
"Could not see." A warning's message never does, so a warning and a blind
check never read alike. The words carry the difference, so it survives a
terminal with no colour and a screen reader. In `--json` the `status` is one
of the five words. The summary line counts each of them, as `N passed, N
warned, N failed, N blind, N skipped.`, and says in a sentence what a warning
means when there is one, and what blind and skip mean when there is one.

**When a check may warn** (`#290`). A check uses `warn` for a state that is
often a mistake and sometimes intended, which the check cannot tell apart
from the intended case and which no setting lets the operator declare, such
as a traffic rule that took most of a site, which is right on a staging site
and wrong almost everywhere else. A state that is wrong whatever the operator
meant stays `fail`, and so does one the operator can declare intended with a
setting, such as a quiet site's `stale_after_minutes` for `hostnames`. A
warning has a fix line that says what to look at. It never blocks a check
that needs it, because the check looked. There is no flag that turns
warnings into failures. The helper `warn` in `packages/cli/src/doctor/framework.ts`
refuses a message that starts with "Could not see." and a fix that is empty
or blank, so a warning never reads like a blind line and never prints an
empty `Fix`. A check that tries is a mistake in the check, and it is `blind`.

A check that throws is `blind`, never a `pass`. A server that cannot be
reached makes the first check `blind`, and the checks that need the server are
`skip`, so nothing is passed that was not seen.

## Exit codes

`doctor` uses the exit codes of the command line, with one decision about
`blind`.

- **0** when no check failed. `warn`, `blind` and `skip` results are
  included, so an exit code of 0 does not mean that everything passed. Read the output, or the
  `status` of each result in `--json`.
- **1** when any check failed.
- **2** for a usage error, which includes a missing or refused key. Nothing
  was tried.
- **3** is not used. A server that does not answer is a `blind` first check,
  because the job of `doctor` is to say what it saw and what it did not.

An unknown `--site` is exit 1 with nothing on standard output.

## The checks

A site check cannot attribute requests lost before ingest found a site.
For `site_lookup_failed` (`#206`), use `folkstats drops` with installation
read access. The count can lag during a database outage. Check the same
event in the server logs as well. A passing site check cannot rule out
these losses.

One table, `packages/cli/src/doctor/checks.ts`, in the order they run. Each
result has an id, the site's slug when it is about one site, a status, a
message and a fix hint. A message holds fixed text and the numbers and names
the server made. A route may return visitor data such as paths. The checks
leave those values out. Everything the server sent is escaped when it is printed.

| Id | Looks at | Reads |
|---|---|---|
| `server` | The server answers, it is not degraded, and its version is the CLI's. | `GET /health` |
| `release` | The server matches the stable release supplied by the operator (`#98`). | Same `GET /health` response and local `METRICS_LATEST_RELEASE` |
| `migrations` | The database has applied every migration the server carries, and no other. | `GET /v1/migrations` |
| `one_address` | At least 95% of recent visitor observations across sites came from one address on this process (`#85`). | `GET /v1/doctor/one-address` |
| `hostnames` | The latest real browser event of each host name of each site, and its age. | `GET /v1/sites/{id}/hostnames` |
| `test_event` | A test event travels from ingest to a read. | `GET /v1/sites/{id}/query/live`, `POST /api/event` |
| `consent` | A person decided whether each site requires consent (`#93`), and a site that requires it has no `consent_missing` drop in the last two UTC days (`#200`). | `GET /v1/sites`, `GET /v1/sites/{id}/drops` |
| `privacy_review` | Compare the live disclosure facts with the operator’s last review (`#411`). | `POST /v1/sites/{id}/privacy-notice` |
| `invariants` | The sessions and events of each site hold the four invariants that the reports of visitors from session rows rely on (`#185`). | `GET /v1/sites/{id}/invariants` |
| `encryption_key` | The encryption key in the server's environment opens every sealed identify secret, current and previous (`#186`). | `GET /v1/identify-secrets/check` |
| `jobs` | Every background job has run, is not failing and is not overdue (`#63`). | `GET /v1/jobs` |
| `silence` | Site-wide activity against the previous two weeks (`#35`). | `GET /v1/sites/{id}/silence` |
| `email_sender` | The installation sender can access its active mailbox with available budget (`#22`). | `GET /v1/email/status` |
| `email_outbox` | No reported holds, retries, failures or uncertain sends (`#16`). | `GET /v1/jobs` |
| `traffic_rules` | No traffic rule of a site is on a private range while the server trusts no proxy, unless the traffic shows other addresses reaching the site (a fail), and no rule, or the rules together, took more than half of the site's events today or over two UTC days (a warning) (`#273`). | `GET /v1/sites`, `GET /v1/sites/{id}/traffic-rules` |
| `declared_bots` | Setting, counted events and missing User-Agent share over two UTC days (`#219`). | `GET /v1/sites/{id}/bots` and, when needed, `GET /v1/sites/{id}/traffic-rules` |
| `ids` | The server's own setup does not refuse the ids questions of each site, 5 or more `ids_setup_refused` in the last two UTC days being a warning (`#268`). | `GET /v1/sites`, `GET /v1/sites/{id}/drops` |
| `marker_rules` | No page view with the marker of a rule of a site was lost to a page request the site's server reported without the marker, 1 or more `duplicate_marked_page_view` in the last two UTC days being a warning (`#289`). | `GET /v1/sites`, `GET /v1/sites/{id}/traffic-rules`, `GET /v1/sites/{id}/drops`, `GET /v1/sites/{id}/query/live` |
| `reconcile` | Compare the last seven days of supported Stripe movements per site, mode and original currency. | Stripe GETs and `POST /v1/sites/{id}/query/revenue/reconcile` |
| `search_sync` | Coverage, latest completed Search import, delay and failure (`#446`). | `GET /v1/sites/{id}/search-console/sync` |
| `search_console` | Last exact property check on sites with Search Console intent (`#445`). | `GET /v1/sites`, `GET /v1/sites/{id}/search-console` |
| `stripe` | For each site and mode whose Stripe signing secret the server holds (`#42`), the secret opens, the endpoint subscribes to the server's event types, a delivery was verified and handled, and no signature failed after it. Where the mode's Stripe key is in the environment, the endpoint at Stripe exists, is enabled and delivers to the server's webhook address. | `GET /v1/sites/{id}/stripe`, `GET /v1/sites/{id}/drops`, and at Stripe `GET /v1/webhook_endpoints/{id}` |
| `stripe_shared` | For each mode, sites sharing the listed account have no overlapping defaults or identical product or price ids. | `GET /v1/sites`, `GET /v1/sites/{id}/stripe`, and at Stripe `GET /v1/webhook_endpoints` |

`one_address` reads the [address watch](architecture.md#the-client-address)
once even with `--site`. The owner or a key with install-wide `read` can
read the answer, a single `status` field. `raised` warns, `clear` passes,
and `insufficient` or `unavailable` is blind. An unreadable answer, a site
key restriction or an older server without the route is blind too.
A warning can indicate a missing trusted peer. Follow the
[proxy checks](operations.md#check-the-result) before changing any trust
setting. A pass cannot verify the address of an individual visitor.

`test_event` sends a synthetic event with the site's public key. It is marked
as a test (`#38`), so it is checked like any event and then written nowhere.
The only trace is `sites.last_test_event_at`, which the check reads before it
sends and again until it is later, for up to 5 seconds, because the server
writes it within about a second. Both times are the server's, so a clock on the
CLI's machine that is wrong changes nothing. **A pass proves that ingest
works. It does not prove that the script is installed on the site.** That is
what `hostnames` is for.

`privacy_review` reads the [live notice](privacy-notice.md#record-a-review)
for each selected active site the key can see. It warns for a missing
review or changed facts. A matching review passes. The JSON result
includes the state, last review time and changed topics. An unavailable
notice, including on an archived site, is blind. An empty selection
skips this check. There is no failure branch and no effect on collection.
Tests changed a disclosure and simulated missing evidence to exercise
the warning and blind responses. The check covers no published pages,
consent tools, hosting or external recipients. A new review, material
setting, relevant evidence or template change can invalidate the result.
Check the questions even after a pass.

`consent` reads each site's `require_consent` setting from the site list that
every check shares. It fails for a site where the setting is null, which means
nobody decided, and the fix names `privacy.require_consent` in
`metrics.config.json` with `apply`, and `sites update <site>
--require-consent`. For false it passes and says that it cannot see the
snippet on the site's pages. For a site where it is true it also reads
`GET /v1/sites/{id}/drops` for the current UTC day and the one before, by the
CLI's clock, and fails when the server counted `consent_missing` there. The
message gives the count and the days, and says the count holds events of the
tracker script and page requests reported by the site's server (`#89`), which
the counter does not tell apart. The fix names `data-require-consent` on
the script tag and the page's call to `consent` as the likely cause, and says
that a page with an older script, or a sender that posts to the endpoint
directly, drops the same way. With no such drop it passes, and says what it
read and that it cannot see a page that sends nothing, but only when the
server's drop counter is there and complete. With no `consent_missing` found and
a counter that is null or incomplete, it is `blind`, because the counts are
short. A `consent_missing` count above 0 fails whatever the counter says, with
a sentence when it is short. When the drops cannot
be read (no answer, a status that is not 200 such as 403 for a key without
`read`, or an answer of the wrong shape) it is `blind`, never a pass. It never
says which answer of the consent choice is right. Its `data` holds
`require_consent` and `respect_gpc`, and for a site that requires consent the
days read and the count. **With traffic rules** (`#114`), a browser event or
identify that a rule marks internal and that lacks the mark of consent is
counted as `consent_missing` too, and is never stored, so a developer who
checks the install from an office address, a marked page or a monitor still
fails the check when the tag lacks `data-require-consent`. On a site that has
rules, the message says so.

The [opt-in consent exercise](#verify-the-consent-example) (`#410`)
can also supply fresh synthetic observations. In ordinary doctor output,
`data.verification` shows the unobserved parts even when the counter
passes. The browser and backend checks need no additional production
permissions.

`invariants` reads `GET /v1/sites/{id}/invariants` for each site, one site
at a time, because each read counts every event of the site that names a
session and holds one of the server's few query connections. Since `#158` some
reports count visitors from the `sessions` table, which is the same answer as
counting events only while four things hold for every row. The route counts
the rows that break each.

| Count | The rows it counts |
|---|---|
| `event_visitor_mismatch` | Events that name a session of the site whose visitor id is another. |
| `event_outside_session` | Events whose time lies before their session's start or after its last activity. |
| `event_without_session` | Events that name a session the site holds no row for. |
| `session_without_events` | Session rows of the site that no event of the site names. |

Only events that name a session are read, so a server event, which names
none, is never counted. A session matches an event only on the same site, so
an event of one site that names another site's session id is an event without
a session, and the other site's session is never matched to it. The four
counts and the number of sessions come from one statement, so from one
snapshot, and a write of ingest, which writes an event and its session row in
one transaction, is seen whole or not at all.

The check fails when any count is above 0. The message names each broken
invariant in words, with its count and its field name. The fix hint names the
`update sessions` statement at the end of
`db/migrations/0011_report_indexes.sql`, which widens each session to the time
of its events and so mends `event_outside_session` and nothing else, and for
the other three says that the rows must be looked at, because no statement can
tell which side is wrong. It passes when all four are 0 and the site has
sessions, and says how many it read. A site with no session rows and no
broken row is `skip`, with words saying there is nothing to see, because a
pass there would say nothing. A site with no session rows whose events name a
session still fails. A read that runs past the time limit (504
`query_timeout`), any other failed read and an answer of the wrong shape are
`blind`. Its `data` holds `as_of`, the number of sessions and the four counts.

`encryption_key` reads `GET /v1/identify-secrets/check` once, for the whole
install. Each site's identify secret is stored sealed with AES-256-GCM under
`METRICS_ENCRYPTION_KEY`, with the site's id as additional data, and so is the
previous one for 24 hours after a rotation (see "The identify secret" in
`docs/architecture.md`). A server that starts with a new key in its `.env`
cannot open them, and every proof the site's backend makes then fails to
check. The route tries to open every stored value with the key the server has
now and answers `sealed`, the number of values it tried, and for each site
that holds a secret its id, its slug, `current_opens` and `previous_opens`,
which is null when there is no previous secret or its 24 hours are over. A
value sealed under a key version the server does not know counts as not
opening. No fingerprint of the key is stored and no migration was added,
because the real values are tried instead of a stand-in. The answer, the log
lines and the errors never hold a key, a secret, a nonce, a tag or anything
derived from one, and the route writes nothing.

The check fails when any value does not open. The message names each site by
slug and says whether the current or the previous secret is the one that does
not open. The fix hint says to restore the old `METRICS_ENCRYPTION_KEY`, or,
if it is lost, to rotate each named site's identify secret with
`folkstats sites identify-secret <site> --previous drop --confirm`, or
`POST /v1/sites/{id}/identify-secret?previous=drop`, and give the site's
backend the new one. The previous secret is dropped, because a secret that no
longer opens checks no proof anyway, and a kept one would fail the check for
24 hours. It passes when every value opens, and says how many it tried, and
says "current and previous" only when a previous secret was tried. With no sealed
value at all it is `skip`, with words saying there is nothing to see, because
a pass there would say nothing about the key. A key without `manage`, or one
restricted to a site, is refused with 403, and the check is `blind` with a fix
that names the scope. A database that does not answer (500), any other failed
read and an answer of the wrong shape are `blind`. An answer whose `sealed`
is not the number of values its rows say were tried is the wrong shape. Its
`data` holds `sealed` and the rows. It reads every site, archived or not,
whatever `--site` names, as the migrations check does.

`jobs` gives one outcome for the install, not one for each schedule. It
passes when a runner ticked within the last 3 minutes and every job the
server declares is `ok`. It fails when no runner was seen in that time, or
never, and when any job is `never_ran`, `failing` or `overdue`, naming each
with its reason, a failing one with its attempts and the class of its error.
It never passes a job that never ran, and never passes on the job rows alone,
because a runner that stops leaves every row `ok` until its next run. When the
server that answered runs no jobs itself (`METRICS_JOBS=off`) it says so and
gives the time a runner last ticked, and never claims that another server runs
them. The fix names that switch and the log lines `job_failed` and
`job_dead`. A key restricted to one site makes it `blind`, because the jobs
belong to the install, and so does a server that does not say whether a
runner is alive. A server that declares no job makes it `skip`. Its `data` is
the job and runner evidence from the route.

`email_sender` reads installation-wide status with all-site read
access. It skips an unconfigured sender. A pending signup or blocked
sender fails. An inaccessible or malformed answer is blind. A pass
means the selected mailbox is active, Molted reports ready and all
budget counts have room. The timestamps are attempt reservations for
the last accepted and failed, uncertain or retrying receipts. A
missing timestamp means no such receipt remains. No probe sends mail.
See [setup and recovery](agent-reference.md#email-setup-and-recipient-grants-22).

`email_outbox` checks the same read separately for each selected site.
A job can run on time with mail still held. `cap`, `budget_low` and
`budget_unavailable` hold a message. `retry` awaits another attempt.
`approval`, `failed` and `uncertain` require review. Any of these
states fails the check. Review the daily cap and budget, then verify
the original provider request privately before attempting a new send.
A pass includes an empty outbox or only `pending` and `sending` rows.
It cannot prove configuration, progress, approval or delivery.
A refused read or missing or malformed evidence is blind.
See [how the job retries](architecture.md#outbox-16).

`traffic_rules` (`#273`) looks for a traffic rule of `#114` that hides a site. A
rule's matches are not stored, so a rule wider than its author meant takes
visitors out of every report for good. The schema refuses the worst rules,
and two cases pass it that only this check sees. It reads each site's rules
from the site list every check shares, and a site with none is `skip`, with
words saying no rule can hide it, and gets no read. For a site with rules it
reads `GET /v1/sites/{id}/traffic-rules` twice, for the current UTC day alone
and for the current UTC day and the one before, by the CLI's clock, and
judges the rules the answer says are in force in both windows. The current
day alone is there for the hour after a rule is added, when a rule that takes
everything since is still a small share of two days. The check **never fails
a site for having rules**. It judges what a rule does.

- **A rule on a private range while the server trusts no proxy fails.** The
  answer's `trusts_proxies` is false when the server process that answered
  names no entry in `METRICS_TRUSTED_PROXIES`. Then every request of an
  install behind a reverse proxy or Docker's published port has the proxy's
  or the gateway's address (see "The client address" in
  `docs/architecture.md`), and an address rule that shares an address with a
  private, loopback, link-local, carrier NAT or unique-local range marks every
  visit internal. The list of those ranges is `SHARED_ADDRESS_RANGES` in
  `packages/core/src/address.ts`, the one the ingest limits read, and a rule
  overlaps a range when either holds the other, so `172.0.0.0/8` counts
  because it holds Docker's bridges. With no traffic yet it fails, because a
  rule that takes everything stores nothing and must be caught before any
  visit. The message names each such rule, says why, and says that with more
  than one server process each answers for itself, so the answer can change
  between runs. The fix says to name the proxy or the gateway in
  `METRICS_TRUSTED_PROXIES`, or to narrow the rule.
- **The traffic can clear it.** An install reached directly on a private
  network, a LAN or intranet site or Docker on Linux whose NAT keeps the
  client's address, sees its visitors' own private addresses. Only events
  from a browser are evidence. The route's `stored_browser_events` counts the
  stored events that came from a browser, beside `stored_events`, which also
  holds the page requests a site's server reported (`#89`). A report carries
  the visitor's own address, as the backend passed it on, so reports are
  stored while a rule on a proxy's address takes every browser event, and
  they prove nothing about the range. Neither does another rule's count or a
  retired name's, because none of those is an address that got past this
  range. The rule is cleared when, in both windows, the counter is
  complete, the rules in force together took less than half of the events
  judged (`in_force * 2 < judged`), so no earlier rule took what this one
  leaves, the rule's own count and the stored browser events together reach
  the window's minimum (below), and the rule's count is under the stored
  browser events (`count * 2 < count + stored_browser_events`, which is
  `count < stored_browser_events`). Other addresses then reach the site past
  the rule, so it does not hold every request's address. The check passes, and its sentence says the rule
  sits on a shared range, the server trusts no proxy, and the traffic shows
  other addresses reaching the site.
- **A rule that took more than half of the site warns.** A rule in force whose
  count is more than half of the events judged in either window, or the rules
  in force together when no one rule is, is `warn` (`#290`), never `fail`,
  because a staging site that is mostly its own traffic is one where it is
  intended, and the check cannot tell. The events judged are everything the
  rules counted in the window (retired names included) and the site's
  `stored_events`. Counts under a name no rule holds now are not judged
  themselves, because no rule makes them any more. Each sentence gives the
  rule's name, its count of the events judged, its share and which window,
  today or the two days. The judgement is on counts, `count * 2 > judged`,
  never on a share rounded to four places. The fix names `folkstats
  traffic rules <site>`. A private range that also took most of the site is
  a `fail`, with both sentences.

The thresholds are this project's choices, not measurements, and they live
at the top of the check in `packages/cli/src/doctor/checks.ts`.
- **More than half** is "most" of a site, and the share at which `folkstats
  traffic rules` already prints its warning.
- **At least 50 events judged over the two days**, the minimum the one-address
  warning of `#37` takes, because under it one person trying the install is all
  of it.
- **At least 20 events judged today.** A day is shorter, so it needs fewer,
  and 20 is more than one person loading a few pages sends.
- **The rule's count under the stored browser events in both windows, the
  rule's count and those events together at each window's minimum, the rules
  together under half, and a complete counter** clear a private range. Today is required as well as the two days, because the
  events from before a rule was added can hold its two-day share low.

With too few events in both windows, and no rule on a private range left
uncleared, the check is `skip` and says how many events it saw in each.

A warning or a fail stays what it is when the server's traffic counter is
missing or short, with a sentence that the rules counted more than this. With
nothing found and a counter that is null or not complete, the check is
`blind`, because a short count makes a share read low. A read of either
window that fails (no answer, 403 for a key without `read`, 404 for a key
restricted to another site, 500) and an answer of the wrong shape, one without
`trusts_proxies` or `stored_browser_events` included, are `blind`, never a
pass. Anything else that throws for one site makes that site `blind` with the
reason, and the other sites are judged as before (`eachSite` in
`packages/cli/src/doctor/framework.ts`, which `consent` uses too), so a fail
on another site keeps its exit code. It passes when nothing
is found, and says how many rules, the events judged in each window, the
largest share and the share of the rules together, whether the server trusts
a proxy, and that it cannot see whom a rule matched.

No message holds a rule's address, user agent token or marker. A rule is
named by its name, which is lower case letters, digits and dashes, and every
line is escaped where it is printed. Its `data` holds `trusts_proxies`,
whether the counter was complete, for each window its days, `total`,
`stored_events`, the events judged and the share of the rules in force, and
for each rule its name, what it matches on, its count and share in each
window and, for an address rule, whether its range is private. Never a value.

`ids` (`#268`) looks at the ids questions of each site. The tracker's `ids()`
asks `GET /api/event` for the visitor id and the session id of the page's
open session, so a checkout can name the session it was made in (`#54`). When
the server refuses a question, the page gets null, and the refusal is
counted under one of two drop reasons.

- `ids_setup_refused` holds what only the operator's own setup makes:
  - a `Host` that is not a name the server takes (the 403)
  - a trusted proxy that sends no `X-Forwarded-Host`, or one the site does
    not list
  - a page's same-origin fetch with no `Origin` that did not come through a
    trusted proxy, which is a first-party proxy that `METRICS_TRUSTED_PROXIES`
    does not name
- `ids_origin_refused` holds what a page elsewhere makes:
  - an `Origin` off the site's list, or one that cannot be read
  - no `Origin`, with fetch metadata that is not `same-origin`

A refusal that could be either, such as a page of the site whose host name
is missing from its list or a sibling subdomain's `same-site` load, is
counted as the second. `apps/server/src/ids-route.ts` decides it.

A setup that refuses every question leaves every visitor's `ids()` null.
The money of every checkout then cannot be attributed through the session,
with no error anywhere. The check reads `GET /v1/sites/{id}/drops` for the
current UTC day and the one before, by the CLI's clock, as `consent` reads
them, through `eachSite`.

- **5 or more `ids_setup_refused` in the two days warn** (`#290`). The message
  gives the count and the days. It says a checkout made on such a page
  carries no ids, so its money cannot be attributed through the session. It
  says the check cannot tell what share was refused, and that a request
  written by hand adds to the count. The fix names, first,
  `METRICS_TRUSTED_PROXIES` and the `X-Forwarded-Host` a trusted proxy must
  send, then a name the server takes. It states only what the server does
  and points to "What `ids()` needs of the proxy" in `packages/web/README.md`
  for the settings of nginx and Caddy. Those are outside facts, dated there.
- **`ids_origin_refused` never warns.** One address can push it past any
  number at no cost, because the site key is public. Its count is in the
  message and in `data`, and it is never judged.
- **Fewer than 5 passes**, and the message gives the counts and says what
  the check cannot see.
- **A drop counter that is null or not complete makes a count under the
  threshold `blind`**, because refusals may have gone uncounted. A warning
  stays a warning, with a sentence that the count is short.
- **A failed read is `blind` for that site alone.** That is no answer, 403
  for a key without `read`, 404 for a key restricted to another site, or 500.
  An answer of the wrong shape is `blind` too, and so is one without its
  days.

It is a warning and never a fail. A request written by hand can make a setup
refusal, and the check cannot tell it from a proxy that refuses every
checkout. **The threshold of 5 in two UTC days is this project's choice, not
a measurement.** A setup that refuses every checkout's question passes it
within two days on a shop with a handful of checkouts a day. Under it, a
person's own test explains the count.

The server counts no question it answers, which `#316` would add, so "mostly
refused" cannot be told and a site whose ids work and one that asks none read
the same. It never counts a null for no open session, a key that names no
site, an archived site, a traffic rule (`#114`), `Sec-GPC: 1` or a missing
`consent=1` (`#93`). So a site that requires consent and whose visitors decline
is not seen at all. Its `data` holds the days, the two counts and whether the
counter was complete. No message holds a host, an address or a key.
**Rows written before `#268` hold setup refusals under `ids_origin_refused`
too**, so for two UTC days after the server is updated the
`ids_origin_refused` count in `data` and in the message is not only other
origins. The message says the questions were "counted as other origins",
which is what the reason counted, and that stays true.

**For counts from before `#268`.** Until then `ids_origin_refused` held both
kinds, and the days before the change are not split again. The check reads
the last two UTC days, so two days after the server is updated it reads
split counts only.

`marker_rules` (`#289`) looks at a marker rule of `#114` on a site whose server
reports page requests (`#89`). A marker rule matches the script's page view,
and the report of the same page only when the site's backend passes the
marker on. The report usually arrives first. Without the marker it is stored
as a visit, and the marked page view is dropped as its duplicate, so the
team's pages are in the reports and the rule counts nothing for them. Since
`#289` ingest counts exactly that drop as `duplicate_marked_page_view` (see
"Traffic rules" in `docs/architecture.md`).

The check reads the site's rules from the site list every check shares, and
a site with no marker rule is `skip` and gets no read. For a site with one it
reads three routes for the current UTC day and the one before, by the CLI's
clock, all at once, four sites at a time through `eachSite`.
- `GET /v1/sites/{id}/drops` for the count of `duplicate_marked_page_view`,
  the count of `duplicate_page_view`, and whether the drop counter is
  complete.
- `GET /v1/sites/{id}/traffic-rules` for the rules in force and the count of
  each marker rule, the site's own marked traffic, and whether the traffic
  counter is complete. Its days are the window the check names.
- `GET /v1/sites/{id}/query/live` for `freshness.kinds.request.last_event_at`,
  the time of the last page request from the site's server that was stored,
  or dropped as the duplicate of a page the script stored. A report a rule
  matched does not raise it, and neither does a report dropped as the
  duplicate of a page a rule counted, because ingest returns before the
  buffer for both. `stored_events - stored_browser_events` is no measure of
  it, because a stored report that the script's page view replaces becomes a
  browser row.

The outcomes, in the order they are decided.
- **1 or more `duplicate_marked_page_view` warns**, whatever else it read,
  because each is a marked page of the site's own traffic stored as a visit.
  The message gives the count, the days, the reason and the names of the
  marker rules, never the marker. It says a page view sent by hand with the
  public marker adds to the count too. The fix says to pass the page's
  marker on with each reported page request, the same value as the tag's
  `data-marker`, and names the `marker` field of `POST /v1/page-requests`,
  the `marker` option of the Node SDK's `pageRequest` and `--marker` of
  `folkstats page-requests send`. It states only what this server takes,
  and names no framework or proxy. Beside the loss it gives the marker
  rules' own count of the same days, "the marker rule e2e counted 40 events,
  beside the 1 lost", so the operator can weigh a small count that a
  stranger could have made. A short counter means that more marked page
  views may have been lost. The warning stays because the recorded drops
  still count.
- **No page request noted in the window is `skip`.** When `last_event_at` is
  null or before the first moment of the window, no report was stored for a
  marked page view to lose to, so there is nothing to see. The message says
  what raises the time and that a report a rule matched does not, so a site
  that only its own team visits, whose server passes the marker on, reads
  the same. It is decided before the drop counter, because nothing could be
  lost whatever the counter says, and the time comes from
  `site_latest_events`, not from the counter.
- **None, with a drop counter that is null or not complete, is `blind`**,
  because a lost page view may have gone uncounted.
- **No event counted by the marker rules in the window is `skip`**, with
  words saying no marked traffic arrived and to load a marked page and run
  `doctor` again. It is `blind` instead when the traffic counter is short,
  because marked traffic may have arrived uncounted. This is how healthy and
  blind are kept apart. A site whose team did not visit and a site whose
  backend passes the marker on both count no loss, and only the second has
  marked traffic.
- **No duplicate drops in the window is `blind`** (review of `#289`).
  A `duplicate_page_view` or `duplicate_marked_page_view` proves that
  pairing ran. Some pairs leave neither drop. When an ordinary browser page
  view replaces a report stored first, the server keeps one row and drops
  neither event. The check cannot distinguish a site with only those pairs
  from one where reports and page views never meet. The fix says what
  pairing needs.
- **Otherwise it passes**, and says how many events the marker rules
  counted, that the site's server reported page requests, how many duplicate
  page views the server counted and what the pairing cannot see.
- **A failed read of any of the three is `blind` for that site alone**, as is
  an answer of the wrong shape, a live answer with no `request` kind or a
  time that is not one included. A site whose work throws for another reason
  is `blind` alone too.

It is a warning and never a fail, for two reasons. The harm is the second
kind. A missing label counts the team as visitors and hides no one, where a
wrong label hides real visitors from every report. And a stranger can make
the count on a healthy site. The marker is public, so someone who loads a
page of the site, which its server reports, and then sends a page view of
the same page with the marker by hand, from the same address and browser
within the minute, adds one. **The threshold of 1 is this project's
choice.** On a site whose backend passes the marker on, the count stays at 0
unless someone does that, and on one whose backend does not, the first
marked page loaded after the rule is added shows, which is when an agent
runs `doctor`.

Who outside can move it. A stranger can make it warn, as above, but only
with deliberate requests from their own address, and the warning says so. A
stranger cannot lower the count. They can keep it from rising on a broken
site only by keeping the pairing from happening, such as by filling the
memory of open sessions or the bounded marks with many addresses, or by
spending the site's tokens so that reports are dropped. Then the team's
pages are both stored and counted under the rule. With no duplicate drops in the
window the check is `blind`, and with duplicate drops on other pages alone,
it can pass.
A stranger's own marked page views raise the marker rules' count, which can
turn a `skip` into a pass on a site where no report was lost, and never
hide a loss that was counted.

Its `data` holds the days, each marker rule's name and count, the count of
`duplicate_marked_page_view`, the sum of both duplicate counts
(`duplicate_drops`, including `duplicate_page_view`), the time of the last reported page request and
whether each counter was complete. No message holds a marker, an address, a
user agent or a path.

**For counts from before `#289`.** Until then a marked page view lost to an
unmarked report was counted as `duplicate_page_view`, and the days before
the update are not split again. The check reads the last two UTC days, so
for two days after the server is updated an earlier loss counts as a pair
and the check can pass on it. Two days after the update it reads split
counts only.

### Declared bots (`#219`)

`declared_bots` reads each selected site's count for the current UTC day
and the day before. The setting is current. The counts may include time
under an earlier setting. In `drop` mode new declared bots go to the
`declared_bot` drop counter and their names are unavailable. A missing or
incomplete bot counter always warns. A failed or invalid bot read is blind.
No amount of bot traffic causes a failure.

- **Driven to warn.** The fake had a missing counter, then an incomplete
  one. Five requests with no User-Agent and five stored events warned.
  Six stored events or only four missing headers passed. Disabling the
  counter check, excluding the exact half or ignoring a mismatched date
  made those tests fail. Five missing among ten stored, including five
  retained, warned in both keep and count. Eleven stored passed.
- **No branch.** A bot that hides its name is invisible here. The check
  cannot establish that a proxy stripped a header. It never judges a
  share in drop mode, with an unhealthy counter or below five missing
  headers. An unavailable or mismatched traffic read warns without
  blaming the proxy.
- **Coverage.** In count and keep modes the share divides events without
  a User-Agent by counted bot events plus stored browser events and
  reported page requests for the same site and UTC dates. Subtract
  `stored_declared_bots` once from this denominator in either mode.
  Earlier retained rows still overlap after switching back to count.
  A missing overlap or one larger than either count makes this estimate
  unavailable and warns without diagnosing header loss. Server events, internal
  traffic and other drops are outside this estimate. Five or more missing
  headers and a share of at least half trigger a proxy warning. These are
  heuristic thresholds. A proxy or rewrite should forward `User-Agent`
  unchanged.
- **Staleness.** Rerun after changing routing, settings or rules, after
  delayed writes land, or when the UTC date rolls over. The two reads
  can see different writes and the counter knows only its own process.
  Near midnight the independent counter and event timestamps can fall
  on adjacent UTC dates. The estimate cannot reconcile individual rows.

### The four statements

A new check states four things before it is trusted. They are written once
here for each check, and the pull request that built the check repeats them.

**`server`**
- *Driven to fail.* A server that answers with another version, and one that
  answers 503 with the database down, in the unit tests. Against a real server
  whose dashboard does not answer, in `apps/server/src/cli.itest.ts`.
- *No branch.* A server that answers 200 with a version string it made up and
  that is not the version it runs. A proxy in front that answers `/health` for
  a server that is down is seen only when it answers something unreadable.
- *Share of the population.* The one server the address names. Not every
  replica behind it.
- *Stale when.* The server is restarted, updated or replaced. The result is
  true at the moment it ran.

**`migrations`**
- *Driven to fail.* A database with a migration row deleted, and one with a
  row the server does not carry, on a real Postgres (`doctor.itest.ts`), and
  the fixed answers in the unit tests.
- *No branch.* A migration applied with different SQL than the file holds, or a
  schema changed by hand with the numbers left as they were. It compares
  numbers and never the content.
- *Share of the population.* Every migration file and every applied row. All of
  them, from one small table.
- *Stale when.* Anyone migrates, restores or changes the database, or points
  the server at another one.

**`one_address` (`#85`)**
- *Driven to warn.* The application fixture sent 50 forged forwarded
  addresses from one peer. They counted as one address with trust off
  and as many only when the peer was trusted. The peer guard, access
  restriction, minimum sample and expiry tests each failed when that
  guard was removed. An empty watch and a sample aged past ten minutes
  both yielded insufficient evidence.
- *No branch.* Rotating proxies and one misconfigured site beside
  busier sites can pass. An office, a private bridge or a bot burst can
  trigger the warning. No check identifies the correct peer or confirms
  that forwarded headers were replaced.
- *Share of the population.* Every production server runs the watch.
  Doctor checks only the process that answers, across all sites. It
  checks up to 200 observations in the last ten minutes. At least 50
  are needed and at least 95% must share one address to warn. No real
  install coverage has been measured. Browser events and backend page
  requests reaching visitor resolution count before deduplication and
  buffer admission. Earlier drops, test events, identifies and ordinary
  server events do not count.
- *Stale when.* New traffic displaces observations, ten minutes pass,
  the process restarts, a different replica answers or the proxy changes.
  After a change, wait for a fresh sample and check again.

**`hostnames`**
- *Driven to fail.* A host name whose latest browser event is older than the
  site's `stale_after_minutes`, and one that never had a browser event, on a
  real Postgres and in the unit tests.
- *No branch.* An event that carries a host name the site does not list is not
  looked up, so a tracker on a wrong domain shows only as the listed host
  names going quiet. Server events, retained declared crawler events and
  test events never count. A site whose host names the script does not send (an event with no
  address) shows its host names as never seen.
- *Share of the population.* Every host name the site lists. The statement
  reads the site's own events, newest first, until it finds each name, under
  the query time limit of 10 seconds. A host name that went quiet long ago
  makes it read most of the site's events, so on a very large site it can run
  out of time, and then the result is `blind` and not `pass`. No index holds the
  host name with the time, and none was added.
- *Stale when.* The next event arrives, or the next hour passes. The age is
  the server's clock at the moment of the read.

**`test_event`**
- *Driven to fail.* A server that accepts the event and never notes a time,
  and one that already had an older test time, in the unit tests. A real round
  trip passes in `cli.itest.ts`.
- *No branch.* A stranger's test event in the same second looks the same as
  this one, because the site key is public, so a pass says that a test event
  arrived after this check read the time and not that this one did. An event
  endpoint that answers 202 and drops the event after the test mark is not
  seen, because a test event stops at the mark. A buffer that cannot write
  real events is not seen either.
- *Share of the population.* One synthetic event for each site that is not
  archived. It runs on every site given and sends the same event to each.
- *Stale when.* The buffer, the database or the proxy changes. A pass says
  ingest worked when it ran.

**`consent`** (`#93`)
- *Driven to fail.* A site whose `require_consent` is null, beside one that
  decided, in the unit tests, and the site of `cli.itest.ts` on a real server
  before a person decides, which then passes once `sites update
  --require-consent false` has run. Since `#200`, a site that requires consent
  and has `consent_missing` in its drops, in the unit tests. The read was
  removed once and that test failed, and the window of two days was shortened
  once and its test, at a fixed time just after midnight UTC, failed. The read
  failures (403, 500, no answer, wrong shapes) are driven to `blind`, and the
  `blind` branch was changed once to a pass and its tests failed. A null and
  an incomplete counter with no drop found are driven to `blind`, and the
  counter test failed with the counter check removed.
- *No branch.* The snippet on the site's pages. Whether the script tag
  carries `data-require-consent`, whether the site's consent tool calls
  `consent` on every page load, and whether the choice suits the site's
  country are not seen. A page that lacks the attribute and sends nothing
  leaves no drop, and a drop older than yesterday is not read, so a tag
  fixed or broken earlier is not seen. The drops do not say which of the
  causes made them. A request written by hand with the mark of consent is
  not seen by anything. A site with `require_consent` false or null reads no
  drops. With traffic rules (`#114`), an ids question a rule matches is no
  event and leaves no drop, and Global Privacy Control is not noted for
  internal traffic. A
  drop that the server lost or could not write is not counted, which the
  counter says, so a missing or short counter makes the check `blind` and
  not a pass.
- *Share of the population.* Every site given: each site that is not
  archived, or the one site `--site` names. One read of the site list that
  the other checks share, and for each site that requires consent one read of
  its drops, in batches of four. A key restricted to another site gets 404
  and the site is `blind`.
- *Stale when.* Anyone changes the site's settings, through the API, the CLI
  or `apply`, or changes the snippet, which this check never sees. A pass
  also goes stale at the next browser event that is dropped as
  `consent_missing`, and a fail goes stale two UTC days after the last such
  drop.

**`consent` with the opt-in exercise** (`#410`)
- *Driven to fail.* Remove tracker initialization, grant on load, send
  twice, ignore withdrawal, forget it on reload, write an extra identifier
  or bypass the backend decision. The broken examples must be detected.
  The CLI tests also supply missing, stale and mismatched observations.
- *No branch.* Other consent tools, storage mechanisms, background jobs,
  network failures after observation, cross-tab races, other browsers,
  real transactions and the operator's own site remain unverified.
  If the backend exercise throws before the matrix finishes, the whole
  backend group stays blind.
- *Share of the population.* One Chromium context per synthetic site, one
  SPA sequence, one backend decision matrix and one HTTPS cookie flow.
  The scoped read includes all traffic kinds on the isolated sample.
- *Stale when.* Recheck after changes to code, policy, browser, proxy or
  settings. The evidence expires five minutes after the exercise starts,
  or on a change of site ID, settings timestamp, mode or identity policy.
  The process discards it after the run.

**`invariants`** (`#185`)
- *Driven to fail.* Each of the four broken by a row written with SQL, on a
  site of its own beside a session that holds, on a real Postgres, through
  the route and through the check as the CLI runs it against a server on a
  loopback port (`apps/server/src/doctor/invariants.itest.ts`). Each failure
  names its invariant. The same in the unit tests with fixed answers. The
  time limit is driven by a store whose statement waits past a limit of
  300 ms, and the check is `blind` with no counts. The `blind` branch and
  the `skip` branch were each changed once to a pass, the check of the
  answer's shape was loosened once, and the bound to the site was removed
  from each side of the statement once, and their tests failed.
- *No branch.* An event that names no session is not read, so an event that
  lost its session id, or a row from before migration 0005, is not seen. Only
  the visitor id, the times and the existence of the rows are compared. A
  session's counts, pages, duration, bounce, channel and source are not
  checked against its events. A session and all of its events changed
  together to another visitor id still hold. Events still waiting in the
  server's write buffer are in no table yet. The check counts rows and does
  not say which report answers differently, or which side of a pair is wrong.
- *Share of the population.* Every session row of each site given and every
  event of it that names a session, of all time, in one statement under the
  query time limit of 10 seconds. Each site given, one at a time: each site
  that is not archived, or the one site `--site` names. On 2026-12-10, on a
  seed of a million events on a shared machine of 4 cores, the count for the
  busiest site (244,000 events and 77,000 sessions) took 93 ms in the median.
  The time grows with the site's events and sessions. The size of the timing
  run (1.26 million events and 400,000 sessions for its busiest site) was not
  measured. A site too large to count in 10 seconds is `blind`, not a pass.
- *Stale when.* Anything writes to the site's events or sessions other than
  ingest, such as a restore, an import, a change by hand, or a later feature
  that deletes events (retention, `#102`, or one visitor's rows), which must take
  the sessions with them. A new version of the write path can also break them
  for new rows. The result is true at the moment of the read.

**`encryption_key`** (`#186`)
- *Driven to fail.* A secret sealed with one key and stored through the key
  store, with the server run under another, on a real Postgres, through the
  route and through the check as the CLI runs it against a server on a
  loopback port (`apps/server/src/doctor/key-check.itest.ts`). The check
  failed and named the site's slug. The same for a site whose current secret
  opens and whose previous one, sealed before a rotation, does not, and for a
  row whose `key_version` was changed by hand to one the server does not know.
  Against the built server in `apps/server/src/cli.itest.ts`, a secret made on
  one server passes there and fails, naming the site, on a second server that
  shares the database and was started with another key. A rotation that keeps
  the previous secret still fails, and one with `?previous=drop`, as the fix
  hint says, passes at once. A database that does not answer made it `blind`, a `read` key made it
  `blind`, and an install with no sealed value made it `skip`. The route was
  changed once to say every value opens, the scope and the rule for every site
  were each removed once, the `skip` and `blind` branches were each changed
  once to a pass, the check that the count matches the rows was removed once,
  the previous secret was ignored once, and the leak test was run once with a
  nonce in the answer. Each time a test failed.
- *No branch.* The result covers only the server process that answered. Two
  processes behind one address that run with different keys are not seen,
  and the one that did not answer may fail every proof. Whether the site's
  backend holds the same secret as the server is not seen, so a backend with a stale copy passes here and fails its
  proofs. A value whose stored bytes were damaged, or copied from another
  site's row, does not open either, and reads the same as a wrong key. A
  value that opens to bytes that are not a well formed secret is counted as
  opening. A previous secret past its
  24 hours is not tried, because it checks no proof. Secrets sealed by a later
  feature in another table are not read until that feature adds them here.
- *Share of the population.* Every stored identify secret of every site,
  archived or not, current and previous, all of them in one statement. The
  values are tried in memory, which costs microseconds each. An install whose
  sites hold no secret has nothing to see and is `skip`.
- *Stale when.* The server restarts with another `METRICS_ENCRYPTION_KEY`, a
  secret is made or rotated, a previous secret's 24 hours end, or the
  database is restored or pointed elsewhere. The result is true for the key
  the server held at the moment of the read.

**Daily purge in `jobs`** (`#102`)

- *Driven to fail.* Starting with jobs off exposed `purge` as `never_ran`.
  Moving the next due time 16 minutes into the past with the runner
  stopped produced `overdue` after the 15 minute grace. Doctor fails
  both cases. Blocking a partition drop rolled back the transaction.
- *Blind spots.* A successful run can still delete the wrong rows.
  The check does not inspect survivors, backups, accounting links or
  the clocks used for deletion. A site-only key cannot see this check.
- *Coverage.* Every updated server declares this schedule, even with
  jobs off. The install-wide result can be healthy while individual
  sites await a window. Use `sites show` to check each policy. The fraction of
  real installations running a scheduler or checked by doctor is unknown.
- *Stale when.* Recheck after a schedule or policy change, restore,
  runner start or stop, successful run, failure or missed deadline.
  An old success can outlive a policy change. Check the heartbeat too.

**`jobs`** (`#63`)
- *Driven to fail.* A runner whose last tick is older than 3 minutes while
  every job row still reads `ok`, a fresh install with no tick, a job that
  never ran, one that is failing and one that is overdue, in the unit tests,
  and a route that answers 500 and 403, and an answer with no `runner`, for
  `blind`. The check was broken once to pass a runner that was not seen and
  once to pass a job that never ran, and each test was seen to fail. Under it,
  the route was driven to `not_seen` and `never_seen` with a clock the test
  holds (`routes.test.ts`, `health.test.ts`), and on a real server
  `METRICS_JOBS=off` gives `never_seen` and on gives `seen`
  (`switch.itest.ts`).
- *No branch.* A server that is down reports nothing, so the `server` check
  and an outside check on `/health` cover it. A job that succeeds and does the
  wrong thing, such as deleting the wrong salts, is `ok` here. A job that
  overran its lease and ran twice still ends `ok`, and only the
  `job_claim_lost` log line shows it. A runner that is alive and ticking but
  whose jobs hang is `overdue` only once their grace has passed, and a single
  job longer than 3 minutes makes a live runner `not_seen` until it ends. Which
  server runs the jobs is not known and not said.
- *Share of the population.* Every schedule the answering server's code
  declares, all of them, and the one heartbeat row of the install. A row in
  the table that no code declares, such as one left by a newer version, is not
  looked at.
- *Stale when.* A runner stops or starts, a job runs or fails, or time passes
  beyond a job's next run or 3 minutes beyond the last tick. A runner that
  stops is seen as `not_seen` within 3 minutes. The route reads the table each
  time and never the memory of a process, so a restart does not change its
  answer.
- *The clock.* Every stored time of the jobs, the heartbeat included, is
  written with the database's clock, and the route judges them with the same
  clock, read in one statement with the heartbeat. A server whose own clock is
  wrong, ahead or behind, changes no answer. That was driven to fail once on
  Postgres with only the server's clock faked (`clock.itest.ts`). A tick from
  a server 30 days ahead kept a stopped runner `seen`, a runner an hour behind
  read `not_seen`, and a server two hours ahead called a fresh job overdue.
  The server's own clock is still the `now` a job works out its cutoffs from,
  which no check here sees.

**`silence`** (`#35`)
- *Driven to fail.* Two prior windows had at least five events and
  the current window had none. The monitor opened one episode.
  The CLI reported a failure. A new site instead reported blind
  with “not enough history”.
- *No branch.* No spike detection, individual source diagnosis,
  holidays or seasonal model. A working backend can mask a stopped
  tracker. Disabled or historically quiet intervals skip the check.
  Too little history, clock ambiguity and an unreadable observation
  cannot establish health. The probe cannot establish email delivery.
- *Share of the population.* All accessible active sites selected by
  doctor are checked. Scheduled mail requires explicit recipient
  grants. Each comparison uses the latest real activity across the
  whole site and two prior site-local weekly intervals. Retained declared
  crawler events count in neither current nor previous activity.
- *Stale when.* An event arrives, the window moves, the site time
  zone or threshold changes, history is removed, a grant changes or
  tracking is reconfigured. The app cannot alert when it or its jobs
  are dead. Keep an [outside health probe](operations.md#check-the-result)
  and check runner health separately.

**`email_sender`** (`#22`)
- *Driven to fail.* Denying budget access in the loopback fake
  blocked the sender. A forced pass failed its CLI test. Stopping
  the fake returned blind, and an unconfigured sender was skipped.
- *No branch.* Inbox ownership, external approvals, actual delivery,
  bounces after acceptance and work queued elsewhere are unobserved.
- *Share of the population.* One probe covers the single shared
  sender for all sites on this installation when all-site read access
  is available. It cannot verify delivery to individual recipients.
- *Stale when.* A key, mailbox, plan, policy, budget, provider
  availability or outbox receipt changes.

**`email_outbox`** (`#16`)
- *Driven to fail.* A site with a capped sale and another site's rows
  failed the selected site's check. Forcing a pass, dropping site
  filtering and accepting malformed evidence each failed a test.
  PostgreSQL tests removed the cap and budget holds in turn.
- *No branch.* Nothing checks inbox delivery, external approvals or
  whether another application consumes budget after a read. Use the
  jobs check for the runner itself. A final receipt can still need
  review after the provider's state changes.
- *Share of the population.* All outstanding messages for each site
  in this invocation's site list. A combined digest counts for each
  participating site. The route requires all-site read access.
- *Stale when.* A message changes state, another attempt is reserved,
  or settings, grants, the site date or budget change. Cap values
  describe the last evaluation. Allow the worker to run and check again.

**`traffic_rules`** (`#273`)
- *Driven to fail.* Unit tests against a fake of the API, which answers each
  window by its days.
  - With `trusts_proxies` false and no traffic, an address rule on each of
    `172.16.0.0/12`, `10.0.0.0/8`, `192.168.1.0/24`, `127.0.0.1`,
    `100.64.0.0/10`, `fd00::/8` and `172.0.0.0/8` fails.
  - A private range still fails with 49 events over two days, with 19
    today, with the rule at half in either window, and with a short counter.
    It passes with 300 and 100 events and the rule at a tenth of each.
  - It still fails when the stored events are reported requests and the rule
    took every browser event (600 against 900 reports), when an earlier rule
    took the rest and nothing was stored (60 and 40 of 100), and for a rule
    that took everything with nothing stored. Each side of each condition is
    tested: the rules together at half and under, the rule's count equal to
    the stored browser events and one under, and the rule's count and the
    stored browser events at 49 and 50 over two days and 19 and 20 today.
  - It still fails when other rules' counts are all that stands beside the
    rule (an uptime rule at 2,880, the private rule at all 600 browser
    events, no browser event stored and 4,000 reports), and when only other
    rules' counts would reach the minimum. A site reached on a private
    network, the rule at 100 beside 900 stored browser events, clears.
  - One site whose work throws is `blind` while another site's fail still
    exits 1.
  - A rule at 50.3 percent of 163 events warns. So do two rules at 60
    percent together, 10,001 of 20,001 and 100,001 of 200,000. A rule at
    30 of 1,000 over two days and 30 of 32 today warns and names today. 11
    of 20 today warns, and 11 of 19 is not judged.
  - Against the built server in `apps/server/src/cli.itest.ts`, which names
    no trusted proxy and is reached on loopback, a rule on `127.0.0.0/8` took
    the test's own page view, stored nothing and failed the check. Narrowing
    the rule to a public range made it `skip`.
  - Each of these was broken once and a test failed: the overlap of ranges
    in both directions, the read of `trusts_proxies`, the warning made a
    fail, the window of today, each minimum, the comparison on counts, the
    evidence from today, from the counter and at half, the sentence about
    processes, the counter's `blind` branch, the skip for a site with no
    rules, the condition on the rules together, the evidence counted from
    every stored origin instead of the browser's, the browser's minimum, the
    catch for each site, other rules' counts put back beside the rule, the
    minimum reached on every rule's count, and the rule cleared at a count
    equal to the stored browser events. The plan test of the count failed
    once on a form that filters the time after the scan.
- *No branch.*
  - A server that trusts a proxy other than the one in front of it passes,
    though requests still arrive from a private address. Whether the proxy
    named is the right one is not seen. The separate `one_address` check
    can warn when the traffic concentrates on one address.
  - A rule added within the day on an install behind a proxy it does not
    trust, on a site whose earlier browser events that day hold the rule
    under half of today, passes on that evidence until the rule's share of
    today passes half. The counts are by day, and when the rule was added is
    not known.
  - A rule that is not on a private range, added late in the day, that took
    everything since passes with no warning in the first hours of the next
    UTC day, while today has too few events to be
    judged and the earlier events of the two days hold its share low. At
    00:05, 5 events today and 45 of 1,045 over two days pass. The route
    counts by UTC day only, so judging the last 24 hours is not a small
    change, and this stays without a branch. A rule on a private range
    while no proxy is trusted still fails then, because a day with too few
    events is no evidence.
  - A rule that takes less than half of a site's real visitors, such as a
    user agent token of one browser the list lacks, passes.
  - A marker rule on a site that reports page requests, whose backend does
    not pass the marker on, counts near zero and passes here. The
    `marker_rules` check (`#289`) is the one that sees it.
  - Under the minimum of a window, no share is judged in it, and only the
    `hostnames` check shows that a site stores nothing.
  - A rule renamed within a window is judged by what it counted under its
    new name only.
  - An identify is counted by a rule and is not in `stored_events`, so a
    share reads a little high on a site whose team signs in often.
- *Share of the population.* Every site given that has rules, two reads
  each, four sites at a time, and every rule in force of each. The shares
  cover the current UTC day alone and the current UTC day with the one
  before. The private range case covers every address rule whatever its
  traffic. `trusts_proxies` is the answer of the server process that
  answered each read, and the check takes a proxy as trusted only when both
  reads say so. With more than one process, the answer can flip between runs.
- *Stale when.* Anyone changes a site's rules, a server restarts with another
  `METRICS_TRUSTED_PROXIES`, the proxy in front changes, the process that
  answers changes on an install with several, or the traffic of the next
  hours moves a share or clears a private range. A warning goes stale when the
  rule's share falls under half, today at the next UTC midnight, and over two
  days two UTC days after.

**`marker_rules`** (`#289`)
- *Driven to fail.*
  - In `page-requests.test.ts`, a report stored without the marker and then
    the marked page view of it is counted as `duplicate_marked_page_view`
    and the report stays a visit. A marker no rule holds, a backend that
    passes the marker on in either order, the marked page view first, a
    marked report of a page the script stored, and a page view an address
    rule matched each stay `duplicate_page_view`. A report the full buffer
    refused, and then the marked page view of it, is counted under the rule
    and is not `duplicate_marked_page_view`, because since `#343` a refused
    event leaves no mark. On Postgres the same, in `traffic-pairs.itest.ts`.
  - In the unit tests against a fake of the API, 1 lost page view warns, 12
    over two days warn and name both days, and a loss warns with no marked
    traffic and no recent report. 400 `duplicate_page_view` never count.
    None lost passes with marked traffic and a report in the window. No
    marked traffic is `skip`, a report that is never noted or one second
    before the window is `skip`, and one at the first moment of the window
    passes. No marker rule in the site list, or none in force, is `skip`.
    A short drop counter with none lost is `blind`, and with two lost still
    warns and says so. No marked traffic with a short traffic counter is
    `blind`. Each failed read of each route and each wrong shape is `blind`
    for that site alone, and a site whose work throws is `blind` beside
    another that warns. Since the review, marked traffic and reports with no
    duplicate drops are `blind` and one ordinary duplicate drop passes, no report is
    `skip` before a short drop counter is judged, and the warning gives the
    marker rules' own count beside the loss.
  - Against the built server in `apps/server/src/cli.itest.ts`, a site with a
    marker rule was `skip` with nothing reported, passed once a visitor's
    page was reported and a team page whose report carried the marker was
    counted under the rule, and warned once a team page was reported without
    the marker and its marked page view was lost. Each read of the check
    comes after a marker drop of its own reason (`hostname_not_allowed`) is
    readable, as `#356` does, so no drop held before it is still unwritten. With
    a scratch change that counted the healthy pair as lost and not the real
    loss, and a drop counter that wrote every 4 seconds, the earlier form of
    the test, which read the first pass, passed, and this form failed. A
    second site whose backend passed on another address than the browser's
    request showed was `blind`, with three team pages stored as visits and
    counted under the rule.
  - Each of these was broken once and a test failed:
    - in ingest, the reason given whatever the marker, whatever the origin,
      and whatever the kind of pair
    - the threshold made one higher
    - the warning made a fail
    - every reason that starts with `duplicate` counted
    - the short drop counter made a pass
    - the short-count sentence removed
    - no report in the window made a pass
    - the window's first moment made exclusive
    - no marked traffic made a pass
    - the short traffic counter made a `skip`
    - a live answer with no `request` kind read as never reported
    - the rules in force not read
    - the catch for each site removed
    - the pass without the evidence of pairing, in the unit tests and in
      `cli.itest.ts`
    - the no-report skip put after the drop counter
    - the marker rules' count beside the loss removed
    - `#343`'s mark after the buffer took the event, moved before it
- *No branch.*
  - The pairing lives in the memory of one server process, for one minute
    and one visitor id. A report and a page view that reach two processes,
    whose addresses differ (IPv4 and IPv6, a proxy trusted on one side), that
    come after a restart before the site's first report to that process, or
    whose mark was pushed out by the bounds, are not paired. The page is
    then both stored and counted under the rule. With no duplicate drops in the
    window the check is `blind`. It can pass if only a visitor's page left a duplicate
    drop and the team's pages were never paired.
  - An event the buffer took and the database then refused alone
    (`unstorable`) still leaves its mark (`#343`), so a marked page view of it
    is counted as lost though nothing was stored.
  - For two UTC days after the update, an earlier loss sits in
    `duplicate_page_view` and counts as a pair.
  - A marked page whose page view arrives before its report is counted
    under the rule and the report is the duplicate, so a backend that does
    not pass the marker on is not seen for it, and nothing is polluted.
  - A page the site's server does not report is not seen, and needs nothing.
  - The other way round, a backend that passes a marker on for a page whose
    tag lacks it, with the script's page view first, leaves the page stored
    as a visit and the report `duplicate_page_view`. Not counted here.
  - The rule's count also holds custom events and identifies, so a site
    whose marked traffic is only those passes on it.
  - The count does not say which page, which rule or which backend route
    forgot the marker.
  - A stranger's deliberate requests can make it warn, and filling the
    resolver's memory can keep it from rising.
- *Share of the population.* Only sites with a marker rule whose server
  reported a page request in the two UTC days, that had marked traffic in
  them, and with a duplicate drop showing that pairing ran can pass. The pairing
  runs only on a deployment where the report and the script's page view of
  a page reach the same server process within a minute and the backend
  passes on the address and the user agent of the browser's own request. A
  site behind a load balancer whose address the backend passes on, an
  install with several server processes that do not share one, or a backend
  that passes on another family of address than the browser uses, pairs
  little or nothing, and is `blind` when it pairs nothing. Every site given
  with a marker rule gets the three reads, four sites at a time. A site
  without a marker rule gets none.
- *Stale when.* The backend's handling of the marker changes, a marker rule
  is added, removed or renamed, the site's tag changes, or the server
  processes change. A warning goes stale two UTC days after the last lost
  page view, and a pass at the next marked page view that is lost.

**`ids`** (`#268`)
- *Driven to fail.*
  - In the unit tests against a fake of the API, 5 `ids_setup_refused` warn
    and 4 pass. 5 and 50 `ids_origin_refused` never warn, and the message
    gives the count. 40 each of `ids_address_rate`, `ids_site_rate`,
    `hostname_not_allowed` and `ids_origin_refused` never count toward the
    warning.
  - A short counter with one refusal is `blind`. 7 refusals with a short
    counter still warn and say so.
  - Each failed read and each wrong shape is `blind` for that site alone,
    beside another site that warns.
  - In `ids-route.test.ts`, each path of the origin rule and the `Host` check
    is noted under its reason, and a key that names no site still counts a
    refused `Host` for the install alone.
  - Against the built server in `apps/server/src/cli.itest.ts`, five ids
    questions from a foreign `Origin` were refused, counted as
    `ids_origin_refused`, and did not warn. Five through a name the server
    does not take were answered 403, counted as `ids_setup_refused`, and
    warned.
  - Each of these was broken once and a test failed:
    - the threshold made one higher
    - every `ids_` reason counted
    - the short counter made a pass
    - the short-count sentence removed
    - the answer's days left unchecked
    - the warning made a fail
    - every refusal noted as setup
    - the fix text put back with nginx's setting in it
- *No branch.*
  - The share refused, because no answered question is counted (`#316`).
  - A site whose ids work and a site that asks none read the same.
  - A null for consent, Global Privacy Control, a traffic rule, no open
    session or an archived site is counted nowhere.
  - A page of the site whose host name is missing from its list is counted
    as `ids_origin_refused` and never warns.
  - A refused `Host` for a key that names no site is counted for the install
    and is not read here.
  - A request written by hand can make a setup refusal. One address can
    reach the threshold alone, within the burst of 10 of the ids question's
    address bucket.
  - A stranger's page in a browser can make a setup refusal in two setups.
    One is a server, or a proxy in front of it, that answers plain HTTP for
    any host name, because an image on another site that points at its
    address sends a `Host` the server does not take. The other is a trusted
    proxy that also serves another site, because a page there can name this
    site's key with a forwarded host this site does not list.
  - A site with fewer than 5 checkouts in two days behind a broken setup
    passes.
  - The limits on rate of the ids question (`ids_address_rate`,
    `ids_site_rate`) also make `ids()` null and are not judged here.
- *Share of the population.* Every site given, one read each, four at a
  time, over the current UTC day and the one before.
- *Stale when.* The proxy, `METRICS_PUBLIC_URL` or `METRICS_TRUSTED_PROXIES`
  changes, a site's host names change, or two UTC days pass after the last
  refusal.

### `stripe` (`#42`)

The freshness block of site reports and the summary uses this same
verified time for the live endpoint only (`#212`). The site's freshness
threshold measures age. This check covers each mode and does not
fail a quiet shop on age alone.

The check looks at each site and mode whose signing secret the server holds,
and is `skip` when no site holds one. A site that holds none says nothing.
It reads two sources. The server's own record says whether the held secret
opens, which event types the endpoint was connected with, when the last
delivery that was verified and handled was answered (a delivery refused or
answered 500 does not count), and when a signature last matched no held
secret, each to the minute. The site's drops give the count of
`stripe_bad_signature` over the current UTC day and the one before, which is
reported. Stripe is read only where the mode's key is in the environment of
`doctor` (`METRICS_STRIPE_TEST_KEY`, `METRICS_STRIPE_LIVE_KEY`), for the
endpoint by its id. Stripe's API shows no delivery attempts
(`docs/stripe-notes.md`), so the check never says what Stripe tried and
failed to send.

- `fail` for a connected site that is archived or whose server lacks
  `METRICS_PUBLIC_URL`. The check also fails when the secret does
  not open with the server's `METRICS_ENCRYPTION_KEY`, the endpoint was
  connected with other event types than the server's handlers now take, the
  held secret has no endpoint recorded, or, with the key, the endpoint is not
  on the key's account, its id or explicit site metadata conflicts with the
  stored connection, it is disabled, delivers to another address, subscribes
  to other types, or renders events in another major release than the
  server reads, which Stripe cannot change. The fix for a set that differs is
  to run `folkstats stripe connect` again, which updates the endpoint
  and keeps its secret.
- `warn` when a signature failed after the last delivery that was verified
  and handled, or with no verified delivery at all (review of `#42`). It means
  one of two things, and the check cannot tell which. The endpoint's secret
  no longer matches the held one, as after it was rolled in Stripe's
  dashboard, or someone else posted to the webhook's address. Anyone who
  knows the site's id can do that, and the id is in the webhook's address,
  not in the public tracker tag, which holds the site key. A test event from
  Stripe's Workbench, or the next real delivery, settles it.
- `blind` when no delivery has been verified and handled since the secret
  was stored, because Stripe sends an event only when something happens in
  the account, and when the mode's key is not in the environment, because
  then the endpoint at Stripe was not read. A failed read of the site's
  drops also gives `blind`, with `bad_signatures` set to null. A failure
  or warning the check already found still stands. Its message says
  which part could not be read.
- `pass` when the endpoint was read at Stripe and is as it should be, and a
  delivery was verified and handled after the last failed signature. The
  message gives the age of that delivery and the count of signature failures.

The worst outcome of a mode wins, in the order above.

Why the time of the last failed signature is stored (review of `#42`). Before,
failures were compared with the last good delivery by UTC day, so a secret
rolled in Stripe's dashboard on the day of the last good delivery, after it,
passed. The two times are compared now, and each is written at most once a
minute unless the other came in between, so the latest of the two is always
known.

#### The four statements

- *Driven to fail.* In `apps/server/src/stripe/connect.test.ts`, the CLI
  against the app and the fake of Stripe's API on loopback ports: an endpoint
  disabled at the fake failed, an endpoint deleted at the fake failed, an app
  restarted with one more handler, failed on the event set
  with the fix to run the command again, an endpoint of another major
  release failed while its deliveries matched the secret and were refused,
  and a held secret that does not open failed. One good delivery and then
  five signed with a rolled secret on the same day warned, signatures that
  failed with no verified delivery warned, and one post of `{}` with a zero
  signature after a good delivery warned and passed again after the next
  good delivery. No delivery was `blind`, a paid checkout answered 500 was not a pass, a
  verified delivery with the key was `pass`, and without the key `blind`.
  Taken out once and seen failing: the branch for a disabled endpoint, the
  branch for no delivery, the mark written before the event was handled,
  and the failed signature made a `fail` again. The comparison by day
  (before the second review) failed the rolled secret test.
- *No branch.*
  - A server Stripe cannot reach at all, behind a wrong public URL, a
    firewall or a broken certificate, passes as long as a delivery once
    was verified and nothing failed after it. The age is printed and not
    judged, because a quiet shop sends nothing for days, and Stripe's API
    shows no failed attempts. Stripe disables an endpoint whose deliveries
    keep failing, and then the check fails, where the key is set.
  - A failed signature from Stripe and one from a stranger look the same,
    so anyone who knows the site's id can make the check warn until the
    next verified delivery, on a quiet site for days. It never fails for it.
    The id is in the webhook's address and not in the public tracker tag.
  - The time of a failed signature is kept for the site, not for the mode,
    because a signature that matched nothing names no mode, so both modes
    warn. The write changes one row a minute at most for each site unless a
    verified delivery came in between, and a failed write is logged by its
    class and drained at shutdown.
  - A failed signature and a verified delivery in the same millisecond
    cannot be ordered by the two times, so the failure counts as after it
    and the check warns.
  - The failure's write is not awaited, so a stranger's write that lands
    late can carry an earlier time than a good delivery after it, and when
    that delivery's own write was skipped by its limit of once a minute,
    the check warns until the next good delivery. A false warning, never a
    false pass.
  - Two sites on one Stripe account that both take untagged checkouts are
    `#272`. The command refuses a new endpoint for the second, but two sites
    connecting at the same moment both see no other endpoint and both pass
    that refusal, and a site that drops `require_site_tag` or its products
    later with `apply` is only seen by `stripe_shared` below.
- *Share of the population.* Every site given that holds a secret, each mode
  that holds one, four sites at a time. The server's half runs wherever
  `doctor` runs. The half at Stripe runs only where the mode's restricted
  key is in the environment of `doctor`, which is the operator's machine
  when it connects and seldom a server's own run, so on most runs the check
  is `blind` for the endpoint at Stripe and says so. On 2026-12-11 no
  install holds a secret, because no release has the command yet.
- *Stale when.* Stripe disables or deletes the endpoint, someone rolls its
  secret, the server's `METRICS_PUBLIC_URL` or `METRICS_ENCRYPTION_KEY`
  changes, a release adds or drops a handler, or deliveries stop. Each time
  is written at most once a minute unless the other came in between, so it
  can be a minute behind.

### `stripe_shared` (`#272`)

Run `doctor` without `--site`, with a Folkstats key that reads every site
and the account's restricted Stripe key in `METRICS_STRIPE_TEST_KEY` or
`METRICS_STRIPE_LIVE_KEY`. Test and live are checked separately. For
each mode the key lists one account. The check reuses the site settings
and connection reads of this run. It matches the held endpoint id, its
`molted_metrics_site` metadata and the webhook address. It never uses an
id found at Stripe to look up another site. Only visible slugs can appear
in a failure.

- `fail` when two sites accept all untagged money, when one does and a
  second takes invoices by product or price, or when two filters name
  the same id. The first case can duplicate one-off checkouts too.
  Tag checkouts and subscriptions and set `stripe.require_site_tag`
  or change `stripe.products` to separate the sites. A site cannot
  set both. The JSON result names the mode and conflicting slugs.
- `blind` when a connection cannot be read, the key is absent or cannot
  list the account, or the endpoints and sites cannot all be matched.
  A site-scoped key, `--site`, the 500-site limit, an archived site or a
  stale endpoint can leave a Folkstats endpoint outside the view. When
  several accounts use one mode, rerun with each key. Connections on
  other accounts remain unmatched. A conflict found in the visible
  subset still gives a separate `fail`, even if a later page fails.
- `pass` when membership matches and no such overlap is found, including
  a single site. `skip` when no selected site holds a signing secret.

**What the result covers**

- *Driven to fail.* Two default sites on the fake account in
  `packages/cli/src/doctor.test.ts` failed the check. Requiring the tag
  on one cleared it. Removing the tag brought the failure back. Removing
  the ownership check, the equal-filter check or a known failure on an
  incomplete read each broke the tests.
- *No branch.* Different ids can still match one multi-line invoice, or
  a product on one site and a price of that product on another. No
  catalog or invoices are read. The check compares the configured rules.
  The separate `stripe` check reports whether the endpoint can deliver.
- *Share of the population.* Every selected site with a held secret, one
  account per supplied mode key. No real account was used to test this.
- *Stale when.* A site connects, changes its settings or archive state,
  Stripe changes the endpoint or metadata, or the operator changes keys.
  The list and the connection reads are separate. Rerun after changes.

### `reconcile` (`#81`)

- *Driven to fail.* Remove one stored payment. The fake Stripe reader still
  finds it and the check fails by its amount. An extra local payment or a
  different amount also fails, even if the net agrees. Remove the restricted
  key, deny a provider read or repeat a cursor and the check is blind.
- *Blind spots.* Seven rolling days through the operator clock, in UTC,
  for supported Checkout and invoice sales and their adjustments. It cannot
  see an absent provider event, a sale outside these flows or past settings.
  Site attribution uses current rules. It cannot prove exclusivity on a
  shared account. Earlier than the recorded connection, incomplete parent
  context and unsupported versions are blind. No connected mode or no
  movements on either side is skipped. See `stripe-notes.md` for read limits.
- *Share.* Each visible connected site and mode with a matching read key
  and complete provider history. The share of real installs is unknown.
  A key made only for connecting cannot read that history.
- *Stale when.* A payment, refund status, dispute, late delivery, key,
  connection, setting, clock or interval changes. Rerun after delivery lag.

## Verify the consent example

Run this development check from a checkout with dependencies, Docker and
Playwright Chromium installed. Use a disposable machine or development
workspace. It takes no visitor URL, operator credentials or site arguments.

```
pnpm test:e2e e2e/consent-verification.spec.mjs
```

This runs the [local example](../examples/recipes/README.md) with its
test-only preference controls. It creates fresh gated **Extended** sites
so the positive check can ask for IDs. Leave your site's mode alone. The
stack uses synthetic data and scoped read keys. The harness releases the
host name, revokes the keys and archives the sites before teardown. The
browser guard blocks non-loopback traffic. There is no live checkout.

Read the two profile reports in the test output. Each has a JSON line
and a human summary. The JSON `verification` matches
`data.verification` in the `consent` row of `doctor --site SITE --json`.
A case has a `status` and a `fix` when it needs attention.

- **Cookieless.** Watch attempted collector requests and the result of
  `ids()` before a choice, after refusal, grant and withdrawal, after
  reloading, on another page and with Global Privacy Control. Check for
  extra storage, including cookies, local and session storage, IndexedDB
  and Cache Storage. Only the example's tab-scoped choice is expected.
  An affirmative choice releases one pending view of the current page.
  A waiting identify, if your integration uses one, can leave at this
  point too. The example does not queue one. It sends a new example
  action and asks for checkout IDs. Compare the site totals, including
  automation traffic, with one view and one action, then three views and
  the same action after navigation and reload. An excluded path stays silent.
- **Backend.** Separately observe the [example's SDK calls](../examples/recipes/backend.mjs).
  A reported page requires a visit grant. An account event requires the
  account grant, and identify needs both. Optional test payment attribution
  needs account and payment permission with the same decision revision
  at checkout and callback. Withdrawal and later re-grant invalidate it.
  The simulated invoice still settles. The backend checks do not prove
  anything about another service, a provider or a real payment.
- **Persistent.** A separate HTTPS publisher exercises the `#99` cookie.
  Check absence before permission, the one-day, host-only, HttpOnly
  secure cookie on grant, continuity across a reload with renewed consent
  and removal on withdrawal. The SPA adapter and backend do not run on
  that publisher and both remain `blind`.

`decision` distinguishes `gated`, `ungated` and `undecided`. A regular
doctor run reads the settings and counters as before. Its `counter_status`
can pass while the browser and backend remain `blind`. Persistent storage
is `skip` if disabled and otherwise unobserved. The command never opens
a browser. Only the exercise supplies in-memory observations to the
doctor check, for one explicit site. It accepts no result file, config
field or copied report. A missing case stays `blind`. A stale or mismatched
run cannot pass. A failing case lists a repair. If a fixture cannot start
or a report is missing, treat that branch as unobserved and rerun. No
result from this example certifies your site or resolves a legal question.

For the `#108` rehearsal, record both profile summaries and all blind
branches alongside the separate setup doctor's results. Record only the
fixed case names and outcomes. Never paste identifiers, cookies, headers,
visitor strings or keys. Keep the example's synthetic traffic out of
production reports.

## Search Console imports (`#446`)

`search_sync` reports declared sites' requested Pacific days, scope rows,
redactions and caps, last successful import, latest reported overall day,
delay, retry time and failure. See [the operator guide](search-sync.md).
Blocked grants, failed runs, malformed data or denied access fail. An
inconsistent response, unfinished range, gaps, redactions or caps, retry,
future or stale evidence is blind. A pass requires both scopes on every
requested day, a run within 48 hours and an overall report at most seven
Pacific days behind. A pass says nothing about Google's omitted rows.

- A denied fixture failed. Removing the 48-hour check gave a false pass
  and failed the stale fixture.
- There is no branch for unconfigured sites or raw queries. The check
  never requests Google data, including terms, or validates the long tail.
- It runs on every selected visible site with intent. Hidden and unselected
  sites and real provider calls account for zero checks.
- A revised day, quota, new import, changed grant, scope or provider delay
  can immediately stale a result. Read the current coverage again.

## Search Console access (`#445`)

`search_console` reads each selected, visible site with configured intent.
It makes no Google requests. A matching successful check with a revision
and timestamp in the last 24 hours passes. Denial, expired or revoked
credentials, an unreadable sealed key or a stored scope mismatch fail.
A missing grant, unavailable service, quota response, inconsistent site
snapshot, stale or future check is blind. See [the owner probe](search-console.md).

- We drove it to fail with denied and revoked fixtures. Removing the
  one-day age limit made the stale observation test fail.
- Sites without intent have no branch. The check never tests search
  reports, permission changes since the probe, or other Google grants.
- The check covers every configured site in the caller's selection, zero
  hidden sites and zero live provider calls. No real grant was tested.
- Google permission changes, key rotation, archive or host changes can
  invalidate the observation immediately. Probe again after any change.

## Checks still to come

Every later feature ships its own check, in its own issue, as one more entry in
the table above. The ones the plan names, and the two proposed in notes on `#97`,
are listed here so that they are not forgotten.

| Check | Issue |
|---|---|
| Drop counters. The counts are read from `GET /v1/drops` and `GET /v1/sites/{id}/drops`, whose `counter` says when they are incomplete, which the check reports as `blind` | `#37` and `#66` |

To add a check, add an entry to `CHECKS` in `packages/cli/src/doctor/checks.ts`
with its id, the ids it needs and a function that gives one outcome for each
thing it looked at. Write the test that drives it to `fail` and the test that
drives it to `blind` first, and state the four things in the pull request. If
the data needs the server, add a route under `/v1` with the `read` scope, in
the OpenAPI document, and a statement that reads one site only.

## Release comparison

The `release` check compares the server version with a stable release
you verified independently. Set `METRICS_LATEST_RELEASE` in the CLI
environment for one run, using three decimal components such as
`1.10.0` without a leading v. This example is illustrative. If there is
no published release or you cannot verify it, leave the variable unset.
The check never contacts a registry. See the [upgrade and rollback
steps](operations.md#upgrade-and-rollback).

A match passes. An older server fails. A newer server warns because the
reference could be stale or the server could be a development build.
Missing or invalid versions, including prerelease suffixes, are blind.
The check skips when the server check cannot read health. It covers
one responding server per invocation, even with a site key. It cannot
establish the reference's authenticity, discover releases, detect a
different build with the same version or inspect other replicas. A
new release or a server replacement makes the result stale. The
loopback test supplied 1.2.10 for a server at 1.2.9 and failed the
comparison. Removing the older-version branch broke that test.
