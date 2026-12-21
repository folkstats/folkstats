# A single-page app with the History API

Use the [local setup and checks](../../examples/recipes/README.md).
The [page](../../examples/recipes/spa/index.html) sets the site's public
key and collector endpoint using deployment constants. The
[module](../../examples/recipes/spa/app.js) imports the built
`packages/web/dist/browser.js` served at `/browser.js`. In a workspace
using the built web package you can import the same module directly.

```js
import { consent, init } from "@folkstats/web/browser";

init({
  site: publicSiteKey,
  endpoint: collectorOrigin + "/api/event",
  requireConsent: true,
  exclude: ["/private/*"]
});

// Import connectConsent from the local example and pass your own tool.
connectConsent(sitePreferences, consent);
```

Follow [the consent adapter and backend checks](consent.md). Serve
`consent.js` beside `app.js`. This sample's controls keep the choice
for the tab, and the tracker stores no identifier. Start the tracker once. Keep the consent controls outside route changes
and reconnect the site's consent tool on load and restore. Match the
sample config's `privacy.require_consent`, `privacy.respect_gpc` and
`site.settings.excluded_paths`. GPC is respected by default.

Follow [the synthetic consent exercise](../doctor.md#verify-the-consent-example)
to check attempted sends, accepted events and the backend separately.
That test also permits a GET to the collector for `ids()` after the grant.

Use the [policy](../../examples/recipes/spa/csp.txt) on the HTML response.
Replace `{{collector}}` with the trusted origin, including its scheme and
no trailing slash. The bundle stays local. The sample sends event POSTs.
The exercise also makes an IDs GET. Keep unrelated credentials and access logs off that
origin.

```http
Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src {{collector}}; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
Referrer-Policy: no-referrer
```

The module observes path changes through `pushState`, `replaceState`
and browser history. Register no extra pageview callback. A change to
only the query or fragment sends no view. Open `/start`, grant consent,
navigate to `/private/area`, then `/finish`. Expect one event for each
public path and none in between. Check the stored pages and run doctor.
For a router that uses only fragments, see
[manual page views](../../packages/web/README.md).
