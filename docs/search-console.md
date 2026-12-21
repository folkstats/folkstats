# Connect one Search Console property (`#445`)

This guide covers independent installations.

In [Google Search Console](https://search.google.com/search-console),
open the property selector and choose an **existing verified property**
for the site. Check the name shown there before creating anything in
Google Cloud. If you cannot find a suitable property, stop and ask its
owner to confirm coverage and access.

Both options work in Privacy and Extended. The self-hosted server
contacts Google directly. Analytics works with Search Console off.
A standalone installation uses only its own Google client or service
account. A callback from another installation cannot supply a grant.
If a property is configured, reconnect to that property or review
the site settings before choosing a different one. A failed
replacement keeps the prior connection and schedule.

- **Use an existing Google account.** Follow [Connect with Google](search-oauth.md)
  if the installation operator can register a web client. The owner
  chooses a matching property and schedule in the browser. Skip steps
  2 through 7 below. You do not have to add a user in Search Console.
- **Use a dedicated service account.** Follow **Self-hosted setup**
  in **Search** and the steps below. The owner grants Restricted access
  to one property and connects through the CLI. This walkthrough starts
  with a manual schedule so the first import is a separate decision.

## Choice of access

### 1. Match the property to the Folkstats site

Choose the narrowest [property coverage](https://support.google.com/webmasters/answer/34592?hl=en)
that fits. Ask the site owner to approve the property and **every**
attached Folkstats hostname. Review [the privacy notice](privacy-notice.md),
Google processing, recipients and retention before enabling access.

| Search Console selection | Value in Folkstats | What it covers |
| --- | --- | --- |
| URL prefix `https://shop.example/docs/` | `https://shop.example/docs/` | HTTPS on exactly `shop.example` under `/docs/`. Excludes HTTP, the parent path, `/Docs/` and `www.shop.example`. |
| Domain `shop.example` | `sc-domain:shop.example` | The root `shop.example` and all its subdomains across protocols, including `www.shop.example` and `help.shop.example`. |

For a URL prefix, keep the exact protocol, case and trailing slash.
Folkstats accepts HTTP or HTTPS, lowercase ASCII DNS hosts and path
segments made of letters, digits, hyphens or underscores. It refuses
ports, user information, escapes, dot segments, queries and fragments.
For a Domain property, use its exact root after `sc-domain:`, without
a protocol, leading `www.`, path or final slash. Never infer a parent
property from a child host.

The prefix host or Domain root must itself appear in the site's host
list. If only `www.shop.example` is attached, neither example above
fits. A verified prefix such as `https://www.shop.example/` could fit.
If another Folkstats site holds any child hostname, even on an archived
site, the Domain grant is blocked. Only one site can hold a given grant.

A Domain grant at Google covers more than the hosts you may want to
report. If Folkstats has just `shop.example` and `www.shop.example`,
its Domain reports include those hosts and omit `help.shop.example`.
Folkstats filters even the totals to approved hosts within the property.
Review the full Google grant before accepting that difference.

## Declare public intent

### 2. Check the current site and plan the setting

**Site operator or approved agent.** Start with a claimed Folkstats
installation and an existing active site. Use the trusted CLI from
[development setup](../AGENTS.md#setup-command-for-development).
For the unpublished CLI, replace `folkstats` with
`node /absolute/path/to/checkout/packages/cli/dist/main.js` after building.
Run config commands from the site project. Replace `SLUG` with its exact slug.

Keep the approved server origin in `METRICS_URL` and a site-scoped
`METRICS_API_KEY` together in a private environment. Use HTTPS or HTTP
on loopback for local development. Use read access for inspection and
planning. Applying changes also requires manage access.

```sh
folkstats sites show SLUG --json
```

Check `id`, `hostnames` and `settings.search_console` privately. Use
the lowercase `id` as `SITE_UUID` in the Search Console commands.
The public tracking key and slug cannot substitute for this UUID.
If the site already has a grant, check [status](#check-access-and-recover)
before changing anything.

In the existing `metrics.config.json`, set **only**
`site.settings.search_console` to **one** of these objects. Keep the
site's privacy choices and full hostname list unchanged. Only public
settings belong here. Never use a private path or a user identifier.

**URL prefix**

```json
{
  "property": "https://shop.example/docs/",
  "coverage": "url_prefix",
  "schedule": "manual"
}
```

**Domain**

```json
{
  "property": "sc-domain:shop.example",
  "coverage": "domain_and_children",
  "schedule": "manual"
}
```

Omitting the entire field leaves it alone. Supplying an object replaces
the previous one. Its defaults are `manual` and five completed Pacific
days per refresh. With an active grant, `daily` can start imports
automatically. Review the [schedule](search-sync.md#choose-a-schedule)
before enabling it. A pull includes the configured public settings.

```sh
folkstats validate
folkstats plan --json
```

A valid plan with changes exits 2. A usage error can also exit 2.
Check the actual proposed changes with the owner. Stop for unexpected
differences or errors. After approval, apply and require a clean plan
with exit 0. Check the saved property, schedule and hosts again.

```sh
folkstats apply
folkstats plan --json
folkstats sites show SLUG --json
folkstats search-console status SITE_UUID --json
```

For a first connection expect `disconnected`, the intended property
and hosts, and a null revision. Neither config nor status grants access
or calls Google. Disconnect before changing the property or host set.
A different property requires fresh authorization.

## Human steps for the owner

### 3. Enable the API and create the service account

**Google Cloud project administrator.** Check that your organization
allows a downloaded service account key for this use. If policy forbids
one, leave Search Console off. Do not weaken the policy.

1. Open [Google Cloud Console](https://console.cloud.google.com/) and
   select your approved project. If you need a new one, follow
   [Google's project steps](https://docs.cloud.google.com/resource-manager/docs/creating-managing-projects)
   and select it before continuing.
2. Open **APIs & Services > Library**. Find **Google Search Console API**
   and choose **Enable** if needed. Check the selected project again.
   See [Google's API instructions](https://support.google.com/googleapi/answer/6158841?hl=en).
3. Open **IAM & Admin > Service Accounts > Create service account**.
   Give it a name that identifies this site's reporting purpose. Review
   the generated account ID. Choose **Done** to skip optional access.
   If you use **Create and continue**, leave project roles and the
   optional users and administrators empty. Do not grant impersonation
   or delegation. See [Google's creation steps](https://docs.cloud.google.com/iam/docs/service-accounts-create).
4. In the service account list, copy its **email address** privately
   for the property owner. Use one new identity for this site alone.
   Leave the **Keys** tab alone until the property grant is confirmed.

### 4. Add the account to the property

**Search Console property owner.** Reopen the exact property from step 1.
Choose **Settings > Users and permissions > Add user**. Enter the
service account email from step 3. Choose **Restricted** and save.
Check that the intended address appears as a Restricted user. If
**Users and permissions** is missing, have the property owner do this.
Google's [permission table](https://support.google.com/webmasters/answer/7687615?hl=en)
includes Performance for Restricted users. Do not grant Full or Owner
access or follow the ownership steps for Google's separate Indexing API.

**Email not found.** Work through these checks before trying again.

- In Cloud, confirm the project, open the dedicated account and check
  that its [status](https://docs.cloud.google.com/iam/docs/service-accounts-disable-enable)
  is enabled. Copy the exact **Email** field without extra spaces.
  The display name, numeric ID and your own email are different.
- In Search Console, confirm you are signed in as an owner of the
  selected property. Google [documents delayed visibility](https://docs.cloud.google.com/iam/docs/service-accounts-create)
  of a minute or longer for a new account. Wait at least a minute
  before retrying the same address with Restricted access.
- A [Search Console community update on 15 June 2026](https://support.google.com/webmasters/community-guide/429538961/issues-adding-service-user-accounts-to-search-console-failed-to-add-user-email-address-not-found?hl=en-gb)
  reported that recognition could take a couple of hours. The report
  gives no guaranteed deadline and cannot establish a current outage.
  If the failure persists, use [Search Console Help](https://support.google.com/webmasters/?hl=en)
  without disclosing property details, identities or credentials.
  Avoid extra accounts, keys or wider permissions.

### 5. Create one private JSON key

**Google Cloud project administrator.** After confirming the grant,
return to **IAM & Admin > Service Accounts** in the same project.
Select the account by email. Under **Keys > Add key > Create new key**,
choose **JSON > Create**. If the option is blocked, stop.
[Google downloads the key once](https://docs.cloud.google.com/iam/docs/keys-create-delete).
Move it immediately to a file readable only by the owner, mode 0600,
outside repositories, shared folders and build contexts. Remove any
extra download copies. Follow [Google's key safeguards](https://docs.cloud.google.com/iam/docs/best-practices-for-managing-service-account-keys).

Treat the file like a password. Anyone holding it can act as this
service account outside Folkstats. The account must have no other grants.
Keep credentials out of arguments, chat, logs, tickets, browser tools
and config. Use a private terminal without tracing or screen sharing.
Disable request body, cookie and authorization logging on clients and proxies.

### 6. Start a private Folkstats owner session

**Folkstats installation owner.** Use a separate environment with the
approved `METRICS_URL` origin only. Omit the trailing slash, path,
query and fragment.
The owner commands ignore repository API keys. The CLI has no separate
sign-in command and setup signs out.

From the root of the built checkout, follow the
[private owner session](recipes/search-owner-session.md) recipe with
only `METRICS_URL` set for Folkstats. Its Bash function prompts privately
for your Folkstats email and password, runs one command and signs out.
Replace `folkstats search-console` with `owner_search` for owner
commands only. Keep the remaining arguments and any input redirection.

Use the function for `authorize`, `probe`, `preview`, `backfill`,
`refresh`, `disconnect` and `remove`. It excludes search terms.
For `status`, `sync`, reports and config use the separate site API key
environment from step 2.

If you already use a trusted owner tool, follow the same
[session procedure](agent-reference.md#the-owners-account).

1. Send `POST /v1/auth/sign-in` to the approved origin with `email` and
   `password` as JSON. Refuse redirects. Require HTTP 200.
2. Without displaying or saving the response, pass only the `mm_session`
   name and value pair from `Set-Cookie` to `METRICS_SESSION_COOKIE`.
   Omit cookie attributes. Pass the JSON `csrf_token` to
   `METRICS_CSRF_TOKEN` in the same private CLI environment.
3. After the command, even on failure, send `POST /v1/auth/sign-out`
   with that cookie in `Cookie` and token in `x-csrf-token`. Require
   HTTP 204 and clear the private credentials. Investigate any failure
   to end the session.

### 7. Authorize and probe

The examples use the URL prefix above and one attached hostname.
For your site, substitute the exact property, site UUID and private
file path. Repeat `--host` once for **every** attached hostname, even
for hosts outside the prefix. For the two-host Domain example use
`--property sc-domain:shop.example --host shop.example --host www.shop.example`.

On first authorization omit `--revision`. Supply the JSON file only
through standard input. The CLI forwards just the service account type,
email and private key to Folkstats. It ignores URLs in the file.
Choose **one** of the following commands.

**With the Bash function from step 6**

```sh
owner_search authorize SITE_UUID --property https://shop.example/docs/ --host shop.example --confirm --json < /private/path/key.json
```

**With a private session supplied by your own tool**

```sh
folkstats search-console authorize SITE_UUID --property https://shop.example/docs/ --host shop.example --confirm --json < /private/path/key.json
```

Require `state` to be `connected`. Verify `site_id`, `property`,
`hosts` and `checked_at`. Take `GRANT_UUID` from the returned
`revision`. If the answer is missing, [read status](#check-access-and-recover)
before retrying. Keep the site UUID and grant revision distinct.

For the next owner commands, continue using your chosen method.
With the Bash function, substitute `owner_search` for
`folkstats search-console` as in step 6.

```sh
folkstats search-console probe SITE_UUID --property https://shop.example/docs/ --host shop.example --revision GRANT_UUID --json
```

Require `connected` again, the same revision and a fresh check time.
The probe reads property metadata only. It cannot verify report counts.
Revisit the [live privacy notice](privacy-notice.md#record-a-review)
and any review reminder now that the property is connected.

### 8. Make the first manual import

**Folkstats owner.** After OAuth, read the current grant revision with
`folkstats search-console status SITE_UUID --json` using site read
access. For the following owner actions use the [private session](recipes/search-owner-session.md).
Check that at least one server runs jobs. Choose a
short interval of completed Pacific dates before today, within the last
486 days. Replace `START` and `END` with inclusive `YYYY-MM-DD` dates
in `America/Los_Angeles`, regardless of the site time zone.

```sh
folkstats search-console preview SITE_UUID --revision GRANT_UUID --from START --to END --json
```

Check the property and the finalized dates in `overall`. The
`generativeAi` subset has separate coverage. A missing date can mean
no impressions, processing delay or withheld data. If none are available,
check an older interval or wait. With the owner's approval, queue just
the reported dates you want, using one continuous interval.

```sh
folkstats search-console backfill SITE_UUID --revision GRANT_UUID --from START --to END --confirm --json
```

**Site reader.** Return to the site API key environment. Check progress
with `sync` until the run finishes. Do not repeat `backfill` to poll.

```sh
folkstats search-console sync SITE_UUID --json
```

Watch `state`, `next_day`, `retry_at` and `failure`. Even at `done`,
check `last_success`, `data_through`, `pending_days` and each day's
`slices`. A recent date alone cannot establish complete coverage.
For a first dashboard check, aim for seven consecutive reported days
ending on `data_through`. A comparison with the previous week needs
another seven days. For a different interval use the CLI below with
1 to 31 completed days and no pending overlap.

```sh
folkstats query search-console SLUG --from START --to END --json
```

On the site's **Search** page choose **Reload** and check the dates.
The dashboard offers 7, 14 or 28 days. Importing only one day leaves
gaps in these views.
Compare [the stored report](search-reports.md#read-the-dashboard)
with Google Search Console's Performance report for the same property,
Web search, dates, hosts and filters. URL-prefix totals use property
aggregation. Domain totals use page aggregation with a host filter.
A page sample can be capped or redacted. Clicks and measured visits
can differ. See [import limits](search-sync.md) before enabling daily
refreshes. This import requires no search terms. Keep the separate
[Extended owner term view](search-sync.md#terms-are-temporary-and-restricted)
out of logs, prompts, email and shared reports.

### Check access and recover

Use the site API key to read the last observation. Neither this command
nor [doctor](doctor.md) sends a fresh Google request.

```sh
folkstats search-console status SITE_UUID --json
```

| What you see | Next check |
| --- | --- |
| Missing response, HTTP 409 or `mismatch` | Compare the site UUID, active site, exact property, complete host list and current revision. Check other sites for overlapping grants. A stale selection needs a new review. |
| `denied` | Recheck the enabled API, exact property and Restricted grant. Allow time for the grant to appear. |
| `expired_or_revoked` | Check the server clock, service account and key status. A malformed credential can also cause this result. |
| `locked` | The server cannot open the saved credential. Check the installation encryption key and restore history privately. |
| `quota` or `unreachable` | Access is unknown. Check connectivity, quota and retry time. Wait before probing again. |
| Import stuck, `blocked`, `paused` or `failed` | Check the job runner, sync failure and current grant. After resolving the cause, use the current revision for a new [backfill or refresh](search-sync.md#inspect-available-dates-and-queue-a-run). |

The owner can also read status with a session through the API.
Repeating a successful authorization with the same credential can return
the old observation. Use `probe` for a fresh access check.

To rotate the key, create a replacement for the same account. Repeat
`authorize` with the current `--revision GRANT_UUID` and the new file.
A refused replacement leaves the old grant in place. Success changes
the revision. Probe the new revision, then disable and delete the old
key at Google and dispose of old copies. If a key might have leaked,
revoke it immediately.

## Stop access

Treat local access, Google permissions and stored history separately.

**Before disconnecting**, use the site read key to run
`folkstats search-console sync SITE_UUID --json`. Keep the site's
current `connection_id` privately with its property if you plan to remove
stored reports later. After disconnect the active ID is empty and older
IDs in `retained` have no property labels. Never guess which to delete.

**Disconnect in Folkstats.** The owner uses the exact property, all
hosts and the current revision. Archiving alone blocks probes and
keeps the grant.

```sh
folkstats search-console disconnect SITE_UUID --property https://shop.example/docs/ --host shop.example --revision GRANT_UUID --confirm --json
```

Confirm `disconnected`. This deletes the local sealed credential and
check row and releases the property. A request already in flight can
still reach Google, but cannot update the removed grant. A subsequent
connection gets a different internal identity. To clear the public
setting after disconnect, plan and apply `search_console` set to `null`.
Check the live privacy notice again after these changes.

**Revoke at Google.** The property owner removes the service account
from **Users and permissions**. The project administrator
[disables](https://docs.cloud.google.com/iam/docs/keys-disable-enable)
and deletes its key in Cloud. Previously issued tokens can remain
valid until expiry. Retire key files and encrypted backups under
your retention policy. Restoring an old database can restore a local
grant. Recheck after restores. Clearing config alone cannot revoke
Google access.

**Remove stored reports.** Disconnect leaves imported results and
exports in place. The Folkstats owner follows the
[separate removal steps](search-sync.md#delete-a-connections-data).
Use the connection UUID from `sync`, distinct from the grant revision.
Check backups and exports independently.

## API and verification limits

Folkstats requests [Google's read-only scope](https://developers.google.com/webmaster-tools/v1/how-tos/authorizing),
`https://www.googleapis.com/auth/webmasters.readonly`. The scope does
not limit the identity to one property. The service account path reads only the selected
property. During a fresh check the server signs a five-minute RS256
assertion and exchanges it at Google's fixed token endpoint for a
short-lived [service account token](https://developers.google.com/identity/protocols/oauth2/service-account).
It calls [sites.get](https://developers.google.com/webmaster-tools/v1/sites/get)
for exactly one property, refuses redirects and verifies `siteUrl`
byte for byte. It accepts [Restricted, Full and Owner](https://developers.google.com/webmaster-tools/v1/sites)
and rejects unverified or unknown roles. Grant only Restricted to the service account.
Folkstats seals the successful credential locally and discards the
assertion, access token and raw response. The separate [OAuth flow](search-oauth.md)
lists properties once during consent, filters them on the server and
stores a sealed refresh token only after confirmation.

The connection endpoint is `/v1/sites/{id}/search-console`. GET requires
site read access and reveals only site ID, property, hosts, revision,
state and check time. PUT, POST and DELETE require the owner session and
CSRF token. Send `property`, `hosts` and `revision` (null initially).
PUT adds `credential` with `type` set to `service_account`, `client_email`
and `private_key`. POST probes. DELETE disconnects. Check the returned
state even on HTTP 200.

**Verification limits.** Google console steps checked against the linked
documentation on 2026-12-14. Local tests used a simulated provider.
The owner still needs a disposable property and separate service
account to verify real access and reporting. Record only outcomes, check
times and permission category. Repeat the probe after token expiry,
remove access at Google, wait for the change and expect a refusal.
Restore only if approved, rotate the key, check the old revision fails
and disconnect. Verify a completed period against the Google UI and
record gaps separately. No real permission or count has been verified.
