# Plain HTML with a deferred script

[Map the site's existing choices](consent.md) before installing.
Match only an authorized purpose. The buttons here exercise callbacks
for one document. Re-read the current choice on initialization and
restore, and listen for changes and withdrawal.

Start with the [local site and verification steps](../../examples/recipes/README.md).
Use [index.html](../../examples/recipes/tag/index.html) and
[app.js](../../examples/recipes/tag/app.js). Replace `{{site}}` with the
public site key and `{{collector}}` with the trusted Folkstats origin,
including the scheme and no trailing slash. Use only constants you
control. Never substitute visitor text.

Put both tags in the head in this order.

```html
<script defer referrerpolicy="no-referrer" src="{{collector}}/script.js"
  data-site="{{site}}" data-require-consent data-exclude="/private/*"></script>
<script defer src="/app.js"></script>
```

Serve the second file locally. Its allow button calls
`window.folkstats?.consent(true)`. Decline and withdrawal call
`window.folkstats?.consent(false)`. Use the same calls from the
site's consent tool after the script loads. The optional lookup keeps a
blocked tracker from breaking the page.

Use this [response header policy](../../examples/recipes/tag/csp.txt),
merging the required sources into your existing policy.

```http
Content-Security-Policy: default-src 'none'; script-src 'self' {{collector}}; connect-src {{collector}}; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
Referrer-Policy: no-referrer
```

The tracker download contacts the collector before consent. If that
contact must wait, load both scripts only after permission. Keep the
collector on a trusted origin, with unrelated cookies and access logs
disabled. Use a separate public tracker origin if needed. The second
script avoids inline JavaScript.

Match the sample's `privacy.require_consent: true`, `privacy.respect_gpc: true`
and `site.settings.excluded_paths: ["/private/*"]`. The tag respects GPC
by default. Check a full load and a History API change to
`/private/area`. Neither should send an event even after a grant.
Return to a public page and check its view on the dashboard. Use doctor
to check recent activity for that host name.

## Optional click events

Use this for **intent**. An outbound click cannot prove the other page
loaded. A download click cannot prove a file was saved. For completed
actions such as signup, keep calling `track` from the success handler.

Choose fixed public names with the site owner. Merge these declarations
into `tracking_plan.events` in the site's `metrics.config.json`, keeping
its other events. Follow the [plan and approval steps](../../AGENTS.md#plan-the-application-change).
Strict mode drops undeclared events. The helper uses a separate, explicit
list in the app and never fetches the plan.

```json
{
  "partner_click": { "description": "Clicked the partner link" },
  "guide_click": { "description": "Requested the public guide" }
}
```

Keep the tracker and consent callbacks above. Build the web package
with `pnpm --filter @folkstats/web build` from the Folkstats checkout.
Serve `packages/web/dist/clicks.js` from your site at `/clicks.js`
as JavaScript. Only sites that opt in need this file. Add this third
tag after the two deferred scripts in the head.

```html
<script type="module" src="/click-events.js"></script>
```

Serve this second module locally at `/click-events.js`. If you delay
the tracker download, install the listener after the tracker initializes.

```js
import { trackClicks } from "/clicks.js";

const track = window.folkstats?.track;
if (track) trackClicks(track, ["partner_click", "guide_click"]);
```

Mark just the links or buttons you own. Never build names from visitor
input, destinations or labels. Remove the attribute to stop counting
that control. Avoid marking a whole form or section.

```html
<a href="https://partner.example/" data-folkstats-event="partner_click">
  <span>Visit partner</span>
</a>
<a href="/guide.pdf" download data-folkstats-event="guide_click">
  Download the guide
</a>
```

A single listener watches for browser-generated `click` events, including
keyboard activation and elements added later. The closest marked element
wins. An empty or unknown name there suppresses the event even inside
another marked element. Only the exact name goes to `track`. There are
no click properties, destination checks or extra requests for delivery.
The usual cleaned source page and referrer still apply. The listener
runs before normal link handling, so a canceled action can count.
Scripted `.click()`, middle clicks and context-menu choices are outside
this count. Delivery can fail as a visitor leaves.

Test on loopback with a second local origin and a sample file. Check
that consent, withdrawal, GPC and excluded paths work as for other events.
After a grant, click the nested text and press Enter on the download.
Check one custom event per activation at `/api/event`, with no link text,
file name or destination in either body. Confirm the counts in Events
or with `folkstats query events SLUG --range 7d --json`. A 202 alone
cannot confirm storage. Check the traffic filter for automated browsers.
