# Dashboard page review

Use [Overview](design.md#the-overview) as the example when simplifying a page.
Finish the sentence “I came here to ___.”
On Overview the answer is “see how this domain performed over a period.”
The domain, dates and numbers should answer that question before anyone
opens a control. On a settings page the answer might be “check who receives
reports.” Give the recipients and delivery state the same priority there.

## Decide what stays in view

| If the element… | Put it… | Example |
|---|---|---|
| Identifies the site, period, result or primary action | In the first view | Domain, date picker, five headline metrics |
| Changes how to interpret or safely act on a result | Beside the affected value or action | Missing days, Privacy limits, correction scope |
| Identifies the audience for the headline | Beside the report controls | Removable filters on Overview and founder reports |
| Changes the report occasionally | Under **Advanced**, with an active count | Source, traffic kinds, filter editor, previous period |
| Defines a term or explains a calculation | In one [Help](design.md#help-buttons-514) button beside the title or field | Exact comparison dates beside the reporting time zone |
| Requires investigation or a decision | In an expandable section or a linked detail view | **Bot sessions** opens a short list. **Review** opens the timeline. |
| Repeats something already clear | Remove the duplicate | Drop “Down” beside a down arrow |

A user should be able to read a result, notice a problem and decide what
to do without opening help. Keep warnings, consent choices, irreversible
effects, failed requests and recovery actions visible. Sign-in recovery
and privacy review questions are good examples.

## What changed on Overview

| Before | Now | Apply elsewhere |
|---|---|---|
| A saved name could obscure the domain. A badge named the Extended mode on every page. | The primary domain heads the report. The saved name is a fallback. Only Privacy has a mode badge. | Keep identity in one place. Show a constraint where it changes available actions. |
| Filters competed with the numbers in different type sizes. | The date picker is the primary control. **Advanced** groups secondary controls at 14px. | Pick the control people use most. Keep applied choices discoverable, removable and present in shared report links. |
| The previous period appeared automatically. | Comparison starts off. Turning it on adds arrows, magnitudes and a second chart line together. | Add context on request. Keep the range and filters when switching views. Announce direction and magnitude to screen readers. |
| A freshness badge and current visitors sat beside historical totals. | **Live** handles current activity. Overview still shows missing coverage and first-event setup. | Separate time frames. Distinguish a measured zero, missing data and a failed request. |
| **Over time** had a visible table toggle. | The native chart shows values on tap, hover or arrow-key navigation. A named table retains the same rows for screen readers. | Check first and repeated taps against the table. Keep a visible table where comparing rows is a primary task, as on Revenue. |
| **Traffic** opened with explanations. Comparing traffic sent the reader to the top. | Totals and daily bars lead. A table icon reveals daily figures. **Compare all** returns to the card. | Keep the result of an action in view. Put definitions in help and start diagnostic lists closed. |
| Bot rows exposed IDs, long reasons and competing correction buttons. | Time, page views, a short label and **Review** lead to evidence and corrections. | Show enough to pick a row. Explain scope before saving a change on the detail page. |

## Keep controls understandable

- Use familiar icons for repeated actions such as pinning. Give each an
  accessible name, a visible focus indicator and an unambiguous state.
  Keep a short verb for actions such as **Review** where an icon could
  mean several things.
- Use the shared `Help` button for short explanations. Check hover, focus,
  tap and Escape. Put steps and links in an expandable section.
- Follow [Sites](design.md#the-sites-page) for compact amounts such as
  **$42**, **CA$42** and **€42**. Keep precise currency codes in detailed
  reports. Preserve units, precision and the distinction between currencies.
- Use the [shared typography and colours](design.md#tokens). Group with
  space first. Use line styles and shapes to distinguish series in both themes.

## Where the pattern applies

| Page | Primary task | Keep visible | Reveal on request |
|---|---|---|---|
| Live | See who is active now | Count, five-minute window, pause state | Counting rules and refresh timing |
| Visitors | Find a visit | Sortable headers, shared IDs and warnings | Traffic kinds, filters and timelines |
| Revenue | Reconcile money | Amounts by currency, new customer conversion rate, attribution, live or test mode | Mode and credit controls, filters and rate definitions |
| Conversion without a saved funnel | Compare entry pages | Date picker, selected path, column labels, **New funnel** | Comparison dates, meaning of a dash, how a funnel helps |
| Funnels | Find the biggest drop | Window, units, step counts, selected group | Breakdown, traffic kinds, filters and file setup |
| Search | Check visibility | Period, Google reporting delay and incomplete coverage | End date, comparisons, attribution and setup details |
| Privacy and consent | Check collection decisions | Current settings, proposed changes, questions and consequences | Supporting observations and integration steps |
| Email | Check who can receive reports | Recipient count, schedule, delivery limits and provider | Configuration guidance |

Use `SiteHeading` for identity and `ReportToolbar` for a date range with
secondary controls. Search uses the same `AdvancedButton` with its own
Pacific dates. Its selections stay in the current view. Never put search
terms into links or browser storage.

## Checklist for the next page

- [ ] Name the primary task and pick the result or action that deserves the first view.
- [ ] Assign each remaining element a place using the first table. Remove duplicates.
- [ ] Try the default view, an active filter, a shared link, reload, Back and clearing the filter. Confirm the affected card stays in view.
- [ ] Confirm the current date menu item matches the report in the site's time zone. Reselecting a marked preset should keep both reporting windows.
- [ ] Check loaded, zero, empty, missing and error states. Check both Privacy and Extended where they differ.
- [ ] Use keyboard and touch. Check names, focus order, exact values and dismissal of help. Hidden controls must never take focus.
- [ ] Review desktop and phone screenshots in light and dark. Try long domains and labels. Keep the page within the viewport.
- [ ] Toggle chart comparisons at 320 and 390 pixels. Check the tooltip clears the controls, the table retains each value and the page cannot slide sideways.
- [ ] Compare the displayed numbers with the same seeded report before the change. Record intentional differences and add a regression test for the interaction that changed.

For the review, include the page’s primary task, a before and after screenshot,
what moved where, and any reason to keep extra information visible.
