# A first-party visitor cookie for an Extended site

The default identity mode is `cookieless`. Leave it that way unless the
owner wants to join visits on the same browser across days and approves
the storage and account links. A shared computer can mix people's visits.
An identify with a valid proof can bring earlier sessions on the same
cookie into an account's history. A cleared cookie, another browser or
another device can split one person's visits. A cookie never proves who
someone is.

## Before the first page view

1. Have the owner choose Extended analytics and decide the purpose,
   lifetime, consent controls and handling of Global Privacy Control
   (GPC). Privacy sites refuse persistent identity. Switching identity
   mode is separate from choosing the site's analytics mode.
2. Follow the [site settings](../AGENTS.md) to set
   `site.settings.identity_mode` to `persistent`. Set
   `site.settings.cookie_lifetime` to a whole number of days from
   `P1D` to `P365D` or calendar months from `P1M` to `P13M`.
   The default and maximum are 13 calendar months. Month arithmetic uses
   UTC and clamps to the last valid day. Returning does not renew the
   server deadline. Browsers and users can remove the cookie sooner.
3. Put the [filtering proxy](#proxy-rules) on the publisher's HTTPS
   origin. Configure the site's consent tool before loading the tracker.
   With `privacy.require_consent` true, use the matching waiting option
   below. The server alone cannot stop a misconfigured page sending data.
4. Opt in on the page too. Choose one of the following loading methods.
   The script takes an empty attribute. In the module, use the boolean
   `true`. Neither option changes the site's settings.

```html
<script src="/script.js" data-site="mm_..." data-persistent
        data-endpoint="/api/event" data-require-consent></script>
```

```ts
import { init, consent, reset } from "@folkstats/web/browser";

init({ site: "mm_...", persistent: true, requireConsent: true });
// Wire these callbacks to the site's own controls.
const onGrant = () => consent(true);
const onWithdrawal = () => consent(false);
const onSignOut = () => reset();
```

On a page using the tag, call `window.folkstats.consent(true)`,
`window.folkstats.consent(false)` or `window.folkstats.reset()`.
Restore the person's decision from the site's consent tool on each page
and on return from the back-forward cache. An unknown choice keeps the
waiting tracker silent. It remembers the pending page and last identify
in memory and drops earlier custom events. The cookie holds no choice.
A grant sends the page before the identify.

With no waiting option the page can send events immediately. A site
that explicitly allows collection before a choice can issue a cookie
on an accepted event. If the site has left the choice unset, only a grant
can start browser storage. A random in-memory page nonce associates a
later grant with the provisional session for that page. It never names
an earlier visitor on a shared network. A lost or expired provisional
session can leave the visit separate. Never pass a nonce or cookie in
a URL, a checkout reference or a customer record.

Withdrawal stops further events and asks the endpoint to retire and
expire the cookie. The deletion request carries the site, page nonce and
withdrawal decision, without a page address or event properties in the
body. The first new event after a grant also asks the server to ignore
any remaining old cookie. Deletion can be needed even on the first refusal of this page if an
earlier page issued a cookie. A later grant starts afresh. Call reset on
sign-out to start a new identity before tracking another person. Neither
action deletes earlier events, reverses account links or manages optional
backend tracking. Gate those operations separately.

## Proxy rules

- Use the exact same HTTPS scheme, host and port as the publisher.
  Forward only the intended collector routes. Never proxy dashboard or
  management routes. Plain HTTP, including localhost, a cross-origin
  endpoint or a browser without `crypto.randomUUID` uses the ordinary
  tracker without requesting a persistent identity.
- On `POST /api/event` and `GET /api/event`, forward only the cookie named
  `__Host-mm_<site key>` for this hostname. Preserve the entire site key,
  including its `mm_` prefix. Refuse ambiguous duplicates. Strip unrelated
  cookies and authorization headers before forwarding. Do not send the
  publisher's credentials to the script server. A simple rewrite that
  forwards all headers is insufficient.
- Preserve the browser's real `Origin`, `Sec-Fetch-Site`, `Sec-GPC` and
  user agent. Do not invent proof of a first-party request. Overwrite
  any client-supplied forwarding headers with the trusted proxy's own
  values. A same-origin `GET` without `Origin` needs the trusted
  `X-Forwarded-Host` setup in the
  [proxy guide](../packages/web/README.md#the-first-party-proxy-with-nextjs-rewrites).
  Pass through an accepted server's matching `Set-Cookie` only. Keep
  `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, no `Domain` and the
  server's `Max-Age`, including zero. Disable caching for this route.
- The host-bound cookie can accompany **any request to that host**.
  Remove it before forwarding to unrelated upstreams. Keep request and
  response headers, paths with query strings and bodies out of logs,
  traces and error reports. The tracker cannot read the cookie value
  from JavaScript.
- A respected GPC signal suppresses tracker requests, including deletion.
  Have the publisher's HTTPS server expire the cookie on the page
  response when GPC applies, when consent is withdrawn and when the
  operator disables persistent identity. Use the same cookie name and
  attributes with an empty value and `Max-Age=0`. Keep that rule on
  later pages while storage is refused. Also strip the cookie before
  forwarding requests and suppress new cookie issuance. A blocked or
  interrupted deletion request, a different open tab or a page that never
  loads the tracker can leave an older cookie on the device. Changing the
  server setting invalidates the previous generation without reaching
  every browser.

## Browser behavior and measurements

Checked on 2026-12-13 UTC against MDN's
[Set-Cookie](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie),
[request credentials](https://developer.mozilla.org/en-US/docs/Web/API/Request/credentials),
[randomUUID](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID)
and [request cancellation](https://developer.mozilla.org/en-US/docs/Web/API/AbortController/abort),
and the [Beacon processing model](https://www.w3.org/TR/beacon/).
The host prefix requires HTTPS, root path and no domain attribute.
HttpOnly keeps script from reading the cookie. SameSite is explicitly
Lax to limit cross-site sending. The tracker requires HTTPS even where
a browser would give localhost special treatment.

The ordinary tracker tries a beacon first. Browsers can include credentials
with a beacon, so the proxy rules matter even when the script never reads
a cookie. Persistent collection instead uses same-origin fetch, refuses
redirects and waits for each POST before sending the next one or asking
for checkout IDs. Reset and withdrawal abort pending requests before
deletion. An event interrupted by navigation can be lost. In the Chromium
fixture, enabling keepalive let a delayed response restore a cookie
after withdrawal. Removing keepalive kept the cookie absent across six
consecutive runs. This test covers a single document and browser.

Measured with Node 26.14.0, the repository's script minifier and default
`gzipSync`. The previous script measured 2,664 bytes. The browser-managed
header version measured 2,979 bytes against a 3,072-byte ceiling. A
temporary comparison build measured 3,178 bytes. It read the named cookie
from `document.cookie`, sent its value in a request header and wrote a
validated value and lifetime from response headers. That was a size
estimate only. It required script access to the identifier and a different
server protocol. The shipped tracker uses HttpOnly and the browser's
Cookie and Set-Cookie headers.

The browser fixtures use only loopback pages and synthetic data.
`e2e/persistent.spec.mjs` exercises both loading methods, GPC, exclusion
of insecure or cross-origin persistence, queued decisions and delayed
responses. `e2e/persistent-timeline.spec.mjs` checks a reload against the
real collector and the dashboard. The server integration fixture
`apps/server/src/persistence.itest.ts` controls time for multi-day visits
and expiry. Browser clocks alone cannot prove that the server applies
its deadline. These checks cover no production proxy or consent tool.
