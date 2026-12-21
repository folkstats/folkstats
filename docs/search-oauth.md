# Connect Search Console with Google OAuth

## Self-hosted today

Choose this option if the Folkstats owner already has access to a suitable
property in Google Search Console. Sign in with that Google account. You
can skip adding a user to the property and downloading a service account
key. The installation operator sets up a Google web client once. All
requests go directly between the browser, your own server and Google.

**Choose the account carefully.** Read-only permission can cover **all
Search Console properties accessible to that Google account**. Your
server receives the list, filters it locally and shows matching choices
to the signed-in owner. Folkstats uses only the approved property for
reports. Anyone who obtains a usable grant could reach more. Choose a
dedicated account with limited access where possible. If you prefer
a separate identity with Restricted access to one property, use the
[service account instructions](search-console.md) instead. Both methods
work without a hosted Molted account. Analytics also works with both off.

## Set up the server once

1. **Check the address.** Use the exact origin in `METRICS_PUBLIC_URL`
   to sign in to Folkstats. Use HTTPS with a domain you control. The
   callback runs on the Folkstats server, **not the site being measured**.
   For example, an install at `https://metrics.example.org` uses
   `https://metrics.example.org/v1/search-console/oauth/callback`.
   Forward the public `Host`, path and query unchanged. The callback
   checks the configured host and port. A loopback alias or an internal
   Compose service name cannot substitute for the configured address.
   If a return takes you to the home page, verify the proxy and start
   again from the exact installation address. Exclude query
   strings, headers and bodies from proxy, trace and error logs before
   testing. The browser passes a short-lived code and state in the
   callback URL. Keep that URL, browser history and network captures private.
2. **Prepare Google Cloud.** Use a dedicated project for this installation.
   Enable the [Google Search Console API](https://console.cloud.google.com/apis/library/searchconsole.googleapis.com).
   In [Google Auth platform](https://developers.google.com/workspace/guides/configure-oauth-consent),
   configure Branding, Audience and contact details. If External and in
   Testing, add the Google account that will connect as a test user. In
   Data Access select only `https://www.googleapis.com/auth/webmasters.readonly`.
   With External and Testing, [refresh tokens for this scope expire in
   seven days](https://developers.google.com/identity/protocols/oauth2#expiration).
   Plan for reauthorization. Check Google's production and verification
   requirements before relying on daily imports.
3. **Create a web client.** In [Clients](https://developers.google.com/workspace/guides/create-credentials)
   choose **Create client** and **Web application**. Under **Authorized
   redirect URIs** register the exact callback, including scheme and
   any non-default port, with no trailing slash. For local testing
   use the same loopback address everywhere, for example
   `http://127.0.0.1:3210/v1/search-console/oauth/callback`. This is a
   server callback. No JavaScript origin is needed for this flow.
4. **Supply both settings privately.** Put the client ID in
   `METRICS_GOOGLE_CLIENT_ID` and the secret in
   `METRICS_GOOGLE_CLIENT_SECRET` on the server. With Compose use the
   protected installation `.env` file (mode 0600). Keep the secret out of
   site config, shell arguments, builds, tickets and chat. Avoid printing
   resolved Compose settings. Apply changes by recreating the server with
   the existing image, for example `docker compose up -d --no-build --wait server`
   on an installation already running this version. A restart alone does
   not load new container variables. A partial pair fails startup. Leave
   both empty to disable OAuth.
5. Give all servers running imports the same client and encryption key.
   Keep the browser on **one server** from start through confirmation.
   Pending requests live only in that process. A restart or a different
   instance requires starting again. Saved grants survive a restart.

## Connect one site

1. As the Folkstats owner, open the active site's **Search** page.
   Review the [host and property rules](search-console.md#choice-of-access)
   and the [privacy checklist](privacy-notice.md#search-console-access).
   Select **Connect with Google**, then **Continue to Google**.
   Choose the intended account and check the app name and read-only
   permission before consenting. Stop if anything is unexpected.
2. Return in the same browser session within ten minutes. Review the
   exact Domain or URL-prefix property and every attached hostname.
   A configured property limits the choices to that property. When
   none was configured, the dashboard can save your selection directly.
   A Domain property includes child hosts even when the reports filter
   them out. A prefix can cover only part of the site.
3. Choose the [import schedule](search-sync.md#choose-a-schedule).
   **Manual** leaves the first import to you. **Daily** authorizes the
   background job to refresh one to seven completed Pacific days. Use
   **Confirm connection** to recheck access and save the property,
   schedule and encrypted grant together. Until then, **Cancel setup**
   discards the local attempt. Canceling does not withdraw Google consent.
4. Check the connection state on **Search**. With Manual, use the
   [private owner session](recipes/search-owner-session.md) and
   [first import steps](search-console.md#8-make-the-first-manual-import).
   For existing history, request a backfill separately. Check coverage
   and the last day with data before comparing a completed period.
   Search terms stay separate and require an explicit Extended owner
   request. Check the live privacy review again. If you manage the site
   with a config file, reconcile the public property and schedule before
   the next apply. Do not put credentials in the file.

## Recover or disconnect

- **No Google button** — Check the server version, both settings, public
  origin, sign-in, active site and host coverage. For `redirect_uri_mismatch`
  compare the registered URI character for character with the one above.
- **No matches** — Check the account in Search Console, its permission,
  the exact prefix or Domain root, conflicts with child sites and any
  existing site selection. Resolve ownership before changing hostnames.
- **Denied, interrupted or expired** — Cancel any pending attempt and
  start again after checking consent, test users and access. If the
  owner session has ended, sign back in and start a fresh request.
  Never reuse a callback URL. If your browser shows an error there,
  close the tab without copying the address. An attempt
  also fails if Google omits the offline refresh token, grants a different
  scope or cannot be reached. A failed replacement leaves the local
  saved grant in place. Check its current access separately.
- **Reconnect** — Use **Reconnect with Google** to replace access for the
  same property after revocation, expiry or a client change. A paused
  import needs a [manual refresh](search-sync.md#inspect-available-dates-and-queue-a-run)
  to resume even with Daily selected. Confirming
  can replace a service account grant too. No migration runs automatically.
  For secret rotation, install the new secret for the same client ID on
  every server, check access, then retire the old secret at Google.
  Removing the client settings or changing the ID leaves existing OAuth
  credentials unusable until you restore the client or reconnect.
- **Disconnect** — Save the connection ID privately first with
  `folkstats search-console sync SITE_UUID --json`. Select **Disconnect**
  and **Confirm disconnect**. This removes the local grant. The public
  selection, reports and backups remain. Follow the [separate removal
  steps](search-console.md#stop-access) for stored results. To change
  property, update the public setting after disconnecting.
- **Withdraw Google access** — Review the app under [Google Account
  connections](https://myaccount.google.com/connections) and remove its
  access separately. Check other grants using the same account and
  project first. They can stop working too. If a secret or grant may
  have leaked, restrict access, revoke the affected permissions, rotate
  compromised credentials, check logs and backups and reconnect only
  after correcting the cause.

The local checks use a simulated provider. Real consent, provider enforcement
and report comparison still require a separately approved live check (`#445`).

## Background on the offline experiment

The earlier trial
compared two ways to offer browser authorization to **independent**
installations. A managed callback would need to enroll each installation
and handle credentials for other operators. An operator-owned client
would require each installation to register and maintain a Google
project and callback. The latter is now available in `#508`. The simulated
callback below exists only to reproduce those earlier tests.

## Provider constraints checked 2026-12-14

- Google's [web server flow](https://developers.google.com/identity/protocols/oauth2/web-server)
  requires an exact registered callback. Request offline access for
  scheduled work. A new refresh token may be absent. Preserve the
  previous working grant in that case. Use unpredictable, expiring,
  single-use state bound to the browser. Reject unexpected destinations.
  Never accept an installation-provided return URL.
- The [OAuth policies](https://developers.google.com/identity/protocols/oauth2/policies)
  require authorized domains and a public production home page with
  terms and a privacy policy. Confirm domain verification, branding,
  scope classification, consent experience and any required verification
  with Google for the intended project. Keep test and production clients
  separate. Never ship a shared client secret or use an embedded sign-in.
- Request only [Search Console read access](https://developers.google.com/webmaster-tools/v1/how-tos/authorizing),
  `https://www.googleapis.com/auth/webmasters.readonly`. The user may
  have access to more properties than the one they choose. An exposed
  token can therefore reach more than this site's results. Filter
  [property listings](https://developers.google.com/webmaster-tools/v1/sites/list)
  and [permissions](https://developers.google.com/webmaster-tools/v1/sites)
  locally before showing any choices. Repeat host, child-host, property
  ownership and access checks at confirmation. Always require explicit
  selection of a property and schedule before requesting any import.
- Google's [Node authorization library](https://googleapis.dev/nodejs/google-auth-library/latest/OAuth2Client.html)
  supports S256 challenges. The [security guidance](https://developers.google.com/identity/protocols/oauth2/resources/best-practices)
  discusses PKCE for installed apps. Both flows use S256. Confirm
  that the selected confidential web client and its code exchange enforce
  the verifier in a sandbox before use. Never retry without the verifier.
- Follow the [Google API data policy](https://developers.google.com/terms/api-services-user-data-policy)
  for disclosure, limited use, consent, deletion and protection. Explain
  before approval which service sees credentials and what local imports
  retain, including separate Extended term access. Protect credentials
  in transit and at rest. Redirect to a clean page after callback. Exclude codes, state,
  session material and tokens from referrers, telemetry, config and logs.
- Local disconnect, deleting stored reports and Google revocation
  are separate operations. Google's [combined authorization rules](https://developers.google.com/identity/protocols/oauth2/web-server#incrementalAuth)
  mean revocation can affect other grants under the same project and
  Google account, including other installations. Never silently revoke
  access on local disconnect. Make the wider impact clear before the
  owner removes Google access. Resolve Google's revocation and deletion
  requirements for the chosen model before enabling it.

## Rehearse locally

Use Node 26.14.0 in a checkout with the pinned dependencies installed.
Run `node scripts/search-oauth/demo.mjs` and open the printed loopback
address. Stop with Ctrl+C. Use only the synthetic choices. Never enter
a real credential. The **Connect with Google** control leads to a
simulated permission step. No Google request is made. Choose a property
and review the exact coverage and schedule. Confirm, request an import,
check progress and try cancelling a reconnect. Disconnect locally.

The exercise uses in-process objects for the two installations, the
callback and the provider. A private random key per installation models
pre-enrollment and an authenticated channel. The single local browser
models an already signed-in owner. Approval and the authorization
response stay inside the lab process. The callback holds an encrypted
synthetic refresh credential. It accepts no return destination. The
installation requests only synthetic property metadata and import
progress. The exercise reuses the property's validation rules and
encryption helper. Restarting clears all state. It uses no production
endpoint, credential, provider account or real report.

The tests cover an independent installation, narrow prefixes, denied
and stale approvals, changed property access, replay, invalid verifier,
revocation and callback outage. They do not prove cross-origin browser
binding, secure enrollment, production key custody, provider behavior,
reliable deletion during an outage or compliance. The existing Search
Console integration tests remain responsible for actual import logic,
coverage, retention, Privacy and owner-only terms.

## Future hosted trial pending approval

1. Obtain explicit owner approval for the design, project, callback
   operator, sandbox, exact property, hosts, schedule, disclosures,
   storage, deletion and possible revocation effects. Resolve provider
   verification first. Use an isolated test account and synthetic site.
2. Start a timer when a first-time owner opens the site's Search page.
   Without coaching, ask them to choose the guided path, inspect what
   access Google requests and select a matching narrow prefix. Have
   them explain the included hosts, paths and schedule before confirming.
3. Check there was no import before confirmation. Request a sync and
   inspect progress and data through date. Compare the same completed
   Pacific dates and property in Google and Folkstats. Record agreement,
   gaps and whether the owner could explain any delay. Verify that other
   tenants could see neither the property list nor the report.
4. Ask the owner to cancel a reconnect, then reconnect successfully.
   Verify the old grant stayed usable after cancellation. Try a denied
   grant, an outage and an expired session. Confirm another tenant
   cannot receive this authorization or see these property choices.
5. Disconnect locally. Verify native analytics still works and reports
   stay stored but inaccessible. Confirm credential deletion. Reconnect
   and check that the new grant cannot read the old connection's reports. Check
   report removal and Google revocation separately, only if approved.
   Verify the independent setup still works with the hosted service offline.
6. Record elapsed time to first confirmed grant and first comparison,
   action counts, obstacles, help requests, completion and failures.
   Keep the record free of identifiers, property names, URLs, credentials,
   terms, screenshots of real accounts and individual report rows.
