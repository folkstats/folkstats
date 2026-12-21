# Privacy choices for operators

Start with the questions your reports need to answer. A total for a
public page, a returning visitor and a payment linked to an account
require different data. Choose the [site mode](privacy-mode.md) before
creation. The mode cannot change. Privacy is the default. Both modes
start without a visitor cookie.

This guide is not legal advice.

## What runs on a visitor's device

**Both modes.** The default tracker sets no visitor cookie and uses
neither local storage nor session storage. During a page load it can
hold a cleaned URL, referrer, consent state and pending calls in memory.
The site's own consent tool handles the decision across visits.

The script reads the page origin, path and query, the document referrer
and the browser's Global Privacy Control signal. It observes navigation
and page lifecycle events. It excludes the URL fragment. It cleans
addresses before sending them. Click identifiers can contribute a
presence flag without sending their value. Review the actual requests
as well as the database. Some details used to classify traffic can
reach the server and then be discarded.

On the first page view or custom event sent on a page load the
[tracker](../packages/web/src/tracker.ts) checks two signs of automation.

- Is `navigator.webdriver` true?
- Does `navigator.userAgent` contain `HeadlessChrome/`?

These are yes or no answers. The payload can include the names of
positive signs. The checks do not build a device fingerprint. They
are still a script reading from the device. An ordinary HTTP request
can also reveal an address, user agent and referrer.

**Persistent identity on Extended.** This separate opt-in lets the
collector set and receive one host-only visitor cookie named
`__Host-mm_<site key>` on the site's own HTTPS origin. It contains a
random credential and uses `Secure`, `HttpOnly`, `SameSite=Lax` and
`Path=/`. JavaScript cannot read its value. The cookie can reach
other paths on the host. Follow the [proxy rules](persistent-identity.md#proxy-rules).
The tracker can also send a random page nonce to tie an early page
to a later grant.

Choose 1 to 365 days or 1 to 13 UTC calendar months. The default and
maximum are 13 months. Returning does not extend expiry. The server
stores a credential digest, an expiry and a separate visitor ID.
It checks expiry on use. With jobs enabled the hourly cleanup removes
expired credentials. The cookie can join visits across networks and
days. A verified account link can attach earlier unlinked sessions.
A shared browser can join different people's activity. Reset at
sign-out. Review [issuance and withdrawal](privacy-mode.md#persistent-identity-on-extended-sites).

## What reaches the server

| Path | Inputs and reads | Records and lifetime |
| --- | --- | --- |
| Browser visits in both modes | The collector sees the site, page or event, referrer, properties, request address and user agent. Without persistence it computes a keyed daily visitor ID from site, address and agent. | It discards the raw address and agent from visit storage. It keeps times, visitor and session IDs, event rows, cleaned pages and derived traffic, location and device groups where available. The native window below applies. |
| Privacy | Public pages and declared public event codes. Source classification can use signals in memory. | Session-level counting and grouped reports. No stored query values, click flags, referrer hosts, individual journeys or account links. A backend can submit closed-day sales totals separately. Those totals have no automatic expiry. |
| Extended | Can also read approved query parameters, campaign and referral information, custom properties, identity proofs and checkout references. | Can retain detailed sources, event properties, journeys, account links, selected traits and payment attribution. Review native history and accounting separately. |
| Backend page requests in either mode | The site's server sends the page, original address and user agent and applicable consent signals. The call adds no browser storage. | Daily visitor grouping and native event and session retention apply. A server page can count separately from a cookie-based visit. |
| Backend events and identification on Extended | The backend supplies its own account ID and event details or an identity link and selected traits. A server-only event needs no visitor cookie. | Account events follow the native window. Linked sessions can connect earlier browsing to the account. Active accounts can keep traits beyond the age of an individual event. |
| Payments on Extended | A trusted backend or connected provider can send transactions, provider references and optional account or session links. | Native cleanup can remove expired links. Accounting rows, amounts, provider and customer references and attribution labels remain. Give these their own policy. |

Daily ID rotation at midnight UTC does not delete history. Today's
and yesterday's salts support an open session crossing midnight
with a gap of up to 30 minutes. Older salts are removed during use
and by the hourly job. Shared addresses and identical agents can
merge visits. Changes can split them. Keep personal data out of
paths, labels, campaign tags and custom properties even on Privacy.

## Decide when collection starts and stops

1. Decide separately on visits, browser storage, account links and
   payment analytics. A login or purchase supplies none of these
   choices. Record your Global Privacy Control policy separately.
2. To wait for permission, set `privacy.require_consent` to true,
   configure the tracker to wait before its first page and connect
   the site's [consent controls](recipes/consent.md). If script
   loading or reads must wait too, delay loading the script. Repeat
   the decision on each load and restored page. Keep Global Privacy
   Control respected on the client and server.
3. On withdrawal stop optional calls and call `consent(false)`.
   Persistent mode asks the collector to expire the cookie. A failed
   request or a respected Global Privacy Control signal can prevent
   that request. Check other tabs and future visits. Withdrawal does
   not erase past data.
4. [Gate the backend independently](recipes/consent.md#check-the-backend-independently).
   Recheck permissions before issuing a proof, linking an account,
   attaching checkout metadata or processing a delayed callback.
   A direct payment webhook can continue after browser withdrawal.
   Disable unapproved routes at their source.

## Choose a retention window

The [native retention job](operations.md#native-retention-102) covers
events and inactive sessions in both modes, including archived sites.
Check each site's window with `sites show` before making a change.

- **New sites** start with **24 UTC calendar months** unless you choose
  another window at creation.
- **Sites created before migration 0063** keep their history until an
  authorized manager sets a number for that site. This includes sites
  already archived at upgrade. The site API accepts the setting even
  while archived. A pending decision appears as `settings.retention_months`
  set to `null` in JSON. The purge skips that site. The `pull` command
  omits the field. Leaving it out of an update keeps the current state.

Confirm the owner's choice, check the database clock and verify recovery
from a backup. Choose 1 to 120 whole months with `--retention-months`
on `sites update` or `site.settings.retention_months` in config.
Review the plan and the notice preview before applying. **Even 24
activates the purge on a pending site.** There is no separate prompt.
You cannot write `null` to pause it. Read back the live setting and
review the notice again.

With jobs enabled the first purge can run immediately. After success
it is due again in 24 hours. Setting or shortening a window can
permanently remove older history on the next successful run. Events
expire by receipt time and sessions by last activity. A record at the
cutoff stays. A session crossing it can retain its identity link.
Surviving activity can protect related account and visitor data.
See [what cleanup leaves behind](architecture.md#native-retention-102).

Run `folkstats jobs --json` with installation-wide read access.
Check the runner heartbeat and the last successful purge. A key for
one site cannot verify either.
A missed or failed pass extends retention. A successful run alone
cannot tell you which records remain.

## Check other copies

Set separate schedules for daily sales, bot and diagnostic counts,
registers, imported history, payments, logs, backups and exports.
Restoring a backup can bring back old data and old retention settings.
Review the [restore procedure](operations.md#restore-to-an-empty-volume)
before allowing access.

[Search imports](search-sync.md#delete-a-connections-data) can store
public page labels and totals. With jobs enabled, cleanup removes
results older than 486 Pacific days, including disconnected results.
Disconnecting locally, revoking Google access and deleting results are
separate actions. Only the signed-in owner of an Extended site can ask
for temporary search terms. The server does not store them. Keep them
out of reports, logs and email.

[Email setup](agent-reference.md#email-setup-and-recipient-grants-22)
seals sender credentials and recipient inboxes. Removing grants leaves
the registry in place. Pending messages, including those waiting for
budget, retain encrypted content until a final result. Receipts have
no automatic expiry. The mail service and recipients can retain copies.
Check each site's approved reports and inboxes privately. Name the
provider and recipients when completing the notice. For Extended
[sale notifications](sale-notifications.md), review purchase details,
timeline access and how to handle messages already delivered.

## Handle objections and deletion requests

On **Extended**, [individual requests](operations.md#individual-requests-104)
work even while the retention decision is pending. Privacy has no
individual journey, exclusion or deletion tool. Verify the person,
site and account privately. A visitor ID can cover several people.
Seeing it on a report proves no ownership. Keep IDs out of logs,
shared links and tickets. Use the owner's Visitors page or the
[private commands](agent-reference.md#individual-requests-104).

For a strict cutoff, stop the relevant sources, including backend
sends, and drain collectors, queues and retries first. Confirm each
action separately. There is no undo. **If the person requests both,
exclude first, then delete.**

- **Exclude** leaves earlier history in reports. An account exclusion
  blocks events and identification for that account and further writes
  to its linked sessions. Unidentified visits can continue. In
  cookieless mode only account exclusion is available. A visitor
  exclusion covers one active persistent credential, including anyone
  sharing it. Recognition can end at expiry, a policy change or loss
  of the cookie. Other browsers and new credentials can still count.
- **Delete history** covers all dates and both test and live payments.
  For an account ID it removes proven sessions, events and traits.
  For a visitor ID it covers only unlinked sessions. Deletion alone
  allows new collection. Accounting rows stay after unlinking.
  Provider references and aggregate counts can remain. Review other
  copies separately.

Check the journey again from the first page. It can lag writes and
cannot serve as a full export. Check site drops for `actor_excluded`
because a collector can still answer 202. Review the
[records these actions leave](architecture.md#individual-requests-104).
Account exclusions, retired session digests and audit records have
no automatic expiry. Protect the original installation encryption key.
A replacement cannot match earlier account exclusions. Restore
exclusions and reapply deletions made since the backup before
reopening access.

## Questions for the operator

- Which purposes, categories, sites, recipients, processors and
  transfers are approved? How long will each copy be kept?
- What lawful basis applies to each use? Do you need a banner, a
  choice before any script runs or a way to object? Who will test it?
- What will your own privacy page say? Who handles requests,
  verifies identity and checks restoration from backups?

The tool decides none of these. Compare the [notice drafts](privacy-notice.md)
with actual requests and retained data. Review again when collection,
settings, providers or recipients change.
[Recording a review](privacy-notice.md#record-a-review) cannot publish
a page or verify the deployed controls.

## Primary sources checked on 2026-12-13

These excerpts identify questions to check for your deployment.
None establishes that a particular configuration qualifies.

- **Device access.** [EDPB Guidelines 2/2023, paragraphs 33, 54–56](https://www.edpb.europa.eu/system/files/documents/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf),
  read 2026-12-13. A script through which an “entity instructs the browser”
  to send targeted information can fall under Article 5(3). The origin
  of IP information matters too. These guidelines “do not analyse the
  application of the exemptions”.
- **Personal data.** [GDPR, Articles 6, 13 and 14](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng),
  read 2026-12-13. Article 6 makes processing lawful only where
  “at least one of the following applies”. Check the applicable
  information duties for direct and indirect collection, including
  “the legal basis for the processing”. Check these questions separately
  for backend data.
- **Product improvement.** [EDPB Guidelines 1/2024, footnote 26](https://www.edpb.europa.eu/system/files/2026-11/edpb_guidelines_202401_legitimateinterest_v2_en.pdf),
  read 2026-12-13. A legitimate interest “cannot be ruled out from the
  outset”. Article 6(1)(f) above also requires necessity and weighs
  competing interests and rights “except where such interests are
  overridden”.
- **Sweden.** [LEK, chapter 9 section 28](https://www.riksdagen.se/sv/dokument-och-lagar/dokument/svensk-forfattningssamling/lag-2022482-om-elektronisk-kommunikation_sfs-2022-482/),
  read 2026-12-13. Check the transmission and necessary requested-service
  exceptions, including “på uttrycklig begäran”. The [PTS notice in
  case 22–11376](https://www.pts.se/contentassets/7b02c828f0984bfba1d1614dc666ab1a/underrattelse-folkhalsomyndigheten-kaktillsyn.pdf),
  read 2026-12-13, discusses “även andra tekniker än kakor” and calls
  for prior information and agreement for the particular nonessential
  statistics cookies at issue.
- **Germany.** [TDDDG section 25](https://www.gesetze-im-internet.de/ttdsg/BJNR198210021.html),
  read 2026-12-13. Alongside transmission, the requested digital
  service exception asks whether access is “unbedingt erforderlich”.
- **France.** [CNIL on audience measurement](https://www.cnil.fr/fr/cookies-solutions-pour-les-outils-de-mesure-daudience),
  read 2026-12-13. The restricted case is limited to “la seule mesure
  de l’audience”. Check the publisher-only purpose, statistical output,
  limits on combining data and cross-site monitoring. Its recommendations
  include a non-renewing 13-month example for trackers and a “durée
  maximale de vingt-cinq mois” for collected information.
- **Spain.** [AEPD audience measurement guide, pages 3–4](https://www.aepd.es/guias/guia-cookies-analiticas-externas.pdf),
  read 2026-12-13. The exception is possible “bajo ciertas condiciones”.
  Check exclusive publisher use, statistical output and restrictions
  on combining data, third parties and following people across sites.
- **United Kingdom.** [Data (Use and Access) Act 2025, Schedule 12](https://www.legislation.gov.uk/ukpga/2025/18/schedule/12/enacted)
  and [ICO guidance](https://cy.ico.org.uk/for-organisations/direct-marketing-and-privacy-and-electronic-communications/guidance-on-the-use-of-storage-and-access-technologies/what-are-the-exceptions/),
  read 2026-12-13. The statistical exception concerns use “with a view
  to making improvements” as the sole purpose. Check limits on sharing,
  clear information, “a simple means of objecting, free of charge” and
  whether the person objects.

## What the project may say

These are the project's wording limits. The first statement concerns
the default visitor tracker only. The last statement concerns personal
data within the scope of the GDPR provisions linked above.

1. By default it stores nothing on the visitor's device and sets no cookies.
2. Whether a site needs a consent banner depends on its country and on what it collects. Some countries exempt narrowly configured first-party measurement. The operator has to check.
3. Events a backend sends about its own signed-up users use the site's own user ids. They need a lawful basis and a notice under the GDPR, which is separate from cookie consent.

## What the project must not say

1. "No cookies means no consent", or "compliant out of the box".
2. "Anonymous" or "does not track individuals" about any mode that can follow one visitor.
3. That any regulator endorses it, or that it is exempt across the EU.
