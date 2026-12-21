# What session scoring can see

Version 1 of `apps/server/src/bots/scoring.ts`, checked 2026-12-12 (`#113`).
The server keeps a session it labels `bot` and leaves it out of the default
reports. Unknown stays `person`. Two different signs must agree. Either or
both of the browser flags are **one** sign. Proven identities, agents and
live payments take precedence over scoring. An operator can override
the effective kind with `traffic override` (`#254`). Clearing restores the
underlying decision. The stop setting can discard later events of a
session while it is marked bot, including by an operator.

## What was checked first

[Plausible](https://plausible.io/docs/bot-traffic-filtering) uses known
agents, data-centre ranges and traffic patterns. It describes the risk of
losing visitors on VPNs and relays. [Matomo](https://matomo.org/faq/how-to/set-up-ai-chatbot-tracking-with-the-http-tracking-api/)
recognises declared user agents on server reports. We already check
declared agents (`#57`). Network ranges belong to `#117`.

[Fetch Metadata](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Fetch_metadata)
describes the request context. A page script cannot set those headers, but
a request that comes from outside a browser can. Some contexts omit them.
Server reports also come through an application that may strip headers.
We collect no extra headers. The two signals checked in a browser are in
[the architecture](architecture.md#signs-from-the-browser-112). No device
fingerprinting or new visitor identifier.

## What version 1 counts

Each of the last five names below is an optional whole number in
`traffic.bot_thresholds`. Setting the object replaces the previous
overrides. An empty object restores every default.

| Sign | Default | Range | When it counts |
| --- | ---: | ---: | --- |
| Automation | fixed | | The browser reported WebDriver or named HeadlessChrome. |
| `speed` | 60 | 20–240 | That many page views in at most one minute. |
| `regular` | 12 | 8–120 | Consecutive page views 250 ms to 10 seconds apart. The longest gap exceeds the shortest by at most 25 ms. |
| `breadth` | 32 | 15–240 | That many views in at most 15 seconds, each with a different cleaned path. |
| `script_free` | 12 | 8–240 | That many page requests on a site where a browser event has been recorded, with none from a browser in this session. |
| `burst` | 8 | 5–100 | That many sessions started under the same visitor ID on the same site in ten minutes, including this session. |

A batch tests the latest consecutive views ending at its last view. A
short run entirely inside a batch may be missed. Different people behind
one address with the same browser version can share a visitor ID. A script
blocker, a delayed page view, fast keyboard navigation or automatic site
refreshes can produce one or more signs. Inspect the sentences before
relying on a label.

## Coverage and the bench

All newly accepted browser and server-reported page sessions pass through
the write path. An ordinary visit below the smallest page threshold cannot
reach two signs unless it has both a browser flag and a burst. The server
skips the page lookup in that case. Single events provide no cadence. A
server report carries no automation flag. A site with no tracker supplies
no missing-script evidence. Account events with no session, synthetic
doctor events, declared crawlers, internal traffic, demo seeding, old
sessions and events refused at ingest are outside scoring. We have no
measurement of the share of real traffic in each path.

The six **synthetic** positive cases in `bots/scoring.test.ts` were caught.
Each pairs the sign being tested with one other sign. Removing each rule
in turn made its example go uncaught. Six synthetic cases immediately
below threshold stayed people. A slow scraper using a real browser with
hidden automation signs on a home network is a known miss. An ordinary
browser without evidence and a single automated page view stay people too.

The Playwright visit in `e2e/skeleton.spec.mjs` first stayed a person with
both flags. Opening 36 different paths in rapid succession changed the
same session to a bot. Its journey and the actors list showed the reasons.
A separate Postgres test submitted a proven identity after a stop and the
session and all its stored events returned to the people reports.

## Example app bench (`#115`)

Run `pnpm bots:bench` with Chromium installed as for `pnpm test:e2e`.
It builds and starts the Next.js example on loopback. Both check
in `pnpm test:e2e` and CI skips slow Chromium and the missing-field
replay. Automatic CI runs are paused.

**Rules 1 · default thresholds · Chromium 159.0.8154.6 for scripted visits**

| Visit | Source | 2026-12-12 | 2026-12-13 | Signs behind the label |
| --- | --- | --- | --- | --- |
| HTTP sample, two pages | Node client | Missed | Missed | — |
| Steady HTTP crawl, 63 public page reports | Node client | Caught | Caught | Speed and script-free |
| Headless Chromium, 62 views | Playwright | Caught | Caught | Automation and speed |
| Slow Chromium, four views | Playwright | Missed | Missed | — |
| Fast Chromium sequence without the automation field | Event replay | Missed | Missed | — |
| Navigation | Synthetic | Clear | Clear | — |
| Refresh every three seconds | Synthetic | Clear | Clear | — |
| Session 1, eight views | Recorded human | No recording available | Clear | — |

The short HTTP visit provides too little evidence. The crawl visits the
four linked locations from home 21 times with 100 ms between requests.
The private page generates no report. Chromium follows links between
home and pricing. Slow automation supplies only the browser sign. With
no flags the rapid sequence supplies only speed. The missing-field row
is a simulation. We did not run a browser configured to hide automation.
[MDN](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/webdriver)
describes the browser flag. [Playwright](https://playwright.dev/docs/browsers)
documents the browser builds its releases use.

The scripted cases use the local collector's page views and server
reports. The human fixture keeps only the first view's automation flags,
elapsed milliseconds and approved example paths. Each case replays
one session through ingest and the
production scoring function. Storage is in memory. We model a site where
the tracker has run, with one flush per view and no concurrent visits.
The bench exercises neither batching nor database queries. The separate
Postgres and browser checks above cover the stored result.

**Regression checks.** On 2026-12-12, raising `speed` to 120 lost both
detections. Lowering it to 20 wrongly flagged the synthetic refresh.
On 2026-12-13 the check failed without a recording and again when
`speed` at 120 missed both the crawl and rapid Chromium. Temporarily
changing the source defaults to `speed` 8 and `regular` 2 made both signs
fire for session 1 and failed the human check. These values are below
the allowed configuration ranges. Restoring 60 and 12 gave the passing
full run above.

**Limits.** The short and full checks both require at least one
[consented recording](../scripts/bots/human/README.md). Each is replayed
as events and fails the check if labelled a bot. One local session
stayed clear. That cannot estimate the false-positive rate for a wider
population. The bench samples no production traffic. The missing-field
simulation leaves actual browser behaviour in that case unverified.
Recheck on any rules, browser or example app change. `#90` needs real sites.

## Marking test traffic (`#255`)

A browser marker and an authenticated server marker use separate rules.
To exclude a test on both paths, put `data-marker="e2e-run"` on the test
page, send `marker: "e2e-run"` on server events and set two internal rules,
one matching `marker` and one matching `server_marker`. A public marker
can mark traffic internal or bot. It cannot vouch for a person. An
authenticated server marker can select person, agent, bot, crawler or
internal. Internal traffic has no event to relabel.

## Reviewing a label (`#116` and `#254`)

On Overview choose **Compare all** in Traffic or **Bots** in Advanced.
Open **Bot sessions**. The question mark explains the label. **Demo bot**
is a sample visit. **Site rule** identifies traffic matched by a configured
rule. Choose **Review** to see visits on the timeline.
Check which account or visitor ID the label affects before opening
**Change label** and choosing **Mark as person** or **Mark as bot**.

For a signed-in account the decision covers linked sessions and server
events, past and future. For a daily visitor id it covers only that id's
unlinked sessions. People can share an id. A later account link puts the
session under the account's decision. The form shows when the owner or a
key made the current decision. **Use automatic labels** restores the underlying
labels, including evidence received since the decision. It cannot recover
discarded events. When the site stops bot traffic, the form warns before
you apply a label. The command line offers the same choices through
`traffic override`.

## Local write cost

On a disposable PostgreSQL 19 database, 2026-12-12, a warmed flush of 500
one-page sessions took a median 49 ms without asking for scoring in this
build, 56 ms for ordinary sessions and 77 ms when every browser reported
WebDriver. Eight sessions of 60 views that qualified as bots took 79 ms
for the 480 views including their rewrites. Each median covers five
flushes after one warm-up, on a machine also running other tests. This is
a small synthetic comparison. It does not measure large installations,
sustained traffic or contention on a single visitor.
