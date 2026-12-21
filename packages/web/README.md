# @folkstats/web

New sites start in [Privacy mode](../../docs/privacy-mode.md) (`#405`).
Send public page views and declared public events only. Skip identify
and checkout handoff. The server drops identify and returns no checkout
IDs even for a modified tracker. An empty 202 gives no proof of storage.
Set consent and Global Privacy Control independently of the mode.

The browser tracker of Folkstats, in two forms that share one
implementation (`#86`).

- **The script**, `script.js`, which the server serves at `/script.js`. A site
  adds one tag. Its settings are `data-` attributes, described in "Browser" in
  `docs/architecture.md`.
- **The module**, `@folkstats/web/browser`, for a site built with a
  bundler, and **the React component**, `@folkstats/web/react`, for the
  Next.js App Router.

Both are built from `src/tracker.ts`, so they send the same events for the
same page. A test runs one set of page flows through both and compares every
request (`src/module.test.ts`).

**Nothing is published yet.** Use the script tag or build the module
from this checkout.

The script exposes `window.folkstats`. Existing calls to
`window.moltedMetrics` reach the same tracker, with the same consent
decision and one automatic page view. Load the tag once. For calls
before it loads, use a single queue. A shared queue replays once.
With two separate nonempty queues, the tracker cannot tell which
calls came before a grant. With `data-require-consent`, it drops
queued actions from both queues and keeps sign-outs and consent
decisions. A grant allows the initial automatic page view and later
calls. Without that attribute, the legacy queue replays first.
In either case, a refusal in either queue overrides all queued grants
and drops queued actions from both queues. Sign-outs still apply.

For tested development examples, see the [script](../../docs/recipes/tag.md),
[single-page app](../../docs/recipes/spa.md) and
[App Router](../../docs/recipes/next.md) recipes. The last uses a narrow
POST handler for cookieless page views. The rewrite example below also
exercises checkout IDs and relies on a trusted proxy.

[Connect the existing consent tool](../../docs/recipes/consent.md).
Set the waiting option on first load, read the current purpose after
initialization and on restore, and stop on withdrawal. Unknown means
wait. A pending identify can go out with the current view on grant.
Check permission before supplying it. The SPA example's preference
storage belongs to the site, separate from the tracker.

## What it sends and stores

The same as the script. It sends the site key, the type, the name, the
properties, and the page address and the referrer, both cleaned. An identify
sends the site key, the user id, the proof and the traits, and nothing of the
page. The default tracker uses no visitor cookie, local storage, session
storage or IndexedDB. A browser test holds that for the module in a real
Next.js app, as for the script. With `requireConsent` analytics wait until
`consent(true)`, and with Global Privacy Control it sends nothing at all
unless `respectGpc` is `false`. Whether a site needs to ask for consent is the
site's decision, and nothing here makes that decision.

On an Extended site the owner can also opt into repeat visits by
cookie. Use `persistent: true` or the empty `data-persistent` attribute
only after configuring the site's identity mode and a same-origin HTTPS
proxy. The server alone issues the HttpOnly cookie. Withdrawal sends a
deletion request and stops further analytics. The site's own controls
must repeat their decision on every page, even when a cookie exists.
See [persistent identity](../../docs/persistent-identity.md) for the
proxy rules, shared-device risks and what happens if a request is lost.

## The module

```ts
import { init, track } from "@folkstats/web/browser";

init({ site: "mm_..." });
track("signup", { plan: "pro" });
```

| Function | Does |
|---|---|
| `init(options)` | Starts the tracker on this page. Once per page, and a second call does nothing |
| `track(name, properties?)` | Sends a custom event. A property that is not text, a number or a boolean is left out |
| `page(properties?)` | Sends one view of the current page, optionally with flat properties (`#389`) |
| `identify(userId, proof?, traits?)` | Links the session to a signed-in user with the proof the site's backend made (`#83`). It goes out after the page's first page view. `traits` (`#178`) is a flat object of strings, numbers and booleans, and each trait the server would refuse is left out (any other value, a key over 64 characters, a string over 200 or one the database cannot store, and any past the first 20), so the identify still goes. The server keeps only the keys in the site's `trait_keys`, drops a value that holds an email address unless the site's `traits_allow_email` is true, and stores them only when the proof checks. Traits run in the visitor's browser, so the visitor can write them, and a trait from the page never replaces a value the backend sent, so send anything that matters from the backend |
| `reset()` | Ends the visitor's session with the next event, such as on sign-out (`#79`) |
| `consent(granted)` | The visitor's decision (`#93`). Only `true` lets events out. It is not remembered, so call it on every page load |
| `ids()` | A promise of the visitor id and the session id of this page's open session, for checkout (`#54`). See below |

### Clicks on marked elements (`#567`)

Use the [plain HTML recipe](../../docs/recipes/tag.md#optional-click-events)
for a script tag, the plan declarations and the markup. With a bundler,
pass the same `track` you use for other events after calling `init`.

```ts
import { track } from "@folkstats/web/browser";
import { trackClicks } from "@folkstats/web/clicks";

const stop = trackClicks(track, ["partner_click", "guide_click"]);
// Call stop() on teardown or before replacing the list.
```

The first installation on a document owns the listener. Subsequent
calls do nothing and return a harmless cleanup function. The list is
copied at installation. An exact match on `data-folkstats-event` calls
`track(name)` once per browser click. The tracker handles consent,
GPC, exclusions, `beforeSend` and delivery. A click records intent.
For placement IDs, use the [explicit link handlers](#outbound-link-placements-391)
instead. Combining both on one link can double count.

### Stable page IDs (`#389`)

Give each public resource an opaque ID in your application. For example,
both `/profiles/fern` and `/profiles/fern-renamed` refer to `p_01`.
Call `page` once when the route has its data. Use manual mode so the
automatic tracker does not send a second view. The script tag still uses
`page()` without arguments.

```ts
import { init, page, track } from "@folkstats/web/browser";

init({ site: "mm_...", manual: true, requireConsent: true });
// Your consent tool supplies the decision with consent(true) or consent(false).
page({ page_id: "p_01" });
// When the visitor follows this link, pass the same ID explicitly.
track("outbound_click", { page_id: "p_01", link_id: "l_01", link_type: "primary" });
```

Properties apply to one call. Send strings, finite numbers or booleans.
Nested values are omitted. The 8192-byte event limit still applies.
Declare the same key separately for page views and each relevant custom
event. This fragment goes under `tracking_plan` in `metrics.config.json`.

```json
{
  "strict": true,
  "page_properties": {
    "page_id": { "type": "string", "description": "Stable public resource ID" }
  },
  "events": {
    "outbound_click": {
      "description": "Followed an outbound link",
      "properties": {
        "page_id": { "type": "string", "description": "Stable public resource ID" },
        "link_id": { "type": "string", "description": "Stable link placement ID" },
        "link_type": { "type": "string", "description": "Placement type" }
      }
    }
  }
}
```

Strict mode removes undeclared or mistyped properties. For the page's
history, send a body like this to `POST /v1/sites/{id}/query/totals` from
a trusted backend with read access.

```json
{
  "range": { "preset": "7d" },
  "metrics": ["pageviews", "visitors"],
  "filters": [
    { "dimension": "event_property", "property_key": "page_id", "operator": "eq", "value": "p_01" }
  ]
}
```

Visitors here include visitors with **any** matching event, even a custom
event alone. Visitor IDs normally change daily. The ID is public,
forgeable and unrelated to checkout `ids()`. Keep customer identifiers,
credentials and destination URLs out of properties. The backend must
verify who can read a resource's counts.

### Outbound link placements (`#391`)

The [Next example](example/app/%28resources%29/outbound-links.tsx) opts in
on two ordinary anchors to the same shop. It uses the event declaration
above, also in [the example config](example/metrics.config.json).
The app assigns each placement an opaque, permanent ID. Keep the ID when
the page moves or the link label or destination changes.

| Page | Primary link | Secondary link |
| --- | --- | --- |
| `p_01` (fern, also fern-renamed) | `l_01` | `l_02` |
| `p_02` (moss) | `l_03` | `l_04` |

The [application page report](../../docs/page-report.md) uses these IDs
to scope queries to each owner. Its link labels come from the application.

A click is one recorded `outbound_click` activation. The anchor handles
primary clicks (including a nested icon, Enter and opening a new tab) and
middle-button `auxclick`. Right clicks and context-menu choices are outside
this count. The handler never cancels navigation or waits for delivery.
Collection can miss clicks, including before hydration, when blocked or
when leaving a page. An activation cannot prove that the destination loaded.

Only the three declared properties are sent. Keep URLs, tokens, private
parameters, link text and titles out of them. The usual cleaned page URL
still accompanies the event. Internal links have no handler. A `preview`
query flag suppresses clicks, and `/profiles/preview` is excluded entirely.
The tracker applies consent and GPC. Remove the handlers to opt out.
The tracker installs no automatic link listener.

From a trusted backend, send this to `POST /v1/sites/{id}/query/breakdown`.
Filter by event name and page before grouping by placement.

```json
{
  "range": { "preset": "7d" },
  "metrics": ["events", "visitors"],
  "filters": [
    { "dimension": "event_name", "operator": "eq", "value": "outbound_click" },
    { "dimension": "event_property", "property_key": "page_id", "operator": "eq", "value": "p_01" }
  ],
  "dimension": "event_property",
  "property_key": "link_id"
}
```

A clicker is a distinct visitor ID with a matching event. Shared browsers
and networks can combine people, and daily rotation can count a returning
person again. For page totals send this to `POST /v1/sites/{id}/query/totals`.

```json
{
  "range": { "preset": "7d" },
  "metrics": ["events", "visitors"],
  "filters": [
    { "dimension": "event_name", "operator": "eq", "value": "outbound_click" },
    { "dimension": "event_property", "property_key": "page_id", "operator": "eq", "value": "p_01" }
  ]
}
```

If two visitors activate `l_01` three times and one of them also activates
`l_02` once, the page has four clicks and two clickers. Adding row visitor
counts would count that visitor twice.

### `ids()`

`ids()` gives a promise of `{ visitor_id, session_id, ref }` or `null`, so a
page can hand its ids to its own backend at checkout and the money posted
later can be attributed to the session those ids name (`#54`). See
`docs/checkout.md` for recipes. For signed-in customers, have the backend
send only the account id with the payment. Otherwise a paying customer on
a shared network could use another person's ids to link a recent session
to the paying account. The owner accepted this risk for live payments
with page ids and an account id (`#259`).

```ts
import { ids } from "@folkstats/web/browser";

const given = await ids(); // null when there are none, and checkout goes on
await fetch("/api/checkout", {
  method: "POST",
  headers: given ? { "mm-ids": given.ref } : {},
});
```

The script has the same call. Call it as `window.folkstats?.ids?.()`, so a
script an ad blocker stopped gives `undefined` and the checkout goes on. A
call queued before the script loaded gives nothing back.

- It asks the server with a `GET` to the endpoint, with the site key, and
  `consent=1` once the page gave consent. On a persistent site the proxy
  forwards the dedicated visitor cookie. The default omits cookies and the server
  finds the session from the request's address and user agent, as it does
  for each event, so the ids are the ones the next event from that address
  and user agent gets. People behind one address with one browser version
  share them. They are not secret and prove nothing. It sends no event and
  makes no session.
- `visitor_id` is 32 lower case hex characters and `session_id` a UUID in
  lower case, the form `POST /v1/revenue` takes. `ref` is both in one value,
  `mm1_<visitor id>_<session id>`, made only of letters, digits, dash and
  underscore, which a Payment Link keeps as `client_reference_id`.
- It gives `null` at once, and asks nothing, when consent is required and not
  given, when the browser sends Global Privacy Control, and on an excluded
  path. It gives `null` when the server has no open session, when the
  answer is not ids in that form, and on any failure. It never rejects.
- It waits for this page's page view, as `identify` does, so in manual mode it
  waits for `page()`, and while the page is prerendering it waits for it to
  be shown. An answer with no ids is asked once more after half a second,
  because the page view may reach the server after the question.
- It always settles, with `null` at the latest 1.5 seconds after the call,
  also when the page view never comes, when the server never answers, and in
  the module when `init` never runs. A checkout never waits on analytics.
- Every call shares the question in flight, so calling it on each render
  costs one request. An answer with ids is kept until the next page view, a
  change of consent or `reset()`. A null is not kept. The next call asks
  again, at most once in five seconds after the null, so a slow moment on
  mount does not leave checkout without ids, and a page that calls it in a
  loop with no session asks less often than an address's bucket refills.
- In the module, a call before `init` waits for `init`, a failed `init`
  answers it with `null`, and on a server it gives `null`.
- It stores nothing on the device. A browser test holds that, as for events.

**The options of `init`** are the script's attributes under other names.
Each pairs with a setting of the site on the server, in `metrics.config.json`
(`#82`), and both sides need the same answer.

| Option | Script attribute | Site setting | Meaning |
|---|---|---|---|
| `site` | `data-site` | the site's key | Required. Without a non-empty text the module does nothing |
| `endpoint` | `data-endpoint` | | Where events go. A relative address is resolved against the page's origin. The default is `/api/event` on the page's own origin, which the proxy below serves. The script's default is the origin it was loaded from |
| `manual` | `data-manual` | | `true` means no automatic page view |
| `exclude` | `data-exclude` | `exclude_paths` | Paths where nothing is sent, each exact (`/thanks`) or ending in `/*` |
| `params` | `data-params` | `allowed_params` | Extra query parameter names to send |
| `requireConsent` | `data-require-consent` | `require_consent` | `true` waits to collect until `consent(true)` |
| `persistent` | `data-persistent` | `identity_mode` | `true` in the module or an empty tag attribute opts into same-origin HTTPS cookie transport for an Extended site with `identity_mode` set to `persistent` |
| `respectGpc` | `data-respect-gpc="false"` | `respect_gpc` | `false` sends even when the browser sends Global Privacy Control |
| `marker` | `data-marker` | `traffic.rules` | Sent with every page view, custom event and identify and with the question of `ids()` (`#114`). An internal rule of the site with this `marker` counts those events as the site's own traffic and stores none of them, an identify links nothing and `ids()` gets null. It marks pages, not people. Every visitor of a page whose tag carries it sends it, so put it only on pages the team loads, such as the end-to-end tests. A staging build is checked against the production site's host names first, so it works only when the staging host is on that list, and then a staging page without the marker counts as production. A marker shipped to production by an environment mix-up hides the whole site, for good. It is public. Since `#255` a `bot` rule can instead label the whole shared session, including previous visits in it. Browser input never selects a person, agent or crawler. Never copy this value into backend server events. It travels in the query string of the `ids()` question, so a proxy's access log shows it. On a site whose server reports page requests, the backend must pass the same marker on with its report (the Node SDK's `marker` option), or the report, which usually arrives first, is stored as a visit |
| `beforeSend` | | | See below. The module only |

An option of the wrong type is ignored, as if it were not given.

**Calls made before `init`** are kept in memory and replayed when `init`
runs by the same rules as the script's queue. A `reset` and the last
`consent` apply to the first page view, and the rest replay in order, an
event before the first `consent(true)` dropped. At most 100 `track` and
`page` calls are kept, and the ones after that are dropped. A `consent`, a
`reset` and an `identify` are always kept, so a withdrawal of consent, a
sign-out or a sign-in made before `init` is never lost. This matters in
React, where a child's effect runs before its parent's.

**On a server** (no `window` or no `document`) every function does nothing,
keeps nothing and throws nothing. A call made while rendering on the server is
not kept for the browser. The module installs no global.

**It never throws into the page.** Every function catches what goes wrong
inside it, with no `fetch`, with a `sendBeacon` that throws, with history
methods that cannot be replaced and on a frozen `window`.

**Automation signs (`#112`).** Only when the first event of a page load can
leave, after consent and `beforeSend`, the tracker checks whether the browser
reports automation and whether the user agent names HeadlessChrome. It sends
only the names of positive signs in `automation`. No fingerprinting or device
attributes. The signs never change which visits count.

### `beforeSend`

A function that sees each page view and custom event after cleaning, as the
object that would be sent (`site`, `type`, `url`, and when there are
`name`, `referrer`, `properties` and `click_id`). It returns the event, a
changed copy, or `null` or `undefined` to drop it. It may rewrite what the
event holds and drop the event. It may not add a field the event did not
have, and what it returns is cleaned again.

```ts
init({
  site: "mm_...",
  beforeSend: (event) =>
    event.url.includes("/internal/")
      ? null
      : { ...event, url: event.url.replace(/\/users\/\d+/, "/users/:id") },
});
```

- A field the event did not have is not taken from what it returns. A
  `referrer` is taken only when the event had one, `properties` only when
  the event had them, and `click_id` only when the event had it. On a
  manual page view the hook can edit or remove only keys offered after
  cleaning. It cannot add `page_id` to a view that offered only `plan`.
- What it returns is cleaned again. The address and the referrer may be
  rewritten, another host included, and are cleaned like the page's own. A
  query string or a fragment it puts back is cleaned away, a referrer that
  cannot be cleaned is dropped, and properties that are not text, numbers or
  booleans are left out.
- The site and the type stay as the module set them. An event whose address
  is not an `http` or `https` address, or is on an excluded path, is dropped.
- A throw, a promise, or anything that is not an object drops that one event,
  and the next event is handled as usual. A promise is never awaited.
- It does not see an `identify`, and the marks `reset: true` and
  `consent: true` are added after it. A dropped page view uses up nothing. The
  reset mark waits for the next event and a held identify keeps waiting.

The script has no `beforeSend`. Its code is not in the served file, so the
script's size budget does not pay for it.

## The React component

`Folkstats` and `FolkstatsProps` are the component and its props.
The older names `MoltedMetrics` and `MoltedMetricsProps` remain aliases.

```tsx
// app/layout.tsx
import { Folkstats } from "@folkstats/web/react";

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>
        <Folkstats site="mm_..." exclude={["/admin/*"]} />
        {children}
      </body>
    </html>
  );
}
```

`Folkstats` takes the options of `init` as props, starts the tracker once
in an effect and renders nothing. Its file starts with `"use client"`. It
needs nothing from Next.js. In automatic mode the tracker sends a page view on
load and when the path changes through the History API or the back button,
and not when only the search parameters or the fragment change. That the App
Router moves this way was shown on Next.js 16.5.0 by the browser flow of
`e2e/next-app.spec.mjs` on 2026-12-10, and is not read from its docs. Later
changes of its props change nothing.

`track`, `identify` (with its traits), `consent` and the rest are imported
from `@folkstats/web/browser` anywhere in the app, in client code. The
component takes no user and no traits. The
component imports that same module and has no copy of its own, so they reach
the tracker it started.

It is an assumption, not checked in a test or a doc here, that a layout
that is a server component cannot pass a function such as `beforeSend` to a
client component. A site that wants `beforeSend` can render `Folkstats`
from a small client component of its own, which works either way.

**Peer dependency.** `react`, optional, `>=19`. Only `@folkstats/web/react`
imports it, so a site that uses only the module never loads React. Tested with
React 19.3.1 and Next.js 16.5.0, the versions this repository locks. The npm
registry's latest were `next` 16.5.1 and `react` 19.3.1 (checked with
`npm view`, 2026-12-10). Older versions in the range are an assumption, not
tested.

### Page properties with the App Router

Use a persistent layout with `<Folkstats site="mm_..." manual
requireConsent />` and one client component like this one. Supply the
same pathname as `location.pathname` and the properties for that render.
The [working example](example/app/%28resources%29/profile-view.tsx)
maps paths to IDs and includes the consent controls. Its proxy skips
`/profiles` entirely so a server page report cannot bypass consent.

```tsx
"use client";
import { PageView } from "@folkstats/web/react";
import { usePathname } from "next/navigation";

export function ProfileView() {
  const path = usePathname();
  const id = new Map([
    ["/profiles/fern", "p_01"],
    ["/profiles/fern-renamed", "p_01"],
    ["/profiles/moss", "p_02"]
  ]).get(path);
  return <PageView path={path} properties={id ? { page_id: id } : undefined} />;
}
```

Keep the component mounted across routes. A new pathname sends once,
including back and forward. Query, fragment and props-only changes do
not send another view. If data loads asynchronously, wait until the ID
belongs to that pathname. While waiting for consent or prerender
activation, only the current view can be sent. A custom event sent
without the required consent is dropped. Use `exclude` for private paths.
The example excludes `/profiles/preview`. The automatic component and
ordinary `page()` remain available without resource IDs.

## The first-party proxy with Next.js rewrites

**For a site with persistent identity, use a filtering proxy.** The
simple rewrite below does not isolate a site's other cookies or
credentials. The [proxy rules](../../docs/persistent-identity.md#proxy-rules)
apply before forwarding requests.

A site can serve the script and the event endpoint from its own origin, so
the page asks no other host. This goes in `next.config.mjs`, with the address
of the metrics server.

```js
const metrics = "https://stats.example.com";

export default {
  async rewrites() {
    return [
      { source: "/script.js", destination: `${metrics}/script.js` },
      { source: "/api/event", destination: `${metrics}/api/event` },
    ];
  },
};
```

The module's default endpoint is then right as it is, and a script tag of
`<script src="/script.js" data-site="mm_...">` sends to `/api/event` on the
site's own origin. `ids()` asks the same path with a `GET`, which the same
rewrite forwards, so it needs no line of its own. Next.js 16.5.0 writes the rewrites, with their
addresses, into `.next/routes-manifest.json` when it builds (seen in the
example app's build on 2026-12-10), so build with the metrics server's
address in place. Whether `next start` reads the config again was not
checked.

**What `ids()` needs of the proxy** (`#54`). The server answers the question
for a page on the site's own origin only when these hold, and answers
`{ "ids": null }` or 403 otherwise. Each refusal is counted as a drop reason
(`folkstats drops`). A refusal of the server's own setup below, the
`Host`, a forwarded host and a proxy the server does not trust, is
`ids_setup_refused`, and one from a page elsewhere, an `Origin` off the
site's list, is `ids_origin_refused` (`#268`). The `ids` check of `doctor`
warns for a site with 5 or more `ids_setup_refused` in the last two UTC
days. It counts refusals only, because the server counts no answered
question, so it cannot say what share was refused.

- The proxy reaches the server by a name the server takes, the one in
  `METRICS_PUBLIC_URL`, a loopback name or the compose service name, because
  `GET /api/event` checks the `Host` as `/v1` does. A Next.js external
  rewrite sends the destination's host (checked 2026-12-10 in the source of
  Next.js 16.5.0, `proxy-request.js`, which sets `changeOrigin`), so make the
  destination the server's public address.
- The proxy's address, as the server sees it, is in
  `METRICS_TRUSTED_PROXIES`, as the client address already needs below.
- The server's immediate peer is in `METRICS_TRUSTED_PROXIES` and sends
  `X-Forwarded-Host` with the one host the browser asked for, in place of any
  the browser sent, and that host is on the site's host name list. A request
  from a trusted proxy with no `X-Forwarded-Host` and no `Origin` gets null.
  The same source of Next.js sets `x-forwarded-host` from the `Host` of the
  request it received, and `e2e/next-app.spec.mjs` shows it arrives and
  replaces one the visitor wrote.
- So whatever stands in front of Next.js must pass the browser's `Host` on.
  nginx does not by default. Its default is `proxy_set_header Host
  $proxy_host;`, the name and port of the upstream in `proxy_pass` (checked
  2026-12-10 at
  https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_set_header),
  so add `proxy_set_header Host $host;`, as the safe setup below does.
  Otherwise Next.js forwards the upstream's name and every question is
  refused.
- And whatever stands between Next.js and the metrics server, such as a TLS
  proxy in front of the server, must pass the incoming `X-Forwarded-Host`
  through unchanged and be in `METRICS_TRUSTED_PROXIES` itself. nginx passes
  request headers on by default (`proxy_pass_request_headers on`, same page,
  checked 2026-12-10), so do not set `X-Forwarded-Host` there. Caddy's
  `reverse_proxy` sets `X-Forwarded-Host` itself and ignores the incoming one
  unless the sender is in its `trusted_proxies` (checked 2026-12-10 at
  https://caddyserver.com/docs/caddyfile/directives/reverse_proxy, not run
  here), so list the Next.js server there. Neither proxy was run in a test
  here. The server's side of each rule is tested in
  `apps/server/src/ids-route.test.ts`.

Nothing between the browser and the server may cache a `GET` of
`/api/event`. The answer is `private, no-store` and differs for each visitor
while the address does not, so a CDN rule that overrides the server's
headers would serve one visitor's ids to everyone. Trusting the addresses of
a shared hosting platform in `METRICS_TRUSTED_PROXIES` lets the platform's
other customers send a forwarded host of your site and ask for ids (`#215`).

### The client address through the proxy

The visitor id is computed from the client's address, and behind a proxy the
metrics server sees the proxy's address. What the server reads is described
in "The client address" in `docs/architecture.md` (`#37`). In short, it reads
`X-Forwarded-For` only when the request comes from an address listed in
`METRICS_TRUSTED_PROXIES`, and then takes the right-most entry that is not
itself on that list. No other header is read for the address.

**What a Next.js rewrite forwards.** Checked 2026-12-10 in the source of
Next.js 16.5.0 (`next/dist/server/lib/router-utils/proxy-request.js`) and by
`e2e/next-app.spec.mjs` against `next start` on loopback, an external rewrite
passes the request's headers on as they came, user agent and
`X-Forwarded-For` included, and adds `x-forwarded-host`. It adds no
`X-Forwarded-For` of its own. That leaves three cases.

- **Without the setting**, every visitor arrives from the Next.js server's
  address and collapses into a few visitor ids. It also changes the ingest
  limits (`#66`, `apps/server/src/ingest-limits.ts`). If the Next.js server
  reaches the metrics server from a globally routable address, every visitor
  of the site shares one address bucket for events (600 a minute with a
  burst of 300 by default, `address_events_per_minute` and
  `address_event_burst`) and one for browser identifies (30 a minute with a
  burst of 10, fixed). A busy site then loses events, counted as
  `address_rate`, and proven identifies, counted as
  `identify_address_rate`. From a private, loopback or other shared address
  there is no address bucket at all, and only the site's own limits apply
  (6000 events a minute with a burst of 3000 by default, and 600 identifies
  a minute with a burst of 200). The one-address warning (`#37`) may show the
  collapse, but it looks at the last 200 events of the whole install, so one
  proxied site beside busier sites may never raise it. Read it with the
  [`one_address` check](../../docs/doctor.md) of `doctor` (`#85`).
- **With the Next.js server listed and nothing in front of it**, the
  `X-Forwarded-For` the server reads is whatever the visitor wrote, so a
  visitor chooses their own address. Never do this with a `next start` that
  the internet reaches directly.
- **The safe setup** puts a reverse proxy in front of Next.js that appends
  the address it saw to `X-Forwarded-For` and passes the browser's `Host` on
  (in nginx, `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`
  and `proxy_set_header Host $host;`, the second for `ids()`, above), and
  makes Next.js reachable only through it. Then list the Next.js server's
  address, as the metrics server sees it, in `METRICS_TRUSTED_PROXIES`. The
  right-most entry is the address that proxy appended. If more trusted hops
  stand between Next.js and the metrics server, list each of them too.

**On a hosting platform** that runs Next.js, what the platform puts in
`X-Forwarded-For` and from which address its rewrite reaches the metrics
server has not been checked. It is an assumption that it is safe, and it
needs a test on the platform before a site relies on it (`#215`).

The user agent passes through the rewrite unchanged, and so does `Sec-GPC`,
which the server reads for Global Privacy Control. The same test checks both.

## Build and tests

`pnpm --filter @folkstats/web build` runs `tsc` for the server's entry and
for the type declarations, then `build-script.mjs`, which bundles with the
pinned `rolldown` and minifies the served script. `pnpm test` in the package
builds first. `src/size.test.ts` holds the served script to 3 KB gzipped.
`pnpm test:e2e e2e/next-app.spec.mjs` builds and starts the example app in
`example/` against a loopback stand-in for the metrics server, and needs no
Docker.
