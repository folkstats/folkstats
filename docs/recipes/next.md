# Next.js App Router with a first-party collector

[Map the site's existing choices](consent.md) before installing.
Match only an authorized purpose. The buttons here exercise callbacks
for one document. Re-read the current choice on initialization and
restore, and listen for changes and withdrawal.

Use the [local setup and checks](../../examples/recipes/README.md)
and [working example](../../packages/web/recipe/). This recipe uses the
built workspace packages. Only the React entry needs React, an optional
peer at version 19 or later. The component has no Next.js peer dependency.
The example runs Next.js 16.5.0 and React 19.3.1, the
[development versions](../../packages/web/package.json) checked on
2026-12-13.

## Start the tracker once

Render [the component](../../packages/web/recipe/app/layout.tsx) in a
persistent root layout. Use the site's public key. Keep API keys in the
server environment.

```tsx
import { Folkstats } from "@folkstats/web/react";

<Folkstats site={publicSiteKey}
  requireConsent exclude={["/private/*", "/text"]} />
```

The [client component](../../packages/web/recipe/app/choices.tsx)
imports `consent` from `@folkstats/web/browser`. Call
`consent(true)` on permission and `consent(false)` on withdrawal.
Connect the site's consent tool on each load and restore. Leave
`privacy.require_consent` and `privacy.respect_gpc` true. The module
respects GPC by default. Keep `/private/*` in
`site.settings.excluded_paths`. Only the browser skips `/text` so
the optional server report can count that page once.

## Set a fresh policy on each document

Next.js 16 calls middleware [Proxy](https://nextjs.org/docs/app/api-reference/file-conventions/proxy).
The [example proxy](../../packages/web/recipe/proxy.ts) makes a fresh
base64 nonce from 18 random bytes for each request. It gives the same
policy to Next on the request and to the browser on the response. The
root layout uses dynamic rendering. Do not cache HTML across requests.
See [Next.js and CSP](https://nextjs.org/docs/app/guides/content-security-policy).
Both references were checked on 2026-12-13.

```http
Content-Security-Policy: default-src 'none'; script-src 'self' 'nonce-{{nonce}}'; connect-src 'self'; img-src 'self'; style-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
Referrer-Policy: same-origin
```

The browser loads the module locally and posts to its own origin.
No tracker domain belongs in these directives. The nonce lets Next's
inline bootstrap run. Test a production build on loopback.

## Forward only the event POST

Use the [route handler](../../packages/web/recipe/app/api/event/route.ts)
at `app/api/event/route.ts`. Set these server environment values.

- `MM_EXAMPLE_ORIGIN` is the application's exact public origin,
  including the scheme and no trailing slash.
- `MM_EXAMPLE_METRICS_URL` is the trusted collector origin. Use HTTPS
  outside loopback.
- `MM_EXAMPLE_SITE` is the public site key from `sites show`.

The handler accepts the configured Origin, checks GPC and requires a
bounded Content-Length up to 8192 bytes. Requests without that header
are refused. It posts to one fixed upstream path, follows no redirects
and returns just the status. Do not forward cookies, authorization,
referrers, caller-supplied forwarding chains or the upstream response
headers. This cookieless example has no checkout ID or persistent
cookie support. Disable logging of addresses, headers, URLs and bodies
at every hop.

Put a trusted front proxy before Next. Block direct requests to Next.
Have the front replace `X-Real-IP` with the actual client address and
strip any supplied `X-Site-Analytics` before making its own consent
decision. The route builds one `X-Forwarded-For` value from that address.
Missing, malformed or multiple addresses stop both collection paths.
Both paths also refuse any Sec-GPC header, including duplicates.
Only list the actual trusted upstreams in `METRICS_TRUSTED_PROXIES`.
Otherwise a visitor could choose an address or many visitors could look
like one. See [the address rules](../../packages/web/README.md#the-client-address-through-the-proxy).

## Optionally report a request with no JavaScript

Leave `MM_EXAMPLE_INGEST_KEY` unset to disable this path. To enable it,
use a site-restricted key with only `ingest`. The key stays in the server
environment. The front must supply `X-Site-Analytics: yes` **only** when
the site's own record confirms current permission. The browser button
alone establishes no such record. If the front cannot meet this
requirement, leave reporting off.

The example reports only GET requests to the public `/text` path.
It skips RSC requests, GPC, missing permission and missing addresses.
The Node SDK skips prefetches. The server calls `pageRequest` after the
response, using the fixed public URL with no query or referrer. Review
the allowlist before adding any paths. Never report private paths.

Check the network and dashboard after a consented route change from
`/start` through `/private/area` to `/finish`. Only the two public
views should appear. Then load `/text` with JavaScript disabled and
verified server consent. Expect one server pageview and no browser
POST. Run doctor to check browser coverage independently.

To embed reports follow [the application guide](../page-report.md) and
the [Next example with page and link IDs](../../packages/web/example/app/(resources)/).
The application checks ownership and runs fixed queries with a
site-restricted read key on its backend. Keep the report key separate
from the ingest key.
