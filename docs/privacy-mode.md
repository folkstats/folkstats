# Choosing a site's analytics mode

Choose once when creating a site (`#405`). New sites default to Privacy.
Use Extended only if the site needs the additional data and reports.
Check `settings.analytics_mode` on the site API, `sites show` or the
dashboard. To request Extended at creation, use
`"settings": { "analytics_mode": "extended" }` on the site API,
`sites create --analytics-mode extended` in the CLI or
`"privacy": { "mode": "extended" }` in `metrics.config.json`.

| Capability | Privacy | Extended |
| --- | --- | --- |
| Site-scoped daily visitors, visits, public pages, declared events and clicks | Yes | Yes |
| [Google Search dashboard and reports](search-reports.md#read-the-dashboard) | Public pages, organic session counts and same-session conversions | Also eligible page revenue and an owner-only, transient term comparison |
| Sources | Controlled categories and names | Includes campaign labels and referrer hosts |
| Traffic kinds, bot counts and available country and device groups | Aggregates | Aggregates and session details |
| Funnel progress | Within one session only | Across sessions by linked account or unlinked visitor ID |
| Custom properties | Declared public codes only | Site plan, limits and cleaning rules |
| Actors, journeys, traffic overrides and visitor IDs | Unavailable | Available with the applicable scope |
| Identify, traits, user events and checkout handoff | Disabled | Available |
| Stripe and Polar ingestion, transaction reports and account attribution | Disabled | Available |
| [Daily sales supplied by the site](daily-sales.md) | Available for closed days | Disabled |
| Persistent browser identity | Disabled | Optional first-party cookie (`#99`) |

Consent and Global Privacy Control remain independent. Configure the
tracker and the server consistently. Path exclusions and traffic rules
still apply. Neither mode guarantees anonymity or a consent exemption.
A group can contain just one person. Even aggregate answers may reveal
information when compared across filters or short periods.

## Review disclosures

Use `folkstats privacy notice shop` with read access to review the
current mode and evidence. Check [the examples and limits](privacy-notice.md)
against your own site before publishing any text.

## Persistent identity on Extended sites

Both modes start cookieless. On an Extended site the owner can also
choose to recognise a return visit beyond the daily rotation. A first-party
cookie can join visits from different networks and different days. A proven
browser identify can then attach earlier unlinked sessions of that cookie
to an account. People sharing a device can share that history. Call
`reset()` on sign-out. The cookie proves no account ownership.

1. Decide whether to use the cookie, how long to keep it and how to get
   and honour consent. The product supplies no banner. The visitor cookie
   never records consent. Respect Global Privacy Control on the site and
   the tracker. Choose the shortest period that meets the site's need.
2. On the site API set `settings.identity_mode` to `persistent` and
   `settings.cookie_lifetime` to a duration. The same names go in
   `site.settings` in config. For example, on an existing Extended site
   with a 30-day choice and consent required, use
   `folkstats sites update store --identity-mode persistent --identity-lifetime P30D --require-consent true --respect-gpc true`.
   `sites show` displays both fields. Privacy refuses persistent identity
   and custom lifetimes. Its `P13M` default has no effect.
3. Put the script and collector on the page's own HTTPS origin. Follow
   the [proxy and cookie guidance](persistent-identity.md#proxy-rules).
   Keep cookies
   out of logs on every path of the host. A separate analytics subdomain
   or plain HTTP cannot use this feature.
4. Opt in on the tracker as well. A site requiring consent uses this tag
   on its own HTTPS origin, with its own public site key.

   ```html
   <script defer src="/script.js" data-site="mm_..." data-persistent data-require-consent></script>
   ```

   For the module use `persistent: true` and `requireConsent: true`.
   Have the site's consent tool call `folkstats.consent(true)` after
   permission, including on each new page and restored page. Until then
   a waiting tracker sends no page or visitor cookie. The first accepted
   page can establish the cookie. When the setting is undecided, a page
   accepted without a grant can use a provisional ID. A later grant can
   keep that page's session while it is still known to the same process.
   It cannot claim other sessions by matching network address. Set an
   explicit consent policy before use. With `require_consent: false` the
   site allows issuance on the first accepted page without a grant.

The cookie is host-only, `Secure`, `HttpOnly` and `SameSite=Lax` with
`Path=/`. It holds a random credential. Reports use a separate random
visitor ID. The server stores only a hash of the credential. Site and
host boundaries matter. A new hostname, blocked cookie, expiry, reset or
lost response can split a visit. The `ids()` checkout handoff on a
persistent site needs an active cookie. A backend page request uses a daily
ID and may count separately from a cookie-based page.

Use `P1D` through `P365D` for whole days or `P1M` through `P13M` for UTC
calendar months. The default and maximum is `P13M`. January 31 plus one
month ends on February's last day at the same UTC time. Returns never
extend the deadline. The server checks expiry on use. With jobs enabled,
the hourly cleanup removes expired credentials.

On withdrawal call `folkstats.consent(false)` and keep the refusal
in the site's consent tool. The tracker asks the collector to expire
and revoke the cookie. A failed request can leave it in place. Enforce
the refusal on subsequent visits as well. To disable persistent identity
for the whole site, set `identity_mode` to `cookieless` and remove
`data-persistent`. Re-enabling, changing lifetime, or changing either
consent or GPC policy invalidates previous credentials. Already stored
events, sessions and links remain, including in backups.

## Upgrade and changing course

Upgrade all processes together. Drain outstanding work and stop old
servers, workers and scheduled jobs. Apply the migration and replace
every replica, writer and job runner before creating any Privacy site.
Earlier binaries ignore the mode column and can expose visits or link
them to accounts. Once a Privacy site exists, never run an earlier
binary against that database, even during rollback or recovery. Restore
backups only with a version that enforces the mode.

Migration 0050 preserves every existing site as Extended, including
archived sites. It leaves visits, links, credentials and money in place.
Omitting the field on update preserves the mode. Repeating it is safe.
Changing it fails even on an empty site. An outstanding request, a queued
event or an issued credential could outlive a count of zero rows.

For a different mode, create a separate site with a new slug, its own
available hostname, new public key and separate scoped credentials.
Point the tracker and backend at the new site for future traffic.
Stop the old integration and revoke unneeded credentials. Keep past
reports on the original site. Never copy links or IDs between the two.
Archiving a site does not change mode or erase history.

## Counting and retention

Privacy stores event rows and session rows. Internally a keyed daily
hash groups the same site, client address and user agent. The address
and user agent are discarded. People sharing both can count as one.
A changed address or agent can count the same person twice. The salt
rotates at midnight UTC. An open session from yesterday can continue
with yesterday's ID across midnight when the gap is at most 30 minutes.
A longer gap starts a new session. There is no persistent browser ID.

Rows retain times, the internal daily and session IDs, cleaned page
and event data and derived labels. Rotation does not erase these rows.
Both modes use [daily retention](operations.md#native-retention-102)
with a default of 24 UTC calendar months for new sites. A site upgraded
without a window keeps native history until the owner chooses one.
Check the site policy and job health separately.
Restrict database and backup access. This window does not handle an
individual deletion request. Only an Extended site supports
[deletion and exclusion](operations.md#individual-requests-104). Imported aggregates (`#61`) stay
separate from these visits.
On a Privacy site a private directory in any imported label, including
a source or destination, rejects the entire affected batch before storage.
The revision cannot be activated with missing batches. Review the
source, remove the incomplete revision and prepare a new plan.

## Public labels in Privacy

- Use public hostnames and paths. No query values, click flags, fragments
  or referrer hosts are kept. A matching source rule may retain a fixed
  name such as Google. An unknown referral keeps its channel only.
  The collector uses click presence, recognized campaign signals and AI
  markers in memory to choose a fixed channel before discarding them.
  Earlier collectors can overstate [organic search](search-reports.md#native-outcomes).
- Cleaned paths must begin with a slash, fit 256 characters and use ASCII
  letters, digits, dot, underscore, tilde or hyphen in each segment.
  Empty interior segments, dot traversal, encoded data, long tokens,
  address or phone patterns and sensitive prefixes such as `/users/`,
  `/accounts/` and `/reset/` can cause the whole event to be dropped.
- An ordinary page view needs no declaration. Declare every custom event
  and property, even without strict mode. Use event names beginning with
  an ASCII letter, then letters, digits, underscore or hyphen, up to 48
  characters. Avoid identity and secret words, eight consecutive digits
  and long hexadecimal runs. Unknown fields drop the whole
  event, including a page request sent by a backend. The backend gets
  `dropped` with `invalid_event`, without any submitted field or value.
- Only string properties are allowed. A page may carry `page_id`.
  Events may carry `page_id`, `link_id` and `link_type`. Assign one
  stable public code per resource, such as `p_01` for the page and
  `l_02` for the link. After `p_` or `l_` use 1 to 15 ASCII letters
  or digits, subject to the same identifying-value checks. Use only
  `primary` or `secondary` for link type. Two people clicking the same
  link must send the same code. Never assign a code per person.

A format check cannot tell whether a short word or number refers to a
person. Exclude private routes, avoid personal labels and review every
declaration. Use exact filters on public dimensions. Partial matches,
referrer hosts, destinations and UTM dimensions are unavailable in
Privacy. The same label and filter rules apply to native, imported and
combined aggregate reports.

The funnel report returns `counting_unit` as `session` for Privacy
and `actor` for Extended. Privacy checks the current plan for event steps
and property filters. Forbidden paths such as `/users/42` and `/reset/*`
are unavailable even when requested through a funnel.

Browser identify is discarded with the ordinary empty 202, and the
checkout lookup returns null IDs. The server refuses authorized direct
account and transaction requests with 403, including retries. No part of a
mixed user event batch is accepted. A signed Stripe delivery is refused
before mapping even if a credential exists. Resolution jobs skip this
site. Missing revenue means unavailable, never evidence of zero sales.
The separate [daily sales path](daily-sales.md) takes a complete total
from the site's backend for a closed local date and currency. No visitor
or account data belongs in it. Totals have no automatic expiry. Even a
small group can disclose a purchase.
