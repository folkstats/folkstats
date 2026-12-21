# The dashboard

Open the confirmed loopback address, by default `http://127.0.0.1:3210`.
The local setup command claims the installation automatically and signs
out. Sign in with the owner's chosen credentials. For an existing
installation use the address the operator approved.

Sites loads a report or sort order only when you follow its link.
This keeps background page requests from competing with navigation
on servers that limit simultaneous report queries.

This guide covers the standalone build. It needs no hosted service.
[Add a site and check tracking](#add-a-site-and-check-tracking)
covers the owner’s local setup choices and agent prompts.

An unclaimed server shows a claim form at `/sign-in`. Only the operator
can supply the bootstrap token. It works whenever the installation has
no owner, including after a restore from before the claim. The dashboard
requires an owner session. Most protected API routes also accept scoped
keys. See the [operations reference](agent-reference.md#the-owners-account)
for manual claims, attempt limits and password resets.

The dashboard keeps two cookies. `mm_session` is your sign-in, `HttpOnly`,
`Secure` and `SameSite=Lax`, for 30 days or until you sign out. `mm_theme`
holds your choice of light or dark. Neither is part of the tracker, and
neither leaves your browser except back to this server.

Each site page shows the primary domain, falling back to the saved name.
**Advanced** counts active secondary controls on reports. Open it to
inspect or change the selection. Reports omit tracker warnings and
the time of the site's last event. Sites awaiting their first event
still show setup guidance. Use [doctor](doctor.md) to check tracking.

## Site navigation

Choose a site to see its reports in the left sidebar. The Folkstats
mark takes you back to Sites even when the sidebar is collapsed. On a small screen
press **Open navigation** beside the wordmark. The site picker switches to
another site or back to **All sites**. The dashboard always uses the
Molted palette. The button next to **Sign out** at the bottom of the
sidebar cycles through **System**, **Light** and **Dark**. Expand the
sidebar to see the current choice.

Press `/` or choose **Jump to** to find a page. Use the arrow keys and
Enter to open a result or Escape to close the list. Choose **Edit pinned
reports** beside **Pinned** to add or remove shortcuts. You can jump
straight to **Entry pages** or **Sources** on Overview. Both start
pinned. The browser
remembers your report choices separately for each site. It saves only
the names of the shortcuts. If browser storage is blocked, pins last
only while that sidebar stays open.

**Traffic** opens its own report under **Data views**. **Live** shows
the site's five-minute count independently of report filters. The small
line joins up to ten recent counts observed in this tab. The badge
disappears if a reading fails or expires. Open **Site settings** for
**Privacy & consent** and **Email**.

## Founder reports

Overview and Live stay at the top. Open **Data views** to see Traffic,
Events, Funnels and Search. Extended sites also have Visitors and Revenue.
You can still find and pin a report when its group is closed.

The three founder reports use native traffic. They carry the selected
dates and audience between pages. With no dates selected, Overview
includes today. Acquisition, Conversion and Changes use the **Last 7
complete days** in the site's time zone, ending yesterday. The date menu
marks this window separately. Choosing **Last 7 days** includes today.
Links with exact dates show those dates as current. The comparison covers the
same number of days immediately before them. Changing the audience
keeps the selected funnel or release. If you include today, the
last day is still in progress. Acquisition and Conversion show the dates
once. For a relative period, use the question mark by the time zone to
see the exact dates for both periods.

- **Acquisition** pairs channel volume with goal rate or activity per
  visitor. Select a channel on the plot or in the ranking to follow it
  through the daily trend, sources or campaigns and entry pages. Extended
  sites show email campaigns and Privacy sites use classified sources. The report compares up to ten source changes from the first
  hundred results in each period. Compare new customers and first-touch
  net revenue when available. A payment
  today can credit an earlier visit. Channels with payments but no
  traffic in the selected dates appear separately from the rankings,
  even on days without visitors. Keep uncredited amounts separate
  and open Revenue for other currencies. After choosing a channel, select
  **Open Conversion** under its row. If you follow the daily trend first,
  **Inspect in Conversion** below Entry pages leads to the same report.
  Both keep the dates, selected audience and funnel.
- **Conversion** compares up to four saved funnels at a time. Choose
  **More funnels** to page through the rest. Compare entrants, completions
  and overall rate with the previous period. Select a step to compare
  device, channel, browser or country at entry. The first step counts
  entrants. Later steps show the share advancing from the preceding step.
  **Expected vs actual** applies each earlier step rate to the current
  number reaching the preceding step. Median time includes only those
  who advanced. Both periods use the same saved definition.
  Possible friction highlights declared event names containing error
  or failure terms. Event counts include repeats and visits outside
  the funnel. Daily goals cover all matching visitors. On an unfiltered
  Extended site with people selected, first purchase paths cover the
  whole site. Without a saved path, **Top entry pages** leads the report.
  The checked row shows which page **Visitors by channel** covers.
  Tap another row or focus its path and press Enter to change the selection.
  Compare **Page views per visitor** by device and **Visitors by exit page**
  across both periods. The question mark by **Top entry pages** gives
  the **Prior** dates and explains missing values. The daily chart uses
  a dashed line for **Prior** and a solid line for **Current**. Expand
  **Daily values** to see each date and its result.
- **Changes** compares two periods. If no site changes are recorded for
  the selected dates, the report opens with the result. Check the
  previous dates with the help button beside the time zone. **Add
  change in Overview** goes to **Site changes** with the same dates
  and audience. Select a measure to see daily values
  or expand the table for exact numbers. The lines show **Prior** and
  **Current**. When you select a change, the lines show the dates on
  each side of that change instead. When a goal is marked the report
  estimates how many visitors would have converted at the previous rate.
  Without a goal it uses page views per visitor. Check audience mix by
  device or, without classified devices, by channel. Compare gains and
  losses by channel, device or entry page. A group missing from a partial
  ranking gets no change estimate. Saved funnel steps and eligible
  business outcomes use the same two periods. Payment dates can differ
  from visit dates.
  Select a recorded change to compare the seven complete local dates on
  either side. The selected range finds changes and the comparison skips
  the change day. A recent change shows when results will be ready.
  Overlapping changes and gaps in coverage can affect the comparison.
  A difference alone cannot tell you what caused it.

Payment comparisons require an Extended site, people only and supported
filters. A dash means the result is unavailable. Check your audience and
date range if a group has no comparison.

## Sites

Each card shows the primary domain and a locally generated initial. Opening
Sites never contacts those domains for favicons. Sort by **Name** to see
the saved names. Search matches names and host names in any sort.

The people icon shows visitors over the last 24 hours. Privacy cards show
the mode. On Extended cards the banknote shows live net revenue for that
period in each currency. The cards use symbols where available, including
`$` for US dollars, `A$` for Australian dollars and `CA$` for Canadian dollars.
Detailed reports retain the currency codes. Hover, focus or tap either icon
for details. The arrow beside total page views compares the last 24 hours
with the preceding 24 hours.
Revenue says Not connected until a site has a live Stripe webhook or
reports live money. A connected site
with no sales or adjustments shows zero (`#171`).
A silent site shows in its line, which goes flat, and a site that
never received an event says it waits for the first one.

Sort by visitors, name or last event. Use the archive icon to include
archived sites. Select the pin to keep a site first across all sorts and
browsers. Select the filled pin to unpin it. The API sets the same pin.
Visitors stay separate across sites because one person could be counted twice. With
one site, sign-in opens its Overview.

### Add a site and check tracking

Choose **All sites** in the site picker, then **Add site**. This works
even when sign-in takes you straight to your only site. Enter one hostname
without a protocol, port or path. The form suggests a site name, slug and
browser time zone. Expand **Name and slug** to edit the suggestions. The API uses USD as the initial base currency.

Choose **Privacy** for grouped traffic or **Extended** for individual
journeys and attribution. This choice is permanent. Both start cookieless
with 24 calendar months of retention. Choose when to count visits and
review Global Privacy Control independently. Creating the site saves
these choices. It leaves the application, notice review, accounts,
payments and email alone.

**Create site** opens setup. Return using the terminal icon beside the
pin on an active site card. Confirm the dashboard origin also serves the
collector before copying anything. Use a disposable project on loopback.

- **Agent** gives you a prompt to take to your coding agent. Change the
  task to audit tracking, plan a funnel, compare the last 30 days,
  investigate revenue or compare a release. Privacy keeps daily sales
  separate from visits.
- **MCP** connects an agent without shell access to this existing site.
  Follow the [local MCP guide](mcp.md) to supply a read key privately.
  Expand **MCP configuration** for the client template. Use **Copy prompt**
  under **Finish setup** to check tracking and preview a goal or funnel.
  Only enable writes if your client asks for approval of each change.
  Check the preview ID before approving.
- **Manual** gives you a script tag with the public tracking key. Use
  the [consent recipe](recipes/consent.md) for a site that waits for a
  decision. Leave installation on hold for an undecided site. Persistent
  cookies need the [separate procedure](persistent-identity.md).
- **CLI** checks configuration for the existing site. Follow the
  [private handoff](../AGENTS.md#an-existing-site-instead) with a read
  key restricted to that site. Export the three variables listed on
  screen privately. Run the commands in an empty private directory.
  The plan can show proposed changes. Nothing is applied automatically.

**Tracking activity** checks every ten seconds for two minutes while
the tab is visible. Use **Check again** at any time. Open a public test
page and grant permission when required. Check for **Browser event stored**
beside the hostname and an increase in today's page views. The host
check includes earlier activity. It cannot prove a specific page works.
An accepted HTTP request alone cannot prove the event was stored.

Counts cover today in the site's time zone, including server events and
automated traffic. For a test completion, declare the signup event first
in Privacy mode, then [configure a funnel](../AGENTS.md#plan-the-application-change).
Run its steps in order. Setup checks the first saved funnel by slug. Use
**Funnels** for other definitions. Unavailable readings need a recheck.

[Overview](migration.md#read-history-in-overview) and the
[query CLI](migration.md#compare-the-overlap) can read the stored
copy while Plausible is offline. Native remains the default.

## Overview

In **Site changes** on Overview or Revenue, expand **GitHub Actions**
for a [deployment setup prompt](site-markers.md#prepare-github-actions-with-an-agent).
Copying the prompt leaves your repository and site unchanged.

Overview shows the primary domain and reporting time zone. Use the date
button to pick today, yesterday or the last 7, 30 or 90 days. A link can
also specify exact dates with `from` and `to`.

**Overview** opens with the visitor count or its change from the previous
period. Reports with daily data for several days also name the busiest day.
Use the help beside the time zone for exact dates. When available, net
revenue appears with the chart metrics. Scroll below the chart for details.
All available panels appear together. They follow the selected dates,
audience and site setup.

- The **funnel** shows the site's primary path or its only saved funnel.
  With several paths and no primary, choose one in **Data views → Funnels**.
  Bar lengths compare each step with
  entrants. Percentages compare it with the preceding step. The footer
  shows overall completion and the largest loss. Privacy counts sessions
  and Extended counts actors. Open Conversion to inspect other paths.
- **Channel performance** comes first without a saved path. Compare visitor volume
  with goal rate or activity per visitor and eligible net revenue.
  Choose a channel to filter Overview. **Source and page details** opens
  the paged rankings, including entry and exit pages.
- The **What shaped** chart shows how traffic and conversion rate
  contributed to the difference in converted visitors. Without goals it
  uses page views per visitor. Turn on comparison to see it.
- **Countries** shows visitors, their share and changes where there is
  an earlier count. Missing locations remain separate. Choose a recorded
  country to filter the report.
- **Revenue attribution** separates first-touch net revenue credited to visits
  from unexplained money. It appears for eligible Extended audiences
  with payment activity. Each currency stays separate.
- **Before and after** automatically compares seven full days on either
  side of the last loaded site change. The change day is excluded.
  Manage markers and compare other changes under **Site changes**.

The chart puts up to four figures across the top. When goals or net
revenue take those spots, the remaining traffic figures appear below
the chart. Select any available figure in either row to plot it as a
line. You can always find visitors, sessions, page views, bounce rate
and average session duration here. A dash with a reason explains a
metric that the current filters exclude. If a filter excludes the selected
metric, the native chart plots visitors until you clear the filter or
choose another metric.

The selected line uses the left scale. The bars use the right scale. For
Extended sites with matching first-touch revenue the bars show net in
the base currency by payment date. With no net activity, a filter
that excludes revenue, or a Privacy site, they show visitors who met a
goal, then page views if available. Daily sales remain separate.
No conversion between currencies takes place. On Overview and Live, the
question mark beside **Net revenue** in the chart legend explains how
net revenue is calculated. For full payment details open **Revenue**.

When the report has recorded countries, the globe uses the first 100
rows of the country breakdown. Unknown locations stay in the totals
and off the map. Choose a country to center it or drag the globe to turn it.
With visits but no recorded countries, the brief counts visitors without a
lookup separately from visitors whose lookup returned no match. The current
lookup status can differ from the selected period. A failed request shows
a retry message. Imported and combined reports show traffic figures,
coverage and a daily trend without a native country map or attributed
revenue.

On Overview, Acquisition, Conversion and Changes, the active filters
appear below the date picker even when **Advanced** is closed. Select
the × beside a filter to remove it and keep the other filters and dates.
Open **Advanced** to edit the audience. Its count includes other changes
such as the comparison setting.

On Overview, **Advanced** also holds the data source and available
traffic kinds. Reports accept ten filters including any traffic kind
selection. With too many filters, remove one to see the report. Click
a row in Sources or Pages to filter the report.

For mobile search traffic, choose **Search** in Channel performance.
In **Advanced**, choose **Mobile** under Device and **Apply filters**.
Browser and OS take exact family names such as Chrome and Android.
Use a two-letter country code such as SE or enter `unknown` for lookups
with no match. A session without a lookup has no code. Disabling lookup
leaves recorded countries intact. These controls describe the start of
a native session. Funnels use the session at step one. Search Console
reports have separate Pacific dates and ignore the traffic filters.

Tap a point on the native chart to see its date and values. Tap another
point to move the selection or tap outside to dismiss it. You can also
hover or focus the chart and use the arrow keys. Home and End select
the first and last values. Escape hides the tooltip. Screen readers
can read the same values in a table.

Native reports compare totals with the previous period by default.
Select **Prior period** on the chart to add a dashed line for the
selected metric. The earlier values appear in the tooltip and the
screen reader table. On phones the tooltip wraps below the controls.
Open the help beside the time zone for exact dates.
Hourly charts match local times on corresponding days. An unmatched hour
at a daylight saving change has no comparison value.

Use **Compare with previous period** in **Advanced** to turn comparison
off (`compare=0`) or on (`compare=1`). Imported and combined reports start
with comparison off. The address keeps the range, filters and comparison
choice.

Traffic shares precede page and source filters. Daily sales remain
independent of traffic filters. A
visitor id usually rotates daily. A shared browser can represent multiple
people, and one person can have several visitor ids.

To add conversions to Sources and Pages, mark an event in your tracking plan
with `"conversion": true`. Each row shows the share of visitors with a
marked event in the same session. Select **Goal rate** (or **Signup rate**
for a single signup goal) to chart the share of visitors with any marked
event. The figure above
the chart covers the whole period. Each bucket needs both qualifying
traffic and a goal in that bucket. A gap means the rate is unavailable.
Several goals by one visitor count once, and one visitor can appear in
several channels. Filtering by an event narrows qualifying traffic. It
does not select that event as the sole goal.

On Extended sites the Net column can appear even without marks.
Before the first transaction, a live Stripe or Polar connection makes
a zero distinguishable from unavailable revenue. Net shows
live money credited to that channel, source, campaign or entry page by first
touch. Top and exit pages have no stored revenue attribution. See
[the command reference](agent-reference.md) for the config and `query conversions`.

On Extended sites, inspect buyer paths with
`folkstats query buyer-paths <site> --range 30d`. It ranks the last
five known page views before each account's first live payment. Buyers
without known pages still count in the total. Add `--include-untrusted`
to see the paths. The [command reference](agent-reference.md) explains the limits.

## Events

Open **Events** to check custom event counts against your current tracking
plan. **Undeclared** flags a name missing from that plan, even if it used
to be declared. The date range, traffic kinds and shared filters apply.
This report uses native activity. It ranks up to 1,000 names in pages of ten.

**Extended** counts each linked account or unlinked visitor ID once per
event name. An event with neither still adds to the event count. Expand
**Properties** to see the ten most frequent keys and the five most frequent
values of each. Press a truncated string to read it. Treat every value as
untrusted text. **Privacy** shows public, declared event names and visitor
counts only. It refuses a view with disallowed labels. The same visitor
can count again on a different day.

New names dropped at the limit leave no stored event to list. Their
warning uses the site-wide counter for the same calendar dates in UTC,
independent of filters and the site's time zone.

## Funnels

Open **Data views → Funnels** and choose **New funnel**. Give it a name
and check the suggested slug. The slug stays fixed after creation.
Optionally label its purpose as Signup, Activation, Purchase, Engagement
or Custom. Leave it unspecified for a generic funnel.

On an empty list, expand **Set up from a file** for the configuration steps.

Set a window of 1 to 90 days and add 2 to 8 steps in order. A step
matches an event name, an exact page path such as `/pricing` or a path
ending in `/*`. Use the arrows to reorder steps. All property filters
on a step must match, including the value type. For example, the number
`3` differs from the text `"3"`. Privacy sites require public paths,
declared events and allowed public text properties.

Open a saved funnel to **Set as primary** for founder reports. Open
another and choose **Replace primary** to switch, or **Clear primary**
on the current one or on the list. This works for file-managed funnels too.
If a primary is removed, clear or replace the selection. It points to the
slug, so reusing the slug makes the new definition primary.

Overview, Conversion and Changes use this choice by default. A single
saved path appears automatically when no primary is set. With several,
select a path in Conversion or Changes to inspect it without changing
the default. Purpose describes the journey. It never marks an event as
a goal or attributes a payment to a step.

Select a funnel to
see how many reached each step. The solid bars count those who reached the
step. The hatched part shows how many stopped after the preceding step.
The percentage beside a step uses the preceding count. Overall conversion
uses the first and last steps.

Privacy counts each session separately. Extended analytics counts each
linked account or unlinked visitor ID once. All steps must fit both
the selected dates and the funnel's window. Filters and breakdowns use
the first step, while traffic kinds apply to every step. Open **Advanced** and choose a
breakdown such as Device or Channel to see a chart for each group. The
address keeps those choices. A country can be missing even when other
sessions have a country.

Choose **Edit funnel** to revise a dashboard definition. If a Privacy
site stops declaring an event, the report stays unavailable. You can
still replace that step when the saved definition is available. Switching
an event to a page drops event-only filters in Privacy mode. Saving
recalculates results for previous dates. **Cancel** discards your edits.
If someone else changed it first, reload to see the latest definition.
To add or edit a file-managed funnel, declare it in
`metrics.config.json` and apply the file. See [the config guide](agent-reference.md)
and [how the counts work](architecture.md#funnels).

## Traffic kinds and filters

Open **Data views** and choose **Traffic** to compare stored events
across the site. The report keeps your dates and any traffic kinds you
selected. Otherwise it starts with all four kinds without changing the
defaults on other pages. Choose **Events** for daily volume or **Share**
for each kind's percentage of the day. The table shows both.
Page and source filters stay in the address for other reports. With a
relative date range, the total also shows the exact dates.

Overview, Events, Visitors and Funnels start with People unless you set
`traffic.default_kinds` for the site. Open **Advanced** to change kinds on any of these reports.
The Traffic card on Overview shows daily event counts for one kind. Choose
**Compare all** on the card to include people, agents, bots and crawlers
across the whole report. The page keeps the card in view. With multiple
kinds selected, each bar shows that day's shares. Traffic covers the site
before page and source filters. Open the table icon for daily figures.

**Declared crawlers** shows counts by UTC date. In `count` mode these
requests stay outside the daily shares. In `keep` mode a retained request
appears in both places. On Overview select **Crawlers** and choose **Page views** on
the chart to see retained page views even before the first visit. They add
no visitors or sessions and do not establish tracker health. The default
People view still shows setup until the site receives other activity.

Open **Bot reasons** for session counts. In Extended mode, **Bot sessions**
shows the ten latest visits classified as bots. The question mark explains
the label. **Demo bot** identifies a simulated visit. **Site rule** means
a configured rule marked the session. **Likely bot** indicates signs of
automation. **Marked as bot** means someone set the label. Choose **Review** to
see the timeline. **Change label** shows the scope of a correction before
you apply it. **Use automatic labels** removes a correction. A correction
affects the whole account or the unlinked sessions of one visitor id.
[Bot detection](bot-detection.md) is a best effort.

Some numbers cannot be worked out under some filters. With a page filter the
sessions, the bounce rate and the duration show a dash and say why.
Overview leaves out the last event and current activity. A new site
still shows the setup card.

## Live

Open **Live** beside Overview in either mode. The count covers distinct
visitor IDs with an event in the last five minutes, classified as people.
It uses the server clock and ignores report dates and filters. A visitor
can have several IDs and people can share one.

The globe lights up a country's dots in violet when someone was active
there in the last five minutes. A soft emerald glow marks activity in the
most recent 15 seconds, including returning visitors. The list shows
both counts. Each visitor ID appears once, under the country from the
session of their latest event. **Unknown country** stays in the total.
Some small countries fit only in the list. Countries are estimates.
The page says when local country lookup is off or out of date.

The globe turns once every two minutes. Drag it, use the arrows or
choose a mapped country to hold a view for eight seconds. **Globe
rotation** changes the speed or stops rotation. Reduced motion starts
with rotation off and skips animated transitions. The map uses bundled
Natural Earth data and makes no requests to a map service.

The tab checks again every 15 seconds while visible. Pause holds the
current reading. **Paused** appears beside the control and the five-minute
window stays visible. Resume or return to the tab to check again. A failed
read shows an error. Zero means the query found no qualifying visitors.

After the second reading, the chart shows the last five minutes of
observations and their highest count. Gaps are periods without readings.
The tab keeps this short history in memory. Reloading starts a new chart.

**Today** uses the site's time zone and refreshes once a minute while
the tab is visible. The axis stays at 00:00 through 23:59. At 14:00,
the chart is blank to the right of 14:00, even with **Prior period** on.
Tap any hour so far to inspect it. Tapping the blank area hides the tooltip.
The current hour is partial. A dashed marker identifies the latest
recorded site change so far. Pause and resume apply to both reports.

The figures compare today so far with the whole of yesterday. Each
hour counts visitors separately. The daily visitor total counts each
visitor ID once for the day. Selecting a figure changes the line.
The prior line pairs matching local hours. The plotted hours start
over at midnight, including on days with 23 or 25 hours.

Live and Overview show **Signups** and **Signup rate** when the
only marked goal is `signup` or `signup_completed`. Other goals use
**Converted visitors** and **Goal rate**. With no marked goals the
figures show traffic metrics instead. Net revenue is available on
Extended sites with matching live payment data.

## Visitors and timelines

An Extended site's Visitors page is a table
of the actors of the selected kinds in the range. Select **Last seen** or
**Sessions** in the header to sort. Open **Advanced** to change traffic
kinds or remove a filter. A user
your site identified shows by its own user id, as text, and anyone else as
"Visitor" with the first characters of a visitor id. Each row has where the
first visit came from, when it was first and last seen, in the site's time
zone, and its sessions. A visitor id that two users signed in under says
Shared, because its row may hold more than one person. The range and the
filters are the same as on the Overview, and a link between the two pages
keeps them. The list takes the filters on where a visit came from and where it
landed, device, browser, OS and country. It says when it leaves a page or event filter out. It shows 25 rows at
a time, with Next and Back to the first page, and the page you are on is in
the address. On a narrow screen the table drops the first seen time, then the
Kind column, then the first source. Kind moves beside the actor.
A row opens that user's or visitor's timeline.

The timeline shows the kind of each session and server event, oldest first,
grouped by day in the site's time zone. Each browser session is a group with
where it came from, the page it landed on, and its page views and events in
order, with their properties as text. When your site identified the session,
the group says which user signed in, when, and how it was proven, by your
backend or by a token your backend signed for the browser. Events your backend
sent are in place among the sessions and say Server event with a server icon.
A user's traits are listed as text. A visitor id that two users signed in
under says so in one sentence, because its history may hold more than one
person. When everything the page shows for a visitor id falls on one day in
the site's time zone, the timeline explains daily rotation or the risk of a
shared device on a site using persistent cookies. Linked sessions appear on
the user's timeline. It shows 50 things at a time, with Next and Back to the start, and
the page you are on is in the address. The user id is in the address as a
value of the query, never as part of the path. Keep these links private.

## Revenue

An Extended site's Revenue page shows the money in the range and where it came from.
Money uses the payment or adjustment date. The credited visit may be older.
Attribution supports people and filters on channel, source, campaign or
landing page. With another selection, net and customer metrics stay
unavailable. **Remove unsupported filters** keeps the compatible filters,
dates, touch, payment mode and Overview comparison choice. Traffic and
goal comparisons can still run without money.

**Time to first purchase** appears for unfiltered live money. The dates
select accounts whose first positive live payment falls in the period.
The median and four groups measure elapsed time from each buyer's earliest
retained linked visit, even if it came before the period. Only visits
labelled as people count. Missing visits can shorten the measured time.
The card shows how many buyers lack an earlier linked visit and separately
counts payments without an account. Open the question button for details.
Buyer reports use a five-second delay. At midnight the card stays hidden
if its dates differ from Revenue. The [command reference](agent-reference.md)
covers `query purchase-time`.

Open **Advanced** to switch between first and last touch, select live or test
money or remove a filter. The active mode and attribution stay visible.
The six totals show net revenue, purchases, new customers, visitors,
**New customer conversion rate** and revenue per visitor. The rate divides
new customers by visitors. It can be zero when existing customers make
all the purchases. A dash means there were no visitors.

Below the totals, the chart shows net revenue over time. The table
groups revenue by the channel, source, campaign or landing page of
the credited visit. Money is shown in its own currency, and two
currencies are never added together. The chart shows
the site's own currency and names any other. The money that no visit
explains is always shown in three rows, each with a sentence of what it
means. Before install is a customer who first paid before the site was
sending events, no web session is an account that never visited before it
paid, and unattributed is money no visit with a known source can be credited
with. A switch shows the provider's test money in place of live money,
under a band that says Test money above every number. Under them, Recent
money lists each payment, renewal, refund and dispute of the range, newest
first, with its time, its amount (a refund and a dispute below zero), what it
was credited to and the user or visitor it belongs to. Such a row is a link to
that timeline. Money that names no user id and no checkout session of one
visitor, as most renewals and refunds do, or a visitor id that two users
shared, is plain text, and the page says why. Amounts are as charged, and the
page says when the totals count a settled amount in the site's base currency
instead. The timeline shows the payment in place.

**Refunds and disputes on hold.** Revenue shows how many rows are waiting
for payment details and when the oldest arrived. This includes reversals.
The count covers the whole site in the selected money mode, across all
dates and filters. Open the help button for counts by reason. Held rows
stay out of totals and Recent money until the payment can be matched and
its total with tax is known in the same currency. A positive refund
against a zero total stays on hold. A failed check is
shown separately. With no holds, the line disappears.

**Estimated** below an amount in Recent money means the amount before
tax was calculated from the original payment. For example, a partial
refund can change by one minor unit if an earlier refund arrives later.
The timeline does not yet receive the estimate flag.

## Search

Configure [your installation’s Google client](search-oauth.md) for
**Connect with Google**, or follow the [service account guide](search-console.md).
The callback for local OAuth must return to the dashboard origin.
Use the [local sync commands](search-sync.md) to start an import or
remove stored results.

Choose a period. Open **Advanced** to change the end date, change attribution
on an Extended site or turn on **Compare with previous period**. Check
[coverage and reporting delay](search-reports.md#read-the-dashboard) before
acting on a change. Search terms require a separate request.

## Privacy and consent

Check **Collection choices** against **Live settings**. The review state stays
with the saved settings. Open **Live evidence** beside the questions to inspect
the observations. See [reviewing the drafts](privacy-notice.md).

## Email

The page shows the selected recipient count, schedule, alerts and provider.
An enabled setting cannot confirm an inbox received a message. Confirm
delivery with the recipient.

## Reproduce the README images

Use the pinned development checkout with Docker Compose and Playwright's
Chromium. Keep the exercise on loopback. With dependencies installed,
run the following from the repository root.

```sh
pnpm test:e2e e2e/readme.spec.mjs
cp test-results/screens/readme-overview/light-desktop-1280.png docs/screens/light.png
cp test-results/screens/readme-signup/dark-desktop-1280.png docs/screens/dark.png
```

The test uses the harness's synthetic `e2e` data ending before
2026-12-01. It opens Willow Signal from November 2 through November 29,
2026. It applies the same 30-day freshness threshold for both pages,
then removes the sample funnel and restores the previous limit.
Review both captures before committing them. The test only writes under
`test-results`. The two copy commands replace the README images.
