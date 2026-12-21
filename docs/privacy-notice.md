# Draft an analytics notice for review

Use this feature on one active site. It generates two editable drafts
locally from a fixed template. It uses no external generator and does
not visit your site, display controls, publish text or decide whether
your setup meets any legal requirement.

**Before release, the project owner must review the wording.** Before
publishing, each operator must check the actual data flow, replace
bracketed prompts, remove unused purposes, add any missing uses and test
every choice. Confirm consent requirements and legal basis separately.
A person must supply the identity of the operator, hosting and processing
locations, recipients, transfers, safeguards, retention, contact details
and links. The owner sign-in cookie and your own consent tool are
separate from any analytics cookie.

## Use the dashboard

Sign in as the owner and open a site's **Privacy & consent** page.

1. Check **Live settings** and open **Live evidence** to inspect recent observations and gaps. Privacy can
   report daily totals without linking sales to visits. Extended can
   link accounts and payments even when cookieless.
2. Choose when consent is required and whether the server respects
   Global Privacy Control. An undecided site can accept visits before
   a choice. On Extended, **Recognise returning browsers** opts into a
   first-party cookie. Check [the tracker and proxy
   requirements](persistent-identity.md). Never assume a browser choice
   gates all processing.
3. **Preview changes** leaves collection unchanged. Confirm the proposed
   text and review items. Another edit discards the preview. Use **Save
   changes** only to apply the selected settings. This action reads the
   live facts again and refuses a changed preview. Reads and the update
   are separate. Avoid concurrent changes and verify the live result,
   including after an interruption. Reload live settings after an error.
4. Copy the short banner and detailed notice separately. Each includes
   a draft label and the review questions. In a browser without
   clipboard access select the text and review list manually. No review
   is recorded by copying. Neither copy publishes anything.

For reports, check the selected site's **Email** settings, then confirm
the actual email provider and recipients privately. Name them in your
notice as appropriate. The generated draft uses a placeholder. This
wording change requires a fresh review of any earlier template.

## Record a review

Check both drafts for the live settings and resolve the questions with
the people responsible for each data flow. On **Privacy & consent**,
use **Mark live drafts reviewed** when ready. The date appears on
the page. No action checks your published text or determines whether
it meets a legal requirement. All open questions remain visible.

The operator can also use the CLI with a key that has both `read` and
`manage` for this site. Read the live drafts first. Replace `REVISION`
with their exact live revision. Never automate this step.

```
folkstats privacy notice shop
folkstats privacy review shop REVISION
```

The corresponding API write is `POST /v1/sites/{id}/privacy-review`.
Send only `{"revision":"REVISION"}`, using the 64-character hexadecimal
value in `review.revision`. The owner session requires CSRF. Success
returns `reviewed_at` in UTC. If the facts change first, a 409 means
you must read and review fresh drafts. Never retry with a newly fetched
value without reviewing those drafts.

The live notice's top-level `review` has four possible states.

| State | Meaning |
| --- | --- |
| `never` | No review recorded for this site. |
| `changed` | The topics in `changes` differ from the last review. |
| `current` | The facts still match the last review. |
| `unavailable` | The comparison could not be made. Check the evidence and reload. There is no usable revision. |

The local record holds the most recent review time and a digest per
topic. No draft, visitor data or operator details are saved with it.
Reads, copies, previews, setup and config writes leave it alone.
A preview lists material differences from live settings in
`proposal.changes`. Its top-level review always describes the live site.
Doctor reports missing or outdated reviews without blocking deployments.

**Report recipients.** With email enabled, changing an authorized
recipient or the reports they may receive changes the review topic
even when delivery stays on. Reordering the same list, changing daily
limits or editing a disabled grant does not. Reverting to exactly the
reviewed facts restores the match. The comparison sees configured
grants, including opaque IDs that might no longer resolve to an inbox.
It cannot verify inbox ownership, forwarding, delivery or consent.
Check actual access with the owner. Applying a change never confirms
a review.

The comparison covers mode, consent and GPC, tracking categories,
storage and active cookie lifetime, identification, payments, retention,
integrations, country lookup and material template changes. The first
evidence of a new category, such as a stored account link, can change the
result. Counts, traffic freshness, settings order, labels and ordinary
page visits cannot. The comparison sees whether a list of events,
properties, exclusions or account traits is populated. It cannot infer
what an individual field means or who receives the data. Check those
details manually even when the categories match. Also check the banner,
published text, application code, hosting, logs, backups and any external
services yourself. No scans or emails run.

## Search Console access

Check the Google grant, import schedule, retained results, any Extended
terms, access controls, removal process and the operator's disclosure.
Your server encrypts the dedicated service account key or the
[OAuth refresh token](search-oauth.md). During OAuth consent the
server sees the account's property list and shows eligible choices only
to the owner. The Google scope can cover other properties. Protect the
client secret and keep callback queries out of proxy logs. Account for
Google revocation, local disconnect, report deletion and backups
separately. The checklist changed in template 5. Review earlier drafts
again. The indicator tracks connection presence, schedule and Domain
coverage. It cannot tell which Google account is active or whether
access switched between methods. Revisit disclosure after a swap even
if the indicator still says reviewed.

Template 6 covers the optional storage of declared crawler events
(`#213`). Review earlier drafts again. Confirm the selected setting and
event retention. A missing User-Agent can classify a person as a bot.

## Read the live site or preview a change

Use the built CLI and a site-restricted read key.

```
folkstats privacy notice shop
folkstats privacy notice shop --json
folkstats privacy notice shop --preview metrics.config.json --json
```

The optional file is validated locally. Only the slug and selected
policy facts go to the server. No rule text, trait keys, URL parameters,
plan names, hostnames or credentials are taken from the file for the
request. The slug must match the site. Omitted settings keep their live
values. Config validation still needs an explicit consent choice. Mode
cannot change. The config has no notice field. Review the full
`folkstats plan` separately. Replacing one nonempty list with
another may leave every disclosure fact unchanged.

The read-only API is `POST /v1/sites/{id}/privacy-notice`. Use a read
key or an owner session with its CSRF token. Other sites are hidden from
a site-restricted key. Send `{}` as JSON for the current site. A preview
takes only a selected policy projection, for example

```json
{"preview":{"slug":"shop","settings":{"require_consent":true,"respect_gpc":true}}}
```

The site API can preview `require_consent: null` for an undecided state.
The repository config still requires an explicit boolean.

An active email grant in a config preview adds
`preview.delivery_revision`. The CLI computes this site-specific digest
locally. It sends no inbox or recipient ID in the notice request.
Supply this field only with `settings.email_delivery` set to true.
Omission keeps the live recipient comparison. Neither draft returns the
digest. A difference reports `email_delivery` and **Report recipients**.
Only the live review revision can acknowledge a review.

See `PrivacyNoticeInput` in [OpenAPI](../apps/server/openapi.json).
`version: 1` and `draft: true` identify this output. The CLI's JSON
format matches it. Human output groups the same information.

- `live` contains current `settings`, available `capabilities`, a
  configured visitor `cookie` or null, `short` and `long` text and
  `review` items. Only Extended sites can enable the
  [first-party cookie](persistent-identity.md). The name includes the
  site's public key. The value is never returned.
- `evidence` describes observations at read time. A record is no proof of
  a currently deployed script or valid choice. A feature being available
  says nothing about actual use.
- `proposal` is null without a preview. Otherwise `changed` names
  differing facts and `draft` is a second set of settings, capabilities,
  wording and checks. It uses the same historical evidence. It
  predicts neither future activity nor the result of an integration test.

## What the evidence can establish

The evidence query runs against one site and returns no visitor rows,
sample labels, times, customer references, email addresses or secrets.
An unavailable read is `unknown`. `not_seen` means the checked records
gave no evidence. Changes to live settings, collection, the database,
counter health or the clock can make this result stale. Regenerate after
changes and compare against an actual visit and backend configuration.

| Observation | Interpretation |
| --- | --- |
| `browser`, `page_requests`, `backend_events` | Latest accepted traffic by origin, classified as `recent` or `stale` with the live site's threshold. A request can be simulated. |
| `consent_missing` | At least one stored refusal today or yesterday UTC, including possible internal traffic. Like doctor, an incomplete counter makes absence unknown. A grant mark can be forged. |
| `daily_sales` | The site holds daily sales totals, including any all-zero reports or rows excluded from totals after time zone changes. Only Privacy sites accept these reports. |
| `stored_traits` | Stored account traits remain even if settings have changed. The evidence reader never retrieves keys or values. |
| `account_links` | A session has a stored account link. The specific identify or checkout integration is unknown. |
| `payments`, `payment_links` | Live money exists, and separately whether a live record has an account, checkout session or attribution. This cannot identify the checkout implementation. |
| `identify_configured` | An identification key exists. This does not establish that pages use it. |
| `polar_configured`, `search_configured` | A live Polar connection or stored Search Console connection exists. Check provider access separately. |
| `stripe_configured` | A live webhook secret is configured. Delivery and the provider's current settings are unknown. |
| `cookie_issued` | A credential exists for the current policy and is unexpired. The browser may have refused or cleared it. |
| `stored_import`, `import_selected` | At least one imported aggregate row exists, possibly just staged. A receipt alone is insufficient. A selected revision is stale if its target or time zone no longer matches. Neither fact proves coverage. |

The draft shows the [native retention window](operations.md#native-retention-102).
An upgraded site without a window shows retention as pending. The
draft's `purge` capability is false until a number is supplied. A
proposal can show an active window while the live choice is still pending.
Review the live notice again after activation, even if you selected 24.
Check the runner and last successful purge separately. A configured
window alone cannot verify deletion. Other records need their own policy.

Extended sites have the `objection` capability even when retention
is pending. The operator can delete linked history or separately exclude
an account ID or an active persistent cookie from future collection.
Visits without a matching ID can continue. Review the
[separate deletion and exclusion decisions](operations.md#individual-requests-104).
Digest delivery remains separate.

Cookie deadlines and salt
rotation do not delete stored visits. Review those differences, your
backups and every external recipient. Withdrawal in one browser never
substitutes for server-side controls. Investigate `consent_missing` with
[doctor](doctor.md). Use the [mode comparison](privacy-mode.md) and
the [checkout guide](checkout.md) to review optional integrations.

## Optional sale notifications on Extended sites

Before enabling [sale notifications](sale-notifications.md), review
the provider and recipients, the payment and visit details they can
receive, timeline access and retention. Decide how to handle messages
already delivered if someone asks for deletion.

## Example from a synthetic Privacy site

This example has no recorded consent decision and no available evidence
source. Its unresolved questions are intentional. The tests compare the
complete drafts and checklist with the generated answer.

### Short draft

We want to count visits and understand which pages and actions people use. Suggested choices for each purpose [Accept] [Reject] [Preferences]. Details [details link]. Revisit your choices at [preferences link].

### Detailed draft

[operator] uses analytics for [confirmed purposes]. Review the legal basis for each purpose [legal basis].

The tracker can report a page, a time and actions on that page. Our server can also report a page request without browser scripts. We use device and browser groups, timing, user agent rules and automation signals to recognise bots. These estimates can be wrong.

We count declared bots by day and path separately.

The server reads the IP address and user agent. Its daily identifier is a keyed hash of those inputs and the site. Analytics records keep the identifier, session, times, derived labels and event data. They discard the raw address and user agent. People on one network can be grouped together. Changes of address or browser can split a visit. The salt changes at midnight UTC. The previous salt is kept for visits crossing midnight, with older salts scheduled for deletion. An open session can continue across that change. Changing the hash does not erase the records.

We keep public host names, paths, classified sources and declared public events and codes. Reports group visits. This site cannot attach analytics visits to accounts or individual payments.

The configured tracker uses no persistent visitor cookie and writes no identifier to local storage.

The owner's login uses a separate mm_session cookie for up to 30 days. Confirm any storage by the site's consent tool [names, purposes, parties and lifetimes].

The server can accept browser events and reported page requests before you choose.

The server treats a supplied Global Privacy Control signal as refusal for these visits.

The daily job removes events and inactive sessions older than 24 calendar months. Delays or a stopped job can extend retention. Bot counts and imported Plausible aggregates have no automatic expiry. Confirm separate retention for each category, logs and backups [periods and deletion procedures].

Hosting [host and locations]. Recipients and external services [recipients]. International transfers and safeguards [transfers].

How to withdraw or change a choice [preferences link]. Browser withdrawal stops future sends on that page only with the waiting option, active persistence or a separate site control. It does not erase stored history or control server reports. To request deletion or object, contact [contact] via [request process].

### Review checklist

- Review optional Search Console imports. Google receives property, date and page filters. Metrics stores bounded daily counts and public page labels. Extended owners can request temporary top terms. Review retention, removal, backups and who sees the results.
- Check optional Search Console access separately. The server encrypts a service account key or OAuth refresh token. OAuth lists properties and can cover more than the chosen one. Google receives the selected property on access checks. Review grant scope, callback logs, rotation, revocation, stored copies and retention.
- Draft only. Confirm the operator, purposes, legal basis, hosting, recipients, service providers, transfers and safeguards, policy links, contact and deletion process before publication.
- Confirm which pages load the tracker and which requests are reported without it. Check the consent tool, storage, proxies, logs, GPC, rejection, later withdrawal and all server integrations independently. Settings cannot prove that controls work.
- Check the last successful purge and set separate retention for each category and backups. Review individual erasure and objections separately.
- Verify imports and any external reporting recipients. Name the email provider and check its access and report settings before enabling delivery. Small groups can reveal activity.
- The consent choice is undecided. The server currently accepts visits without a grant.
- Confirm whether any collection precedes a choice. Do not promise that accepting starts all processing.
- Consent drop coverage is incomplete. Check the counter with doctor.
- Some evidence is unavailable. Verify missing sources before relying on this text.
- Current browser or script-free coverage is unconfirmed. Verify each integration or remove the unused description.
