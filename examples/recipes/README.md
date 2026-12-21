# Add page views to a development site

Choose one recipe. [HTML](../../docs/recipes/tag.md) needs just the served
tracker and a small consent script. [A single-page app](../../docs/recipes/spa.md)
can bundle the module. [Next.js](../../docs/recipes/next.md) uses the App
Router, a same-origin POST route and an optional server report.

These examples run locally. Nothing is published. A developer or their
agent edits the application. No Folkstats command changes its source.
For a disposable loopback test, use a checkout with the
[development prerequisites](../../CLAUDE.md#commands) and run

```
pnpm test:e2e e2e/recipes.spec.mjs
```

This builds the SDKs and CLI. Playwright serves each app, fills the public
placeholders and creates its own sites in a temporary stack. No customer
project or credentials are needed. The test counts visits with all four
traffic kinds because automated browsers can be labelled as bots.

For a separate [consent exercise](../../docs/doctor.md#verify-the-consent-example)
run `pnpm test:e2e e2e/consent-verification.spec.mjs`. It uses fresh
Extended fixtures to check browser IDs, backend permission changes and a
separate HTTPS cookie flow. The sample config stays in Privacy mode.

## Configure one test site

1. Have the developer choose the site's mode and consent policy. The
   [sample config](metrics.config.json) is for a new Privacy site with
   consent required and Global Privacy Control respected. Use the actual
   site slug and host names. Mode is fixed at creation. When editing an
   existing config, keep every other excluded path. The list replaces
   the previous list.
2. Follow [the development guide](../../AGENTS.md). Use the built CLI to
   run `folkstats validate`, `folkstats plan` and, after checking
   the changes, `folkstats apply`. Plan needs read access. Applying
   changes needs read and manage, with access to all sites for creation
   or a host name change. Use `folkstats sites show shop` to find
   the public site key. An API key never belongs in the browser.
3. Match `site.settings.excluded_paths`, `privacy.require_consent` and
   `privacy.respect_gpc` in the tracker. Server settings can reject an
   event after it leaves the page. Only the page can stop the send.
   Use public paths only. Keep secrets and personal values out of paths
   and query strings.
4. [Connect the site's existing consent tool](../../docs/recipes/consent.md).
   Only the SPA sample remembers an example decision in this tab, using
   the site's session storage. The tag and Next buttons just exercise the
   calls. All three trackers remain cookieless. A refusal by Global
   Privacy Control still wins. Test backend permissions separately.
   The sample plan declares `ExampleAction`. Merge this into an existing
   plan carefully because applying the section replaces the plan.

## Check the result

On a fresh site run `folkstats doctor --site shop --json` with that
site's read key. The `hostnames` check should fail and the new host should
say `never`. Open a public page, allow analytics and inspect the network
for a single POST to `/api/event`. Check the page count on the dashboard
and repeat doctor after the event is stored. Each listed host needs its
own recent browser event for a pass.

A 202 response alone proves nothing about storage. A quiet site, a missing
script, a blocked request and a consent refusal can look alike. A fresh
host only proves recent activity on that host. It cannot identify the
page or prove the tracker still works. Backend page requests and doctor's
synthetic test event cannot establish browser coverage. See
[doctor's limits](../../docs/doctor.md).

For reports your customers can read, follow the
[embedded report guide](../../docs/page-report.md). Use stable public page
and link IDs, check ownership in your backend and keep the restricted
read key there. The guide defines the fixed queries, zero counts and
unavailable data.
