# Interface rules

The owner's brief, 2026-12-06: "a minimal and clean UI, as little branding
and stuff as possible, just clean shadcn with a good looking and rounded ui
mostly black and white."

These rules turn that sentence into things a pull request can be checked
against. The dashboard shell built the theme, and the exact
tokens are listed below.

Use the [dashboard page review](dashboard-page-review.md) to apply the
Overview changes to another page. It includes examples and a checklist.

## Rules

1. **shadcn/ui, unmodified where possible.** Use its components and its
   neutral base. Do not add a second component library.
2. **Neutral base, coloured signals.** Use colour to locate activity
   on Live and draw attention to a change. The site rail uses Molted violet
   for the active destination and green for the Live count. Pair each
   colour with a second cue such as a label, count or change in weight.
3. **Rounded.** A large radius on cards, inputs, buttons and chart
   containers. One radius scale for the whole interface.
4. **Readable charts.** Use line weight, dash pattern and fill for series.
   The [Live globe](#live) also uses colour for recency. A chart must stay
   readable in a greyscale screenshot.
5. **Light and dark.** Both themes ship together and both are in the
   screenshots a pull request shows.
6. **Almost no branding.** One small wordmark. No logo wall, no marketing
   copy, no upgrade prompts, no "powered by" badges. Molted is mentioned in
   exactly one place in the interface, a single line on the email settings
   page.
7. **Whitespace over borders.** Group with space and type size first. Use a
   hairline border only when space is not enough.
8. **Numbers are the content.** Headline numbers are large and plain.
   Labels are small and quiet. Limit motion to a chart drawing once and
   the optional movement on [Live](#live).
9. **Keep activity separate from reporting periods.** Live shows the latest
   reading. Overview keeps first-event setup and historical coverage.
   Omit site freshness badges, tracker warnings and last-event times
   throughout the dashboard and kit. Keep setup instructions, report
   errors, missing coverage and measured zeros distinct. Preserve the
   times of actual events in journeys and payment records.
   Search uses Google's reporting delay. Privacy and Email show the
   settings and evidence relevant to their own tasks.
10. **Plain words.** Interface text follows the copy rules in `CLAUDE.md`.
    No em dashes, no colon inside a regular sentence, no jargon a founder
    would have to look up.
11. **Help on demand.** Keep the number, its unit, labels, actions and
    current state in view. Put definitions and optional instructions in
    one quiet question button beside the heading or field they explain.
    Keep warnings, required disclosures, consequences, errors and the next
    step for an empty page visible. Longer procedures such as Search setup
    use an expandable section.

## Help buttons (`#514`)

Use the shared `Help` component. Name the topic with a short, fixed label.
The button has a 24 pixel target and a description for screen readers.
Hover or focus previews the text. A press keeps it open while the pointer
moves away. Press again, press Escape, tab away or tap outside to close.
Only one explanation is open at a time. The text wraps within the screen.
If it overflows, the arrow keys, Page Up, Page Down, Home and End scroll
the explanation while focus stays on its button.
Keep it short and free of interactive controls. Place the button beside
other controls, outside their labels and links.

Sign-in keeps recovery instructions by the password. Sites explains its
page view total once. Report cards group related definitions under their
headings. For example, **Top entry pages** explains the comparison column
and missing values together. The **New funnel** action has its own help.
On Acquisition and Conversion, keep the current range in the picker.
Give the exact dates for both periods in help. Name the selected entry
page in the channel heading so a reader can identify the breakdown.
Tint the full selected row and show one checkmark beside the path.
Reserve that space in every row so changing the selection keeps the
columns aligned. Use one link per path with a visible row focus outline.
Use table headers for the channel metrics and the prior and current
values by device and exit page. Keep each bar with its data row.
On the Overview and Live charts, keep the currency in the legend. The
question mark follows the net revenue series when it moves between bars
and line. Keep currency and payment warnings visible below the plot.
Privacy keeps active choices and review questions visible.
Email keeps recipient counts and the provider disclosure in view.

## Tokens

The theme is in `apps/dashboard/app/globals.css`. These are its exact
values, and a test in `apps/dashboard` fails when this table and the CSS
differ. Molted is the single dashboard palette. Violet marks traffic
and the current destination. Emerald marks value and recent activity.
Light and dark appearances share the same roles. The globe canvas
mirrors the palette in `lib/draw-globe.ts`.

| Token | Light | Dark |
|---|---|---|
| `--background` | `#fcfcfd` | `#0f0f12` |
| `--foreground` | `#19191e` | `#f9f8fd` |
| `--card` | `#ffffff` | `#18181d` |
| `--card-foreground` | `#19191e` | `#f9f8fd` |
| `--popover` | `#ffffff` | `#18181d` |
| `--popover-foreground` | `#19191e` | `#f9f8fd` |
| `--primary` | `#5c39be` | `#c9b8ff` |
| `--primary-foreground` | `#ffffff` | `#19191e` |
| `--secondary` | `#f3f3f6` | `#26262d` |
| `--secondary-foreground` | `#19191e` | `#f9f8fd` |
| `--muted` | `#f3f3f6` | `#26262d` |
| `--muted-foreground` | `#62626e` | `#b1b1bd` |
| `--accent` | `#ece6ff` | `#302849` |
| `--accent-foreground` | `#5c39be` | `#c9b8ff` |
| `--destructive` | `#bb3044` | `#ff99a3` |
| `--warning` | `#994a09` | `#fde68a` |
| `--border` | `#e4e4ea` | `#35353e` |
| `--input` | `#e4e4ea` | `#35353e` |
| `--ring` | `#7450db` | `#b9a4ff` |
| `--chart-line` | `#7450db` | `#b9a4ff` |
| `--chart-line-muted` | `#62626e` | `#b1b1bd` |
| `--chart-fill` | `#7450db1f` | `#b9a4ff24` |
| `--chart-grid` | `#eaeaf0` | `#2d2d36` |
| `--chart-bar` | `#10b981` | `#34d399` |
| `--chart-rate` | `#f59e0b` | `#fbbf24` |
| `--chart-goal` | `#548fdc` | `#81b7fc` |
| `--positive` | `#047857` | `#5ee1ad` |

**Theme choice.** The system preference is followed by default. The toggle in
the site rail or top bar goes through system, light and dark. A choice of light or dark is
kept in the `mm_theme` cookie for a year, the server reads it and sets
`data-theme` on the `html` element, so the first paint is right and no script
runs before it. The cookie holds the choice and nothing else.

**Radius.** One scale from `--radius: 1rem`. Small is the radius minus 0.25rem,
medium minus 0.125rem, large the radius itself and extra large plus 0.25rem.
Cards use extra large, controls use medium, badges and chips are fully round.

**Type.** Use Montserrat for the wordmark and headings, Google Sans for
body text, controls and figures, and the system monospace stack for code.
Keep tabular figures for metrics. Labels are 0.875rem or smaller in
`--muted-foreground`.

The dashboard serves both variable fonts from its own origin. The Latin
WOFF2 files in `apps/dashboard/app/fonts` come from
`@fontsource-variable/montserrat` 5.3.1 and
`@fontsource-variable/google-sans` 5.3.5. Their SIL Open Font Licenses
ship in `apps/dashboard/public/fonts`. System fonts cover other scripts
and keep text visible while the fonts load.

**shadcn/ui components** in use are Button, Card, Badge, Input, Popover,
Skeleton and Table, copied from the `new-york-v4` registry on 2026-12-06. Two
changes were made. The loading skeleton does not pulse and the popover has no
enter or exit animation, because rule 8 lets nothing animate except a chart.

## Cards and their states

Every card is a `DataCard` with a state besides its content.

| State | Looks like | Shows content |
|---|---|---|
| Ready | Solid border, the number | Yes |
| Loading | Grey placeholder bars, "Loading" for a screen reader | No |
| Empty | Dashed border, "No data yet." or its own sentence | No |
| Error | A warning icon and the sentence in the error colour, as an alert | No |

Loading, empty and error never render their content, so none of them can look
like a healthy zero. A zero that was read is shown as `0` in a ready card.

## Charts

Charts use Recharts 3 in client components. Founder brief and Live use
SVG for the shared traffic and value chart, with a precise time cutoff
on Live. Use the tokens
`--chart-line`, `--chart-line-muted`, `--chart-fill` and `--chart-grid`, and
for text, tooltips and a bar's background `--muted-foreground`, `--popover`,
`--popover-foreground`, `--border`, `--accent` and `--foreground`. The
combined chart also uses `--chart-bar`, `--chart-goal` and `--chart-rate`.
Series are told apart by three things at once.

| Series | Line weight | Dash | Fill under an area |
|---|---|---|---|
| First | 2.5 | solid | 12% tint (14% in dark) |
| Second | 1.75 | dashed, `7 4` | diagonal hatch |
| Third | 1.5 | dotted, `1.5 4`, round caps | none |

A chart has at most three series. The legend draws each series' line sample,
so the key carries the weight and the dash. A funnel draws the people who
reached a step as a solid bar and the people who left since the step before as
a hatched bar with a dashed edge, both with square corners, since a chart's
marks are outside the radius scale. A bar list draws a grey bar behind each
row. A value that was never read is a gap in a line and a dash in the table,
with "No value" for a screen reader, and never a zero. A chart with no rows
shows "No data yet." in place of empty axes.

Each chart has a text name and a table with the same numbers. The **Over
time** chart on Overview provides the table to screen readers without a
visible table control. Focus the chart and use the left and right arrow
keys to read the values. Funnel results show the same counts beside the
bars, so they also omit the toggle and retain the screen reader table.
Other charts retain **Show as a table**.
A title, label or series name can
come from a visitor, so each is React text, cut short on an axis, and never
HTML or a link. The whole value of a cut axis label is in the table under the
chart, and a tooltip wraps it on two lines at most. A cell, a chip, a bar list
label and a legend entry go through `VisitorText`, see "Text from visitors".
The kit page, `/kit`, shows every part with fixed data, and `/kit/hostile`
shows the hostile strings of the demo data through each component. Both answer
only when the dashboard's environment has `METRICS_DEV_PAGES=1`, and answer 404
otherwise, in the image too.

## Layout

Use the centered Pass mark beside Folkstats in the top bar and the Signal
rail (`#530`). Keep the taller peak on the right, the cutouts transparent
and the disc the colour of the text. In the compact rail show just the
mark with the same accessible name. Keep the site picker at the top. Keep Jump to,
report links and site-specific pins above Site settings, theme and sign out.
Use one list of destinations for navigation, search and pins. Remove
unavailable reports from all three. On small screens show the site
picker and menu button above the report. The Live badge uses real
rolling counts only. Draw its sparkline after two readings and drop the
series after a failed or expired reading.

Keep Overview and Live first. Group Acquisition, Conversion and Changes
under Founder reports. Keep the detailed reports together under the
expandable Data views button. Both groups use the same sidebar in the
compact and mobile layouts. Open Data views when following a shortcut
to one of its reports. Use the report toolbar for dates and audience.
Pair each comparison with counts and a baseline. Draw the earlier period
with a dashed line and keep the change day out of both series.

On Acquisition, place **Open Conversion** immediately after a channel
the reader picked. Omit the shortcut for the default first row. Include
the channel in the link's accessible name. Keep the same destination
available after the trend and entry pages.

On Changes, put the comparison first when there are no recorded changes.
Keep a short link to Site changes in Overview beside that result. Use
reporting dates help for ordinary periods and keep unfinished days visible.
For a selected change, show both windows and explain the excluded date.
Preserve overlap warnings, pending results and the limits on interpreting
what caused a difference.

The sidebar has one Overview destination. Keep the report toolbar for
dates and controls. On native reports, start with the Founder brief.
Set the visitor summary in Montserrat as the heading. Keep the busiest
day below it and the exact comparison dates in the toolbar help. Show
net revenue once in the metric row with its currency on the chart.

Show the draggable country globe beside the headline only when the
report has recorded countries. Keep it still until the reader interacts.
For missing locations, show coverage counts, lookup status and provider
credit together in the brief. Keep a failed request distinct from missing
locations. Use violet for visitors and emerald for net revenue.
Name each series and keep both scales,
the tooltip and the table in sync. The selected metric controls the solid
line and its dashed comparison. Preserve gaps and keep different
currencies separate.

On native Overview and Live's Today chart, use the completed tap's
horizontal position to select the same interval as a mouse hover.
Leave vertical scrolling to the browser. Keyboard focus starts on the
latest interval. Keep future hours empty on Live.

Show all available details below the chart in the normal scroll order.
Use two columns when the report has enough room and stack the panels
on narrow screens. Give an unpaired final panel the full width.
Start with a saved funnel or channel performance. Show the site's
primary funnel, or the only saved funnel. Ask for a choice if several
remain. A path's name and step labels cannot establish its purpose.
Funnel bars use the first step as their baseline. Pair counts with step
rates and name the largest loss. Keep the detailed source and page
rankings behind a link in Channel performance and the sidebar pins. Historical
reports retain their own coverage and rankings.

The date range (today, yesterday, 7d, 30d, 90d, in the address
as `range`, or two dates as `from` and `to`, when none of the presets is
current and the control says the dates) and filter chips (in the address as
`filter=dimension:operator:value`) appear where they change the report.
The date menu uses the same range as the report button. Mark a preset
current only when selecting it would keep the same dates. Acquisition,
Conversion and Changes default to **Last 7 complete days**. Show that
window as a noninteractive current row above the preset links. For a link
with exact dates, show the dates there instead.

Overview, the founder reports, Visitors, Revenue and individual funnels
share a date picker and **Advanced** with an active count. Keep the
primary domain and reporting zone beside them. Use the saved name
when the domain is unavailable. The kit shows them together in
`PageControls`. A site's pages are at
`/s/<slug>/...`. The slug is checked against the server's rule (lower case
letters, digits and single dashes, up to 63 characters) and looked up through
the API. A malformed slug and a site that does not exist are a real 404, drawn
by the shell's own not found page. When the lookup fails the page says so and
does not call the site empty. Keep the primary domain and saved name isolated as text.

Keep transitions out of the general controls. The loading
skeleton does not pulse. Cards have a heading. The interactive Overview chart takes
one tab stop. Other charts are named pictures without a tab stop. Each
chart has an accessible table. Reaching the
whole value of truncated text by keyboard and by touch is a press on the
text, see "Text from visitors".

## Analytics mode (`#405`)

Site navigation shows the Privacy mode badge and its help only for
Privacy sites. Extended sites have no mode badge. An unknown
mode stops the lookup. The server and page share this lookup during one
render. In Privacy mode, the Sites card shows the mode in place of money.
Overview keeps aggregate visitor counts and the share with a marked
event in the same session. Omit the Net column, Campaign tab, individual
bot sessions, Visitors and Revenue links. A direct visit to Visitors,
a timeline or Revenue explains why that view is unavailable before
reading any individual data. An unavailable measure has no zero or empty
history. The pages described below include the Extended analytics views.

Privacy Overview shows the site's own daily sales (`#406`) separately from
traffic. Show net by currency with gross, positive refunds, counts and
reported days. The currency disclosure opens a calendar table with missing,
open and changed-zone days marked. Keep net and date first on narrow screens.
Only the table scrolls horizontally. Keep these totals off rolling cards.

## Search (`#448`)

At `/s/<slug>/search` show Google's latest reported day and any delay.
Skip the native event lookup. Without a grant show the setup step and leave Overview
independent. When a grant needs attention, or the import is waiting, name
the recovery step. Keep the guided service account instructions folded until requested.
Offer the owner the Google connection when OAuth is configured. Expose status under **Connection and recovery**.

Use completed Pacific periods. Keep the period selector visible. Put
the end date, attribution and optional comparison in **Advanced**. The
report contract still checks both samples. Show changes and ranking by
click gains or losses only when comparison is on and the data permits it.
The coverage disclosure follows the comparison choice. Keep
the landing pages visible, with a second disclosure per exact host and path
for both samples. Rank by the server's chosen order. Suppress suggestions
during a delay or incomplete sample. Keep the low-volume label visible.
Narrow screens wrap each row into labelled measures. Extended alone adds
first or last touch and net amounts per currency. The Google AI card is
a subset of web search, with no position or inferred traffic attribution.

The Extended owner's explicit **Load search terms** action asks for both
samples. Use `VisitorText` for the property, hosts, paths and terms. Term
text stays in the current view until cleared. Changing the selection
discards it. Never add a search term to navigation, browser storage or
a request. Ignore cancelled replies and verify the site, grant, connection
and period again before revealing results.

## Privacy & consent (`#408`)

At `/s/<slug>/privacy`, the owner's live settings sit beside collection
choices. On phones show the choices first. Keep disclosure review beside
live settings and fold the detailed observations under **Live evidence**.
The mode is fixed. Consent has three states, including undecided.
Global Privacy Control remains independent. Extended can opt into a
persistent cookie. Its lifetime and server retention are explained
separately. Privacy can show daily sales totals without a customer link.

The short banner and detailed notice each have a copy button. The review
list beside them stays with each copy. On a narrow screen, the cards
stack and the cookie name wraps. The integration link opens the setup steps in an expandable section.
Missing evidence and an observed absence are distinct.

Editing retires the drafts. Previewing reads current facts and shows
proposed text without saving. Saving requires an unchanged preview and an
explicit press. Switching sites opens Overview. A failed read or write
clears the drafts and offers a reload.

The disclosure review (`#411`) separates the last live review from a
proposed change. Show the review date and changed topics near the
drafts. Leave the questions visible after review. Only show **Mark live
drafts reviewed** for an unreviewed or changed live revision with no
pending edits. The action records a local review and publishes nothing.

## Email

Show the recipient count above the site choices. If delivery is enabled,
show its status there too. Each disabled option already says **Off**.
Distinguish disabled reports from missing recipients and unverified delivery.
Keep the provider disclosure and combined schedule visible where relevant.
This view only reads the settings.

## The Funnels page (`#91`)

Keep the domain above the list. An open funnel puts breakdown, traffic
kinds and filters under **Advanced**. Keep the window, active group,
ownership, units and any country warning with the results.

A site lists twenty definitions at a time. Open a row to see the sequence
and the name of its editor. File-owned funnels name `metrics.config.json`.
Only dashboard-owned definitions offer **Edit funnel**. Keep the slug
fixed, hold the revision from the start of the edit, and preserve the
draft on an error. Keep **New funnel** visible when creation is available,
even with an empty list. Put file instructions under **Set up from a file**.
Keep the primary choice separate from ownership. A selected funnel without
entries keeps the saved steps visible with no chart.

Read the definition with `include_revision=true` before and after the
report. Withhold counts if a revision is missing or different, even
when an edit restored the original steps. Quote recorded group names
and string values so a missing group or numeric filter stays distinct.

Read the report's `counting_unit`. Label counts as
sessions in Privacy mode. Steps from two sessions can never complete
a single funnel there, even when both share one daily visitor ID.
Extended analytics counts actors and allows steps across sessions.
The numbered bars and the step list agree on order, including repeated
events. The first step has no drop or conversion from a previous step.
A zero denominator has no rate. Group by the session at entry to see up
to four charts at a time, each with its own scale. Country groups keep
the missing bucket and the DB-IP credit even without a current file.
Date, filter, kind and grouping changes return to the first group page.

## The Overview

The primary domain wraps in the heading (`#520`). Fall back to the saved
name when no domain is available. One date button shows the current range.
Show the active audience filters once below the date picker on Overview,
Acquisition, Conversion and Changes. Keep them removable while the editor
is closed. Long values open in full on demand. Leave other controls under
**Advanced** with an active count. The date, traffic, source and filter
controls use 14px type. Keep data warnings visible.

Show up to four headline figures. Put remaining traffic metrics in a
compact row below the chart. Show each figure once and let either row
select the line. Native reports compare totals by default. Imported
and combined reports start with comparison off. The switch in
**Advanced** sets `compare=0` or `compare=1` for native data.
Mark the direction and magnitude together. Retain the full comparison
for screen readers. Exact dates are available in help beside the
reporting time zone. **Prior period** on the native chart toggles the
earlier line, tooltip values and table column together.
Reserve room for the tooltip below the controls so it can wrap across
the card without moving the plot. Put the screen reader table in a
clipped wrapper. A table can grow wider than its own declared width
when the earlier values add a column.

A rate with nothing to divide is a dash. A number that cannot be asked under
the current filters is a dash with one line that says why, and it is never a
zero and never an error. A query that fails is an error in its own card with a
plain sentence, and the rest renders. A range with no data shows the empty
state in each card, which differs from the setup card of a site that never
received an event. A row of Sources or Pages is one link laid over the row that
adds a filter.

The data source links (`#401`) are under **Advanced** on Overview. Native is the default.
Combined and Imported use daily data, even when the native feed is
waiting for its first event. A small coverage line names the provider
and counts missing days. An exact period count can exist even when a
daily point is missing. In a mixed chart a dashed vertical line marks
the first native day. Short series show points so a single observed
day beside a gap stays visible. The table and tooltip name the source
and the actual previous date. A missing point leaves a gap. Zero stays
on the axis. An unsupported headline or ranking says why.

In the native view, with any event marked as a conversion (`#51`), Sources and Pages add two
columns to each visitor row. Conversion shows a percentage with one decimal
and a small positive rate reads less than 0.1%. Net shows live revenue
credited to first touch with one amount per currency. Unavailable replaces
the amounts for top and exit pages, unsupported filters and sites without
a live connection or money. Help beside the heading explains that a page
and a marked event can occur in either order. The visitor bar and its link
stay in place. Without marks the two cards stay as they were.

## The Sites page

Each site is a card in a grid (`#168`), one column on a narrow screen, two from
640 pixels and three from 1024. A link to Overview covers the card. The
primary host name and its local initial identify the site (`#516`). The
full host name wraps so a press on it always opens Overview. Never
request an icon from the host or a favicon service. The saved name stays
available to screen readers and appears visually when sorting by name.
One pin control shows its state with a fill. The people and banknote
buttons explain visitors and net revenue for the last 24 hours. They
and the pin sit above the card link. The hourly line runs across the card.

A card has no freshness words. A site that went silent shows it in its
line, which runs flat to the end.
A card for a site that never received an event has a dashed border and says it
waits for the first event, with no visitor count or line. Live money can
arrive first, so that card still shows connected revenue. A site with zero
visitors shows a zero and a flat line. Revenue (`#171`) shows the base currency
first and each other currency on its own line. Cards use standard US English
symbols such as `$`, `€`, `£` and `CA$` and fall back to the currency code.
Keep the precision supplied by the API. In the page view total, an arrow
shows the direction once. Screen readers get the full comparison (`#518`).
A connected site with no
money in the window shows zero. On a card with traffic, a site without a
live webhook or stored live money reads Not connected.
An amount too large to show exactly reads unavailable.
The sort links and the search are a plain form and links in the
address. No token or component rule was added.

## Live

The Live tab follows Overview in both modes. Keep the primary domain,
the count and the five-minute window together. Pausing keeps the
window visible and shows **Paused** beside the resume button. A small chart shows only observed readings. Break the line across
gaps. Keep the definition and refresh interval in help.

Place the hourly chart below the rolling window. Keep the full
00:00 to 23:59 axis in site time. Clip the latest bucket at the server
reading and leave future time empty, even when comparing. Keep future
values out of the scales, pointer targets, annotations and data table.
Align the hourly comparison by wall time and occurrence. Label the
headline comparison with the full previous day.

On Live, map countries to their land dots. Violet marks five minutes of
activity. Emerald shows the subset active in the last 15 seconds. Blend
each new reading into the previous glow. Show both counts as numbers
in the country list. Keep unknowns in the total and off the globe.
Never infer a city or simulate arrivals. Keep the map in view when
expanding the list.

Turn once every 120 seconds. After a drag or a country selection, hold
for eight seconds and ease back into rotation. Give keyboard users
direction and reset buttons. Pause takes precedence over automatic
movement. Reduced motion starts still and skips animated transitions.

## The Visitors page

A site's Visitors page (`#78`) is one card that holds a table, with the shell's
date picker above it and traffic kinds and filters under **Advanced**.
The Last seen and Sessions headers sort the table. An arrow marks the
selected sort. Both sorts and the paging links keep their state in the address. A
user id and a source are text from visitors and go through `VisitorText`. A
visitor that no one identified is the word Visitor and the first eight
characters of its id. A shared visitor id says Shared in an outlined badge,
and a single help button by Who explains the label when it appears. A kind that is not known yet is a dash with words for a screen reader.
Each row is one link laid over the row, named by its Who cell, to that
actor's timeline (`#80`), and it has the table's hover. A long value in a row
is still a button that opens the whole value.

**A table on a narrow screen drops columns in a stated order and never
scrolls sideways.** The columns that tell rows apart stay. On the Visitors
page those are who, last seen and sessions. The others go one at a time as
the width falls: first seen below 1024 pixels, kind below 768 and the first
source below 640. Below 390 pixels the short ID wraps below Visitor
and the card uses less padding. A later table states its own order here. No token or
component rule was added.

## The timeline

An actor's timeline (`#80`) is one card with the journey in it, oldest first,
under the actor's name and the notes that apply. The items are grouped by the
day they start on in the site's zone, and each day is a small heading. A
browser session is a group with a solid hairline border and the words
"Browser session", its start and end, where it came from as a short list
(the channel in words, the source, the referrer, the campaign and the landing
page), the identity link in one line when there is one, and its steps under a
thin rule, each with its minute, "Page view" or "Event", the path or the name,
and its properties as key and value. A server event is a line with a dashed
border, a server icon and the words "Server event". The two differ in words,
an icon and the border's shape, so a greyscale screenshot still tells them
apart. Money (`#210`) is a quiet row with no border, a banknote icon, the words
"Payment", "Renewal", "Refund", "Dispute" or "Dispute reversed", its minute
and its amount at the end of the row in tabular figures, printed by
`formatMoney`. A refund and a dispute take money back, so their amount has a
minus sign. Live money unless the address says `mode=test`, as on the
Revenue page, and then the Revenue page's test money band stands above the
timeline. A minute
that falls on another day than its group shows the day too.
A user's traits are a card of keys and values above the journey, and a value
the browser sent says so. A shared visitor id has the outlined Shared badge
and a short warning. Help beside a single date explains how visitor IDs work. The pages are "Next" and "Back to the start", in the
address, as on the Visitors page. The site's navigation marks Visitors as the
current section with the same look as a current page, because the timeline is
opened from there.

**The timeline on a narrow screen drops nothing.** Its rows wrap instead of
scrolling sideways. Each value of a visitor is cut by the layout to the width
it has and opens whole on a press, as everywhere. No token or component rule
was added.

## The Revenue page

Revenue (`#70`) keeps the date picker, attribution and money mode in view.
**Advanced** holds filter chips and the switches for first or last touch
and live or test money. The address retains the choices. Test money keeps
its warning band. Six cards show net revenue, purchases, new customers,
visitors, new customer conversion rate and revenue per visitor.
Money is shown in the major unit of its own currency with its
code, `USD 1,234.50`, one line per currency, the base currency first and
large, any other smaller and in `--muted-foreground` under it. The digits of a
currency are ISO 4217's, the unit the stored rows are written in, and never
`Intl`'s, which differ for HUF, IDR, IQD and others, and the text is built from
the whole number, so `formatMoney` in `lib/currency.ts` is the one way to
print an amount. A negative amount has one minus sign and a zero has none.
Two currencies are never added, because nothing is converted. A card that
holds money spans both columns on a narrow screen, so an amount is never cut.
Name the **New customer conversion rate** in the heading and keep the
formula in the question button. Leave room for the button when the heading
wraps on phones. Align the rate with the visitor count. The rate has one
decimal, because a whole percent would call most rates 0%. A rate with no
visitors is a dash. A value above zero that would
round to zero says "less than 0.1%" or "less than GBP 0.01", and a real zero
is a zero. The chart is net revenue in the base currency, one series, whose
axis, tooltip and table print each value with the money formatter, and when
the range holds another currency one quiet line under it names that currency
and says it is never added in. The table splits
attributed money by channel, source, campaign or landing page of the touch,
with purchases, new customers and net revenue, and no rate, since the API has
none by row. A channel is the tool's own word, any other value is
`VisitorText`, and a row with no value says None. When the breakdown fails,
its card says why and the label tabs stay, so another label is one press
away. Under it, one card, "Money that no visit explains", holds the three
kinds, each with its name, net revenue and purchases, also at zero.
One help button explains the three kinds. That money has no label, so under a
filter on one the card says in one line that the filter can leave it out.

**Refunds and disputes on hold (`#568`).** Show a single sitewide count
and the age of the oldest receipt below the money mode, even when no
money has reached the totals. Help breaks down the reasons. Keep a
failed check visible and omit a confirmed zero. When only held rows
exist, the empty card explains what to check.

**Recent money is a quiet table under the cards (`#310`).** One row for each
payment, renewal, refund and dispute of the range and the mode, newest first:
when (day and minute in the site's zone, the minute under the day on a narrow
screen), the type in words, what it was credited to (the channel in words and
the source as `VisitorText`, or the kind of unexplained money in words), who
paid, and the amount at the right. A refund and a dispute are shown below zero
by `formatMoney`, so a taken back amount reads `-GBP 49.00` with one sign. A
row whose money has a payer is one link laid over the row to that payer's
timeline, named by its Who cell, as on the Visitors page. A row with none says
"No timeline" in `--muted-foreground` and has no link, so it is told apart in
words and not by colour. Keep the word Estimated below each flagged amount
at every width. Help by the table heading explains the links and estimates.
Keep settlement differences visible when they apply to the rows shown.
A row with a user or a visitor opens that timeline, which
shows that money since `#210`, in test mode too, because the link carries the
mode. "No timeline" means the money names no user id and no checkout session
of one visitor, nor does the payment it refunds or disputes, as with most
renewals, and money sent with the user id links. Amounts are as charged, and the totals
count a settled amount in the base currency instead, shown only when a row
on the page has one. The words for whom a row belongs to are the Visitors
page's, a user or a visitor, and never a payer, which a refund is not and a
visitor id that lasts a day cannot prove. The pages are "Next" and "Back to
the first page", links with the API's cursor in `after`. An empty range, a
failed read, a cursor the API refuses (it may belong to an older view of the
list, with the way back to the first page) and a later page that is empty
each have a sentence. Test money has the band above it as everything else.

**The list drops columns below 768 and 640 pixels.** What it was credited to
goes below 768 and the type column below 640, where the type is a small line
under the amount instead. When, who and the amount stay, a visitor's id goes under the
word Visitor, and an amount never wraps and is never cut, so the list is whole
at 390 pixels with no sideways scroll. The first look at 390 pixels found the
amount cut by the card on a row of a visitor, so the flow now holds every
amount inside its cell and its card, and not only free of a scroll bar.

**Test money is a band, not a badge.** With test money on, a band above every
number is drawn in the inverse of the page, `--foreground` as its background
and `--background` as its text, with a flask icon, the words "Test money" and
one sentence that none of it is real money. It needs no hue, so it is as
plain in a greyscale screenshot and in both themes. Live mode shows a short line with the selected attribution.

**The table drops new customers below 640 pixels.** The value, purchases and
net revenue stay, so the table is whole at 390 pixels with no sideways
scroll. A site with no revenue row of the mode at all shows one dashed card
that says so and how money arrives, and no number of money. No token was
added.

## Text from visitors

Paths, referrers, campaign names, event names and property values are
written by strangers. They are always rendered as text, truncated with the
full value available on demand, and never rendered as HTML or as a link
that can be clicked without the user seeing where it goes.

- **One component for the text.** `VisitorText` shows a value as a React text
  child and nowhere else. It is never put in an `href`, `src`, `style` or
  `title` or in an event handler, and it is never given to anything that makes
  markup. It can be part of an `aria-label` (the remove button on a filter
  chip, the link to a referrer), where it is read as text by assistive tools. A bidirectional
  override inside a value is kept inside its box. A table cell, a column name,
  a chip, a legend entry, a bar list label and a filter chip all use it.
- **Truncation and the whole value.** The layout cuts a long value with an
  ellipsis. A value of more than 20 characters is a button, and a press, Enter
  or Space opens a popover with the whole value as wrapped text. Escape or a
  second press closes it. That works with a keyboard and on a touch screen. A
  tooltip cannot hold a control, so it wraps its text on two lines, and the
  whole value is in the table under the chart.
- **A link from a referrer.** `ReferrerLink` shows the host as text, and only
  when the value is a plain lower case host name of two or more labels does it
  add a link. The link is made by `referrerHref`, which sets the scheme to
  https and keeps nothing from the value but the checked name, so there is no
  path, query, port or user name. An international name is linked only in its
  `xn--` form, and a trailing dot, an address, a single label and anything
  with a colon, a slash or a hidden character get no link. The link opens in a
  new tab with `rel="noreferrer noopener"`, so the dashboard's address is not
  sent to a stranger's site. No other component makes a link from visitor
  text, and a test lists every `href` in the dashboard.
- **Charts.** Recharts 3.11.3 draws a tick label, a legend entry and the
  tooltip's rows as React text children of `text`, `tspan`, `li` and `span`
  (checked 2026-12-07 in `es6/component/Text.js`, `es6/cartesian/CartesianAxis.js`,
  `es6/component/DefaultTooltipContent.js`, `es6/component/DefaultLegendContent.js`
  and `es6/container/Surface.js`, which writes the title as a `title` element
  with a text child). It sets no inner HTML. Our tooltip and ticks use the same
  rules as a table. A browser flow tests them with hostile strings.

## Checking a UI change

Run the Playwright flow for the page, take screenshots in both themes at a
desktop and a narrow width, and look at them before asking for review.

## People and automation (`#116`)

Native Overview and Visitors start with the kinds the site chose, or People. Links
for People, Agents, Bots, Crawlers and All traffic work with the keyboard.
Changing the choice clears paging. A shared URL keeps the choice. Visitors
names the kind beside the actor on narrow screens and in a column on desktop.
The timeline shows the kind of each session and server event, gives the
reasons for a bot session and always includes
the whole actor.

The Traffic link, including pins and search results, opens the site's
own Traffic page. Start with daily event volume and let the reader switch
to shares for multiple kinds. Show the table of exact values by default.
Keep the smaller card on Overview for existing bookmarks.

Traffic compares the selected kinds before page or source filters. Each
column is one local day. For one kind, scale the daily count against the
busiest day. On Overview with multiple kinds show the share of stored events for each,
including server events. A blank day has none. Keep period totals visible
and put exact daily counts and shares behind the table icon. **Compare all**
links to the Traffic card in the updated report. Start the crawler, reason
and session lists closed. Declared crawler counters use UTC. Common reasons and recent
bot sessions use session start dates. Keep each bot row to its time,
page views, label, help and a single Review link. Keep IDs and corrections
on the timeline. Show the scope before a change and retain who made a
decision and when.

## Changes on a timeline (`#450`)

Overview and Extended Revenue use vertical dotted lines for loaded
changes. A day or hour gets one line. The bucket's actual start and
end determine placement even when the clock repeats an hour. Without
changes the plot is unchanged. The text list below the chart groups
simultaneous changes and keeps manual controls separate from captions.
Captions are inert, bidirectionally isolated text. All actions work
with a keyboard. Only an explicit confirmation removes a manual entry.

A comparison sits below the list, retaining the chart's site and
filters. Columns show the full dates, counts and rates. A signed
percentage-point change belongs next to the later rate. Use at most
two decimal places. For a smaller nonzero change, state the direction
and show less than 0.01 percentage points. A dash means
unavailable. Overlaps, empty dates and limits remain visible. A trend
does not identify the cause of a change.
