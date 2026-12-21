# Stripe notes

Every fact about Stripe that the code relies on, with the page it was read
at and the date. The fake Stripe in `apps/server/src/testing/fake-stripe.ts`
implements what this file says, and nothing more. Change the two together.

A fact that was not read from Stripe's own pages is marked as an
assumption. Code is not written against a guess.

Started by `#29` on 2026-12-10. `#36` adds the fields of each event it maps
(one-off checkouts), `#264` subscription money, `#265` refunds, and `#42` what
it read about webhook endpoints, restricted keys and accounts on 2026-12-11.

## Signatures

Read at https://docs.stripe.com/webhooks (section "Verify webhook
signatures manually") and https://docs.stripe.com/events/manage-webhook-endpoints
(section "Resolve signature verification errors"), checked 2026-12-10.

- Every delivery carries a `Stripe-Signature` header. It is one line of
  entries separated by `,`. Each entry is a key, `=`, and a value.
- `t` is the time Stripe signed the delivery, in seconds since the Unix
  epoch. It is not the time of the event.
- `v1` is an HMAC with SHA-256, written in hex. It may appear more than
  once. A request is valid when at least one `v1` matches.
- `v0` is a fake signature that Stripe adds for sandbox events. It is not
  valid for verification and must be ignored.
- `secret`, `destination` and `payload` are optional debug entries. They are
  not covered by the HMAC and must never be used to authenticate.
- "Your integration must accept unknown entries and must not depend on a
  fixed entry count or order." Schemes other than `v1` are ignored to
  prevent a downgrade.
- The signed text is the value of `t` as a string, the character `.`, and
  the body exactly as received. The body must not be formatted, parsed or
  re-encoded first.
- The key is "an active endpoint signing secret". The secret starts with
  `whsec_`. That the whole string, prefix included, is the HMAC key was read
  in Stripe's Node library, which passes the secret through unchanged
  (https://raw.githubusercontent.com/stripe/stripe-node/master/src/Webhooks.ts,
  checked 2026-12-10). The docs do not say it in words.
- The expected signature is compared with every `v1` in constant time.
- The timestamp is checked only after a signature matches. Stripe's
  libraries allow 5 minutes by default. "Don't use a tolerance value of
  `0`", which switches the check off.
- Stripe signs every delivery again, so a retry carries a new `t` and a new
  signature.
- Each endpoint has its own secret, and the same endpoint in test and live
  mode has a different secret in each.
- When a secret is rolled, the old one can stay active for up to 7 days.
  During that time Stripe sends one `v1` for each active secret.

**What this tool does.** `apps/server/src/stripe/signature.ts` keeps `t` and
every `v1` and ignores every other entry, including `v0` and the debug
entries. An entry with no `=` is ignored. Two `t` entries, a `t` that is
not 1 to 12 digits, or no `v1` that is 64 hex characters is a malformed
header, and so is a header over 8192 characters. The tolerance is 5 minutes
in both directions, so a timestamp more than 5 minutes ahead of the
server's clock is refused too. Stripe's Node library checks only the age.
That is a choice of this tool, not a Stripe fact. A tolerance of 0 or less
cannot be configured. An empty HMAC key would let anyone sign, so a secret
shorter than 16 characters is refused when it is sealed and never matches.
The length of Stripe's secrets is not documented. **Assumption.** A real one
is far longer than 16 characters. A site stores one secret for each mode, which is
enough through a roll because Stripe signs with both secrets while the old
one is active.

## Delivery, retries and answers

Read at https://docs.stripe.com/webhooks (sections "Automatic retries",
"Manual retries", "Fix HTTP status codes", "Event ordering" and "Handle
duplicate events"), checked 2026-12-10.

- In live mode Stripe retries a failed delivery for up to three days with
  exponential back off. A sandbox event is retried three times over a few
  hours.
- A 2xx is success. Every 3xx is a failure ("We consider redirect responses
  to webhook requests as failures"), and so is every 4xx and 5xx.
- The endpoint should answer 2xx quickly, before any slow work.
- A failed event can be sent again by hand, from the Dashboard for 15 days
  and from the Stripe CLI for 30 days after it was created.
- Stripe does not guarantee the order of delivery. `created` is in seconds,
  so distinct events can share it, and it must not be used to order events
  or to find duplicates.
- The same event can be delivered more than once. "In some cases, two
  separate Event objects are generated and sent" for one change, and the
  way to find those is the id of `data.object` with the event's type.

**What this tool does.** A refusal before the event is verified is 400, so
Stripe retries it, in live mode for up to three days. A verified event that
cannot be used (another major version, a thin event, a mode that does not
match the secret) is also 400. Stripe retries it for those three days, and
after that only a resend by hand brings it back, from the Dashboard within
15 days or the Stripe CLI within 30. A verified event of a type no handler
takes is 200 and counted as `stripe_ignored`, because Stripe never sends it
again and nothing else would show that it came. A write that fails is 500,
so Stripe retries. A row that contradicts a stored row is answered 200
and counted, because a 409 would be retried for three days and every retry
would get the same answer. Rows are unique on the money object (`#14`), never
on the event id, so a replay and a second event object about the same money
write nothing twice. No event id is stored.

The largest event body Stripe sends is not documented. **Assumption.** No
snapshot event of the set this tool listens to is larger than 1 MiB. The
endpoint reads at most 1 MiB and refuses and counts a larger body.

**Assumption.** The body is sent with the content type `application/json`.
The endpoint also reads `text/plain`, as ingest does, and refuses any other.

## Bursts and addresses

Read at https://docs.stripe.com/events/manage-webhook-endpoints (section
"Handle events asynchronously") and https://docs.stripe.com/webhooks
(section "Verify events are sent from Stripe"), checked 2026-12-10.

- Deliveries can come in "a large spike", for example "during the beginning
  of the month when all subscriptions renew".
- Stripe sends webhook events from a set list of IP addresses, published at
  https://docs.stripe.com/ips.

Read at https://docs.stripe.com/ips (sections "Webhook notifications" and
"Downloading IP address lists"), checked 2026-12-11.

- The list of addresses webhook notifications "might come from" holds 15
  addresses, every one of them IPv4. No IPv6 address is listed. The same
  list is published at https://stripe.com/files/ips/ips_webhooks.txt.
- Stripe gives seven days' notice of a change to its addresses on its API
  announce mailing list.

The list, as read at https://stripe.com/files/ips/ips_webhooks.txt, checked 2026-12-11.
It is the same 15 addresses, in the same order, as the section "Webhook
notifications" of https://docs.stripe.com/ips on that day. The code holds
it in `apps/server/src/stripe/webhook-addresses.ts`, and a test fails when
the two differ.

```text
3.18.12.63
3.130.192.231
13.235.14.237
13.235.122.149
18.211.135.69
35.154.171.200
52.15.183.38
54.88.130.119
54.88.130.237
54.187.174.169
54.187.205.235
54.187.216.72
35.157.207.129
3.69.109.8
3.120.168.93
```

Read at https://docs.stripe.com/rate-limits (section "Rate limits"),
checked 2026-12-11.

- The global rate limit of the API is 100 requests a second for each
  account in live mode and 25 in a sandbox.

Read at https://docs.stripe.com/webhooks (section "Set up your endpoint"),
checked 2026-12-11.

- An account can register up to 16 event destinations.

How IPv6 is handed out, for the share of each /48 (`#243`), checked
2026-12-11.

- Hurricane Electric's free tunnel broker lists the "ability to get your own
  /48 prefix once your tunnel is up" (https://tunnelbroker.net). So anyone
  can hold a whole /48 at no cost.
- RIPE-690 (2017, https://www.ripe.net/publications/docs/ripe-690/)
  recommends a /48 for business customers and a /56 for residential ones,
  and describes a /48 for everyone as the simplest plan.
- AWS gives a VPC a /56 from its own pool, and a VPC may hold up to five
  IPv6 blocks from /44 to /60
  (https://docs.aws.amazon.com/vpc/latest/userguide/vpc-cidr-blocks.html).

How many deliveries Stripe sends to one endpoint at once is not documented.
**Assumption.** A spike is many deliveries in a short time, each a small body
read in milliseconds, so at most a few are being read at any moment, and
fewer than 4 from any one of Stripe's addresses.

**What this tool does.**

- At most 16 requests to the webhook read or hold a body at once from any
  client, for the whole server, the shared slots. One client address holds at
  most 4 of them. An IPv4-mapped IPv6 address counts as the IPv4 address it
  holds, and an IPv6 address counts by its /48, so one /48 holds at most 4
  however many addresses and /64s it has (`#243`). Both are decided before
  the body is read and before the site is looked up. The next request is
  answered 429 and counted as `stripe_busy` or `stripe_address_busy`, and
  Stripe retries it like any other failure.
- Beside them are 4 kept slots that only a client address on the list above
  can take (`#318`), so the server holds at most 20 bodies, which is at most
  20 MiB, and keeps at most 20 hashed addresses. An address on the list
  takes a kept slot first and a shared one when the kept slots are held.
  The share of 4 counts both together, so one of Stripe's addresses holds at
  most 4 in all, as before. 4 because it is one address's share, and the
  assumption above says fewer than 4 at once from one of Stripe's
  addresses. The kept slots are added, not carved out of the 16, so an
  address the list lacks meets exactly the slots and the share it met
  before.
- **A stale list.** Stripe gives seven days' notice of a change on its API
  announce list, and this tool fetches nothing, so the list changes with a
  release. Until then, an address Stripe adds is a stranger. It competes for
  the 16 shared slots with the share of 4, as every address did before the
  kept slots, and is never refused for not being on the list. An address
  Stripe drops can still take kept slots until a release removes it. If its
  cloud provider hands it to someone else, that holder can stall bodies and
  hold all 4 kept slots, which leaves Stripe where it was before the kept
  slots and no worse. Nothing shows yet when signed deliveries come from an
  address the list lacks (`#340`). The notice of a change comes from Stripe,
  on its API announce mailing list, and until `#340` an operator learns that
  the list is stale only by reading that notice.
- **The address is only as true as the proxy chain.** It comes from
  `clientAddress`, which reads `X-Forwarded-For` only from a peer on
  `METRICS_TRUSTED_PROXIES`, so a stranger cannot claim one of Stripe's
  addresses. Behind a proxy that is not trusted, every delivery looks like
  the proxy, so the kept slots do nothing and the rest is as before. If a
  translator maps Stripe into IPv6, the operator must confirm and
  [configure the /96](operations.md#ipv4-clients-on-an-ipv6-only-host)
  before its IPv4 address can match (`#329`).
- **An address is not a signature.** A kept slot only lets a body be read.
  The signature check is the same, and a body from one of Stripe's
  addresses with a wrong signature is refused with 400 and counted as
  before.
- A body must arrive within 2 seconds, not ingest's 5. A slow body is what
  holds a slot, and Stripe's bodies are small. That 2 seconds is enough for
  every real delivery is part of the assumption above.
- The address comes through the trusted-proxy code (`METRICS_TRUSTED_PROXIES`)
  and is reduced by the same function as in the ingest limits, which count an
  IPv6 address by its /64. It is held only as a keyed hash in memory while
  its body is in flight.
- Why the /48 and not the /56 or the /64. No real delivery comes over IPv6,
  because Stripe lists no IPv6 address, so a wide IPv6 share falls only on
  strangers. The /48 is the block the tunnel broker above hands out routed
  for free, and wider than the /56 a home line or an AWS network gets
  by default. It holds 256 /56s and 65,536 /64s, so a share for each /56 or
  /64 would let one free account fill every slot. The /48 is a price and not
  the boundary of one person. One person can open several tunnels, and an
  AWS network may hold up to five blocks as wide as a /44, which is sixteen
  /48s. Several /48s, like several IPv4 addresses, can still fill the
  server's 16 shared slots, and only the kept slots of `#318` are left for
  Stripe then. **If Stripe ever lists an IPv6 address for its
  webhook, the prefix is decided again**.
- **Assumption.** The operator's own tools that reach the route over IPv6,
  such as a forwarder run on a cloud host, share their /48's share with
  whoever else holds addresses in that /48, which at a cloud provider may be
  other customers.
- [Stripe's webhook list](https://docs.stripe.com/ips#webhook-notifications)
  contained IPv4 addresses when checked on 2026-12-17. If they reach the
  server inside a single public translation /96, the default IPv6 handling
  gives them one /48 share of 4 slots with every other client in it.
  `METRICS_TRANSLATION_PREFIXES` restores IPv4 handling only for listed
  networks, after proxy trust. Never include a network where a native
  IPv6 client could claim a translated address.
- An address that is not globally routable (private, loopback, link-local,
  carrier NAT, unique-local) has no share of its own and meets only the
  server's cap. That is what every client looks like behind a proxy that is
  not listed as trusted, and there the per-address protection is absent.

**What a stranger can still do.** No site id is needed. Any one segment after
`/v1/integrations/stripe/` takes a slot while its body is read, and the
server's host is on every page that loads the tracker. One address can hold
4 slots by sending bodies that stall until the time limit, which costs it about 2
requests a second to keep up. Four IPv4 addresses, or four IPv6 /48s, or one
address behind a proxy that is not trusted, can hold all 16 slots, and then
every delivery from an address that is not on the list is answered 429 for
as long as they keep it up. A delivery from an address on the list is still
read while a kept slot is free (`#318`). A public proxy that is not listed
as trusted, such as a CDN in front of the server, puts every client and
Stripe on the proxy's own addresses, and then Stripe shares a share with
whoever comes through the same proxy address, or the same /48 of it over
IPv6. Stripe retries a refused
delivery for up to three days in live mode. A delivery refused for longer
than that is lost to this tool unless someone resends it by hand, from the
Dashboard within 15 days of the event or with the Stripe CLI within 30.
Each refusal is counted, so `GET /v1/drops` shows when this happens.

**What a stranger can do through Stripe** (`#318`). Stripe's addresses deliver
for every Stripe account. Anyone with an account can point a webhook
endpoint of their own at this URL, and Stripe then sends their events here
from the addresses on the list, so they take kept slots. Their events are
signed with their own secret, so each is refused with 400 and counted, as
`stripe_bad_signature` for a site that exists. What they cannot do is
stall the body, because Stripe sends it. But a slot is held from before
the body is read until the answer is made, and for a delivery with a wrong
signature that includes the site lookup and the secrets lookup in Postgres,
which always run before the check (a path that is not a site id skips
them). For a correctly signed delivery it includes the revenue writes too.
The body's 2 second limit covers none of that. The database part is bounded
only by the pool, 10 connections and a wait of up to 5 seconds, so the
slower the database, the fewer deliveries it takes to keep the kept slots
full. `#351` is to release the slot once the signature is checked.

**Assumption, not measured, on an idle database.** A wrongly signed
delivery holds its slot for a few milliseconds, mostly those two lookups,
so holding all 4 kept slots at every moment needs on the order of a
thousand deliveries a second. One account may be enough for that. Its
events come from calls on its own account, limited to 100 a second in live
mode and 25 in a sandbox, but it can point all 16 of its event destinations
at this route (any site path works), so each event is up to 16 deliveries,
about 1,600 a second from one live account before counting calls that make
several events, Stripe's retries of each refused delivery, or more
accounts. Whether Stripe delivers that fast to one host is not known. So
against someone who sends through Stripe the kept slots are a price and
not a wall, and they protect against strangers who do not.

The share of 4 applies inside the kept slots too, and one of Stripe's
addresses can hold all 4 of them. A smaller share there would not slow a
stranger who sends through Stripe, because Stripe picks the address, and it
would refuse a real burst from one address sooner.

So the kept slots promise one thing. A stranger who does not send through
Stripe cannot take one, as long as `METRICS_TRUSTED_PROXIES` names the
proxies in front of the server and nothing else. They do not promise that
Stripe is never refused. More than 4 deliveries at once from Stripe while
strangers hold the shared slots, traffic sent through Stripe by other
accounts, an address the list lacks, a proxy that is not trusted and a host
behind an unconfigured translator can each still end in a 429, which Stripe retries.

## API versions

Read at https://docs.stripe.com/api/versioning,
https://docs.stripe.com/api/events/object and https://docs.stripe.com/webhooks
(section "API versioning"), checked 2026-12-10.

- A version is a date and the name of a major release, such as
  `2026-11-18.endive`. That was the current version on 2026-12-10.
- Since `2024-09-30.acacia`, a version is released every month with no
  breaking changes, and a new major release, which starts with breaking
  changes, comes twice a year. "You can safely upgrade to any monthly
  release without updating your code."
- A webhook event uses the API version set when its endpoint was created,
  and otherwise the account's default version.
- The event's `api_version` is "the Stripe API version used to render
  `data` when the event was created". It is nullable.
- An event is never changed after it is created, so a later upgrade of the
  account does not change events already made.

**The pinned version.** The adapter is written against `2026-11-18.endive`
(`STRIPE_API_VERSION` in `apps/server/src/stripe/version.ts`). It accepts an
event whose `api_version` is any version of the `endive` major release,
because monthly releases have no breaking changes. An event of another major
release, older or newer, or with no version, is refused with 400 and counted
as `stripe_unsupported`. Stripe retries it for up to three days in live
mode. The owner fixes the endpoint's version, and the events refused for
longer than that are sent again by hand. A
move to the next major release is a change to `version.ts`, to the handlers
of `#36` and to this file, in one pull request.

## Snapshot and thin events

Read at https://docs.stripe.com/webhooks (sections "Create an event
destination" and "Create a handler") and https://docs.stripe.com/upgrades
(section "Update your event destinations"), checked 2026-12-10.

- A snapshot event carries the object as it was when the event happened, in
  `data.object`, and has `"object": "event"`.
- A thin event carries no object. The handler has to call Stripe's API to
  fetch it. Thin events are unversioned, and Stripe now recommends them for
  new destinations.
- New destinations are created through `POST /v2/core/event_destinations`,
  where `event_payload` chooses `snapshot` or `thin`, and a snapshot
  destination's `snapshot_api_version` can only be set when it is created.

**What this tool does.** The adapter takes snapshot events only. Mapping a
thin event would need a call to Stripe with a key on every webhook, which
puts the network and a key on the path of every payment. A body whose
`object` is not `event` is refused as `stripe_unsupported`. `#42` creates a
snapshot destination with the pinned version.

## The event envelope

Read at https://docs.stripe.com/api/events/object, checked 2026-12-10.

| Field | Type | Used for |
|---|---|---|
| `id` | string | Nothing is stored. Read so the envelope is known to be an event |
| `object` | `"event"` | Telling a snapshot event from anything else |
| `api_version` | string or null | The version check above |
| `created` | seconds since the epoch | The time of a checkout's money (`#36`). Never used for order |
| `data.object` | object | What a handler of `#36` maps. Untrusted text |
| `livemode` | boolean | Which side the money goes on, and checked against the mode of the secret that verified the request |
| `type` | string | Which handler runs |

Other fields (`account`, `context`, `pending_webhooks`, `request`) are not
read.

## The mapping, and what it cannot see

Read on 2026-12-10 for `#36`, at the pinned version `2026-11-18.endive`. The
mapping is split in three (`#36` one-off checkouts, `#264` subscription money,
`#265` refunds and disputes). This section holds what every slice relies on.
Each decision the agent made without the owner is marked "decided on the
agent's recommendation on 2026-12-10, the owner can overrule".

- **An invoice event carries no payment intent or charge.** Since
  `2025-03-31.basil` the invoice has no `payment_intent` or `charge` field,
  and the charge and the payment intent have no `invoice` field. The link is
  the InvoicePayment object, which the invoice holds in `payments`, and
  `payments` is "includable (not returned by default)", so it is never in a
  snapshot event. Read at https://docs.stripe.com/api/invoices/object and
  https://docs.stripe.com/changelog/basil/2025-03-31/add-support-for-multiple-partial-payments-on-invoices.
  The only event that names both an invoice and its payment is
  `invoice_payment.paid`, whose object has `invoice`, `payment.type`,
  `payment.payment_intent` or `payment.charge`, `amount_paid` and
  `currency` (https://docs.stripe.com/api/invoice-payment/object). So a
  refund of a subscription invoice finds its invoice only through a stored
  link from that event (`#336`).
- **A refund** names `charge` and `payment_intent`, both nullable, and has
  `amount`, `currency`, `status` (`pending`, `requires_action`,
  `succeeded`, `failed`, `canceled`) and its own `metadata`. It has no tax
  amount and no invoice (https://docs.stripe.com/api/refunds/object).
  `charge.refunded` "Occurs whenever a charge is refunded, including partial
  refunds", and the charge's `amount_refunded` is a running total whose
  `refunds` list is not included by default
  (https://docs.stripe.com/api/charges/object,
  https://docs.stripe.com/api/events/types). The money of a refund is one
  row per refund id, plus its reversal if it fails or is canceled (`#338`).
- **A refund includes tax.** Managed Payments says "the refund includes any
  sales tax the customer paid"
  (https://docs.stripe.com/payments/managed-payments/how-it-works). The row
  stores amounts without tax, and neither a refund nor a dispute says what
  part is tax. The owner decided on 2026-12-11 (`#265`, D2 option B) that a
  refund is scaled by its payment's figures, see "Refunds" below.
- **A checkout event carries no line items.** `line_items` is "includable
  (not returned by default)", and Stripe's fulfillment guide retrieves the
  session with `line_items` expanded
  (https://docs.stripe.com/checkout/fulfillment.md?ui=full-page). The
  webhook makes no call to Stripe, so a one-off checkout stores no product,
  and the per-site filter cannot be a product there. An invoice carries its
  lines, each with `pricing.price_details.price` and
  `pricing.price_details.product`
  (https://docs.stripe.com/api/invoices/line_item), which `#264` reads. A
  refund and a dispute carry no product.
- **No mapped event carries customer metadata.** The checkout session's
  `customer` is an id, not expanded, and neither the session nor the
  invoice holds the customer's metadata. An invoice holds
  `parent.subscription_details.metadata`, "an immutable snapshot of the
  subscription metadata at the time of invoice finalization", and
  `parent.subscription_details.subscription`
  (https://docs.stripe.com/api/invoices/object?query=parent). So the account
  id is read from `client_reference_id`, a checkout metadata key, or a
  subscription metadata key (`#264`), and not from customer metadata (D4,
  decided on the agent's recommendation on 2026-12-10, the owner can
  overrule).
- **Delayed payment methods** report success with
  `checkout.session.async_payment_succeeded` and failure with
  `checkout.session.async_payment_failed`, both on the session. "Delayed
  payment methods generate a checkout.session.async_payment_succeeded event
  when payment succeeds later"
  (https://docs.stripe.com/checkout/fulfillment.md?ui=full-page).
- **`billing_reason`** "Indicates the reason why the invoice was created",
  with the values `subscription_create`, `subscription_cycle`,
  `subscription_update`, `subscription_threshold`, `subscription` (before
  May 2018), `manual`, `quote_accept`,
  `automatic_pending_invoice_item_invoice` and `upcoming`
  (https://docs.stripe.com/api/invoices/object). It is set when the invoice
  is made. That it never changes later is read from that wording, and is
  not stated outright. `#264` maps one invoice to one type from it alone.
- **An invoice's amounts.** `total`, `total_excluding_tax` (nullable,
  "including all discounts but excluding all tax"), `amount_paid`,
  `amount_due` (which a customer's credit balance can lower) and `currency`.
  `invoice.paid` also fires when an invoice is marked paid out of band, and
  since basil `amount_paid` includes out of band payments. Whether an invoice
  was paid out of band is in `amount_paid_off_stripe`, which is includable
  only. `#264` stores `total_excluding_tax` (D8, decided on the agent's
  recommendation on 2026-12-10, the owner can overrule). **Known limit.** A
  snapshot cannot tell an invoice paid out of band from one paid through
  Stripe, so both count.
- **Which invoices count.** A Checkout payment with invoice creation on also
  makes an invoice, so counting every paid invoice would count that payment
  twice. `#264` counts invoices with a subscription parent only and counts the
  others under a reason (D7, decided on the agent's recommendation on
  2026-12-10, the owner can overrule). `#36` needs only that a one-off
  checkout is counted once, which keying it on its payment intent gives.
- **Disputes.** `charge.dispute.created` fires for inquiries too, whose
  status starts with `warning_` and which move no money. Funds move with
  `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`, and
  `charge.dispute.closed` fires for `won`, `lost` and `warning_closed`. A
  lost dispute can become a late win. The disputed amount "might be lower or
  higher than the amount of the original charge", and one payment can have
  several disputes (https://docs.stripe.com/api/disputes/object,
  https://docs.stripe.com/disputes/how-disputes-work). `#337` maps the funds
  events.
- **Merchant of record.** Stripe Managed Payments works with Checkout and
  Payment Links only, turns Adaptive Pricing on by default, withholds
  indirect tax and reports it inside the fee, handles disputes itself, and
  may refund a customer without asking the seller
  (https://docs.stripe.com/payments/managed-payments,
  https://docs.stripe.com/payments/managed-payments/how-it-works). Whether
  the event set, the amount fields or `presentment_details` differ on the
  events is not documented there. **Unverified** until the owner's
  test-mode check (`#267`).
- **What the webhook does not have yet.** Until `#36` the route wrote without
  the site's lookback and without the link of a paid user's checkout
  session. Since `#36` both doors share `writeRevenue`.

## Checkout Sessions

Read at https://docs.stripe.com/api/checkout/sessions/object and
https://docs.stripe.com/api/checkout/sessions/create, checked 2026-12-10.

| Field | What the mapping does with it |
|---|---|
| `object` | Must be `checkout.session`, or the event is `stripe_unmappable` |
| `mode` | `payment` is money. `subscription` moves no money, since its money comes on its invoices, and keeps its account id and ids for its first invoice (`#264`, see "Invoices"). `setup` is `stripe_no_money` |
| `subscription` | The subscription a `subscription` mode session made, the key of the link its first invoice reads (`#264`) |
| `payment_status` | `paid` is money. `unpaid` is `stripe_unpaid` (a delayed method reports later). `no_payment_required` is `stripe_no_money` |
| `payment_intent` | The key of the row, a string id. "The ID of the PaymentIntent for Checkout Sessions in `payment` mode." A refund names it too |
| `amount_total` | "Total of all items after discounts and taxes are applied." Nullable. It includes shipping (`total_details.amount_shipping` is a part of it), so the stored amount is without tax and with shipping. The owner confirmed inclusion of shipping on 2026-12-13 (`#267`). The Managed Payments sandbox comparison remains open |
| `total_details.amount_tax` | Subtracted from `amount_total`, so the row holds the amount without tax |
| `currency` | Three letters in lower case, see "Currencies and amounts" |
| `customer` | The row's `customer_ref`, an id or null. Never expanded in an event |
| `client_reference_id` | "The maximum length is 200 characters." The account id when the site says so, or the checkout ids of `#54` when it has the form `mm1_<visitor>_<session>`. Never the account id of a session a Payment Link made, nor of a subscription checkout (`#264`), see below |
| `payment_link` | Whether a Payment Link made the session. Only that it is set is read |
| `metadata` | A map of strings. The site tag `mm_site`, the checkout ids `mm_visitor_id` and `mm_session_id`, and the account id under the site's key |
| `line_items` | Not in an event, so no product is stored |
| `customer_details`, `custom_fields` and other free text | Never read |

- The session and its payment intent are in the integration currency even
  when the customer paid in another one. "The Checkout Session and the
  underlying PaymentIntent objects reflect what your customer paid in your
  integration currency and amount", and the paid currency is in
  `presentment_details`, which is not read
  (https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing.md?payment-ui=stripe-hosted).
- `occurred_at` is the event's `created`, when the payment completed. It
  orders nothing, and a second event about the same payment never changes
  the stored time.
- **Assumption.** A session in `payment` mode whose status is `paid` always
  has a `payment_intent`. One without is counted as `stripe_unmappable`.
- **Assumption.** `total_details` is present on a completed session. One
  without is counted as `stripe_unmappable`, and the tax is never taken to
  be zero.

- **A Payment Link's `client_reference_id` comes from its URL.** "If you
  add this parameter to your payment link, it's sent in the
  checkout.session.completed webhook", and it "can be composed of
  alphanumeric characters, dashes, or underscores, and be any value up to
  200 characters. Invalid values are silently dropped"
  (https://docs.stripe.com/payment-links/url-parameters, checked
  2026-12-10). Anyone who has the link can change the URL, and a live
  payment with an account id links its checkout session to that account
  (`#18`). So the mapping never reads an account id from the
  `client_reference_id` of a session whose `payment_link` is set, and counts
  it as `stripe_user_id_from_link`. A ref of `#54` there is still read as the
  checkout ids, which count only when they name a stored session of the
  site.

- **Two more places where a page sets `client_reference_id`.** The pricing
  table's `client-reference-id` attribute, "Since the pricing table is
  embedded on your website and is accessible to anyone"
  (https://docs.stripe.com/payments/checkout/pricing-table, checked
  2026-12-10). A pricing table sells subscriptions only ("The pricing table
  supports subscription business models"). The Checkout Session has no
  field that says a pricing table made it
  (https://docs.stripe.com/api/checkout/sessions/object, checked
  2026-12-10, `payment_link` names a Payment Link and nothing else). So
  `#264` never reads the `client_reference_id` of a subscription checkout as
  an account id, and counts one as `stripe_user_id_from_page` beside the
  checkout. A ref of `#54` there is still read as the checkout ids. Decided
  on the agent's recommendation on 2026-12-10, the owner can overrule.
  And the buy button's `client-reference-id` attribute. A buy button is
  made from a Payment Link ("Use Payment Links to create an embeddable buy
  button") and can sell a one-off product
  (https://docs.stripe.com/payment-links/buy-button, checked 2026-12-10).
  **Assumption.** A session a buy button makes carries `payment_link`, so
  the rule above leaves its account id unread. The page does not say it. If
  it is wrong, a visitor could put an account id on a one-off checkout of a
  site that reads `client_reference_id`, and `#267` checks it on a real
  account.
- **A value shaped like a ref is never an account id.** A
  `client_reference_id` that starts with `mm1_`, once spaces around it are
  trimmed and in any case, is read only as the checkout ids of `#54`. A
  broken one is counted as `stripe_checkout_ids_unusable` and never stored
  as an account id. That is all the guard does. It does not make the page's
  `mm-ids` header safe. A visitor can send any text in it, such as
  `acct_42`, and a backend that copies the header raw into the field the
  account id is read from stores that text as the account id. A backend
  passes the header through `checkoutIds` or `decodeCheckoutRef` and never
  copies it raw. A ref inside a longer value, such as `order-7 mm1_...`,
  stays an account id, because nothing can tell it from a real one.

## Metadata

Read at https://docs.stripe.com/metadata, checked 2026-12-10.

- At most 50 keys. A key is at most 40 characters and "Brackets (`[` `]`)
  can't be included in keys". A value is at most 500 characters.
- "An object's metadata doesn't automatically copy to related objects", with
  exceptions. A Payment Link's metadata copies to its Checkout Session, a
  subscription's to each invoice's `parent.subscription_details.metadata`,
  and `payment_intent_data.metadata` and `subscription_data.metadata` on a
  Checkout Session set the metadata of the payment intent and the
  subscription.
- **An empty value.** Checked 2026-12-11. The `metadata` parameter of
  https://docs.stripe.com/api/checkout/sessions/create says "Individual keys
  can be unset by posting an empty value to them", and
  https://docs.stripe.com/metadata says to pass a key "with an empty string
  as the value to remove the key from the metadata", in an update. Neither
  says in so many words what an empty value sent when a session is created
  looks like in its event. That it is left out of the event, as an unset
  key, is an assumption read from those sentences and not seen in a live
  event. The adapter does not depend on it. `metadataValue` in
  `apps/server/src/stripe/checkout-session.ts` takes an empty value as no
  value, so an empty `mm_site` reads as no tag either way, and the Node
  SDK's `checkoutMetadata` never writes an empty value.
- A metadata value is untrusted text written by the site's backend or a
  Payment Link. The mapping reads only the keys it names, from the map's own
  keys, and never stores a value except the account id, which is held to the
  rules of a user id.

**This tool's choice.** A site's `account_id_key` is 1 to 40 letters,
digits, underscores, dots, colons and dashes, so it can never carry markup,
and it cannot be `mm_site`, `mm_visitor_id` or `mm_session_id`.

## The site tag

Decided on the agent's recommendation on 2026-12-10, the owner can overrule
(D3). One Stripe account can serve several sites, and each site's endpoint
receives every event of the account. A checkout names its site with `mm_site`
in its metadata, holding the site's public key
(`CHECKOUT_SITE_METADATA_KEY` in `packages/core/src/checkout.ts`, beside
the checkout ids of `#54`). A tag that
names another site is counted as `stripe_other_site`. A site with
`require_site_tag` counts a checkout with no tag as `stripe_untagged`. The
tag only chooses among sites. A row is only ever written for the site whose
webhook address and signing secret verified the event. The recipes in
`docs/checkout.md` set it with the Node SDK's `checkoutMetadata` (`#266`),
which adds it only for a value in the form the server makes a site key.
For an invoice the tag is `mm_site` in `parent.subscription_details.metadata`,
the snapshot of the subscription's metadata that `subscription_data.metadata`
set at checkout (https://docs.stripe.com/metadata, checked 2026-12-10).
Without a tag, a site that names `products` in its `stripe` setting takes an
invoice when one of its lines names one of them as
`pricing.price_details.product` or `pricing.price_details.price`, and counts
any other invoice as `stripe_other_product` (`#264`). A one-off checkout
carries no lines, so such a site counts an untagged one-off checkout as
`stripe_untagged`. A subscription checkout carries no lines either, and is
kept as a link without a tag, which only an invoice that is the site's ever
reads. The checkout ids are read
with `#54`'s own decoder (`decodeCheckoutRef` and `CHECKOUT_METADATA_KEYS`).

## Invoices

Read at https://docs.stripe.com/api/invoices/object,
https://docs.stripe.com/api/invoices/object?query=parent,
https://docs.stripe.com/api/invoices/object?query=lines and
https://docs.stripe.com/api/events/types, checked 2026-12-10. Mapped by
`apps/server/src/stripe/invoice.ts` (`#264`).

| Field | What the mapping does with it |
|---|---|
| event `invoice.paid` | "Occurs whenever an invoice payment attempt succeeds or an invoice is marked as paid out-of-band." The only invoice event mapped. `invoice.payment_succeeded` stays `stripe_ignored` |
| `object` | Must be `invoice`, or the event is `stripe_unmappable` |
| `id` | The key of the row. A refund finds it through the payment link (`#336`) |
| `parent` | Null, or of type `quote_details`, is `stripe_not_subscription_invoice` (D7). A one-off Checkout payment with invoice creation on makes such an invoice, and its money is the session's row |
| `parent.subscription_details.subscription` | The row's `subscription_ref` and the key of the checkout's link |
| `parent.subscription_details.metadata` | "Becomes an immutable snapshot of the subscription metadata at the time of invoice finalization." The site tag, the checkout ids, and the account id under the site's key with `subscription_metadata` |
| `billing_reason` | "Indicates the reason why the invoice was created." The type, from it alone. `subscription_create` is a `payment`. `subscription_cycle`, `subscription_update`, `subscription_threshold` and `subscription` ("Applies to subscriptions from before May 2018") are a `renewal`. Any other is `stripe_unmappable` |
| `status` | Must be `paid` |
| `status_transitions.paid_at` | The row's `occurred_at`, the same in every event about the invoice. **Assumption.** A paid invoice always has it. One without is `stripe_unmappable` |
| `total_excluding_tax` | "The integer amount in the smallest currency unit representing the total amount of the invoice including all discounts but excluding all tax." Nullable. The amount (D8, decided on the agent's recommendation on 2026-12-10, the owner can overrule). Null or below zero is `stripe_unmappable`. **Assumption.** That it can be below zero, for a proration credit, was not read in the docs |
| `currency` | Lower case, see "Currencies and amounts" |
| `customer` | The row's `customer_ref`, through which a renewal inherits the first payment's snapshot (`#18`) |
| `lines.data[].pricing.price_details.price` and `.product` | The products the site's filter reads, and the first price is the row's `product_ref`. `lines` is a list with `has_more`. How many lines a snapshot holds is not documented. **Assumption.** A subscription invoice's own lines fit on the first page |
| `customer_email`, `customer_name`, line descriptions and other free text | Never read |

- **One invoice, one type.** `billing_reason` "Indicates the reason why the
  invoice was created", so it does not change, and every event about one
  invoice gives it one type. That it never changes is read from that
  wording and is not stated outright.
- **A zero-amount invoice**, as in a trial, is stored with amount 0 and adds
  nothing to a sum. A trial's later first charge is a `subscription_cycle`
  invoice, a `renewal`.
- **Known limit.** An invoice marked paid out of band fires `invoice.paid`
  and cannot be told apart in a snapshot, because `amount_paid_off_stripe`
  is includable only. It is stored like any paid invoice.
- **Who can write a subscription's metadata.** The seller's backend, through
  `subscription_data.metadata` at checkout, or the seller on a Payment Link
  or a quote. A buyer cannot. The Payment Link URL parameters are the UTM
  codes and `client_reference_id`, with no metadata parameter
  (https://docs.stripe.com/payment-links/url-parameters), and the pricing
  table's attributes are `pricing-table-id`, `publishable-key`,
  `client-reference-id`, `customer-email` and
  `customer-session-client-secret`, with no metadata attribute
  (https://docs.stripe.com/payments/checkout/pricing-table), both checked
  2026-12-10. So an account id read from subscription metadata comes from
  the seller.
- **Order with `checkout_metadata`** (review of `#264`). The account comes
  only through the checkout. A first invoice whose link is not stored yet
  carries none of its own ids either, so it never resolves on its ids alone
  before the account comes, and the link or the checkout's fill brings both
  together. Both orders then end with the same basis, touches, link and
  customer snapshot. Such an invoice holds the session its own ids name
  aside (`#277`), checked against the site's stored sessions as any explicit
  ids are, in `held_session_id`, which no rule of attribution reads. The
  checkout's fill uses the held session with the account, before the
  checkout's own ids, as the invoice's own ids go before the link's in the
  other order. With `subscription_metadata` the account and the ids arrive
  together on the invoice, and no order matters.
- **The link is deleted** once its first payment holds what it said, when an
  invoice of its subscription is counted for another site, another product
  or as untagged, and by the job `old_stripe_links` 21 days after it was
  stored. Stripe makes the first invoice with the subscription, a bank debit
  or a voucher "can take 2-14 days to confirm"
  (https://docs.stripe.com/payment-links/url-parameters, checked
  2026-12-10), and in live mode Stripe retries a failed delivery for up to
  three days ("Delivery, retries and answers" above). That is 17 days, and
  four days of margin make 21. When another product's invoice comes before
  its checkout, the checkout's link is kept until the job deletes it or a
  replay of that invoice does, so it is bounded by the job.
- **Billing reasons not mapped.** `manual`, `quote_accept` and
  `automatic_pending_invoice_item_invoice` on a subscription's invoice are
  real money, and the documentation does not say whether each is a first
  payment or a renewal. Counted as `stripe_unmapped_invoice_reason`, and on
  the owner's list (`#267`).
- **The tag before the products.** A site that requires the tag never takes
  an untagged invoice, whatever else it names, and the schema refuses
  `products` with `require_site_tag`. Once any site on a shared account
  names products, every site on it must name its products or require the
  tag, or an untagged invoice is stored twice. `#272` is the check.
- **The first payment and its checkout** (D6, decided on the agent's
  recommendation on 2026-12-10, the owner can overrule). A subscription
  checkout's session holds the account id (under the site's key with
  `checkout_metadata`) and the checkout ids, and its first invoice holds
  neither unless `subscription_data.metadata` copied them. So the checkout's
  event keeps them in `stripe_subscription_checkouts`, keyed on the site, the
  mode and `subscription`, the first link kept. The first invoice reads it.
  When the invoice came first, the checkout's event reads the stored first
  payment and sends it again with them, and the revenue store's repeat
  fills what the row lacks. The checkout keeps the link before it reads the
  row, and the invoice reads the link again after its row is written, so
  two events that arrive at once never both miss each other.
- **Renewals carry no account id and no checkout ids.** They find the
  customer and inherit its snapshot (`#18`). A renewal delivered before its
  subscription's first payment finds no snapshot and stays unattributed
  until late resolution (`#24`).
- **A first invoice whose checkout never comes** is stored unattributed, a
  visible row, holding its own checkout session aside (`#277`). Four days
  after the server received it, the hourly pass of late resolution (`#24`)
  moves the held session into `session_id` and resolves the row on it by
  the usual rules, so it ends as a checkout with the ids and no account
  would have in order. Four days is the three days of retries above and a
  day of margin (decided on the agent's recommendation on 2026-12-11, the
  owner can overrule). A row attributed by then only loses the held
  session. A checkout resent by hand after the hold, from the Dashboard
  within 15 days or the CLI within 30, finds the row resolved on the
  session, fills the account and changes nothing on its attribution, as any
  repeat of a row with a basis. Its renewals inherit the session's snapshot,
  and no recompute repairs it, because late resolution never changes an
  attributed row. Nothing an operator can run changes that, short of a
  decision of the owner. Before the hold ends, the checkout's fill links the
  account to the held session, never to a session only the checkout's own
  ids named, as in the other order. A checkout of the same subscription whose
  ids name another session than the invoice's own is then a conflict, as on
  any row that holds a checkout session.

## Invoice payments

The references checked for `#336` on 2026-12-11 were
https://docs.stripe.com/api/invoice-payment/object,
https://docs.stripe.com/api/events/types and
https://docs.stripe.com/invoicing/partial-payments. The mapping is
`apps/server/src/stripe/invoice-payment.ts`.

- `invoice_payment.paid` carries an `invoice_payment`. Only `status` of
  `paid`, `payment.type` of `payment_intent`, and distinct, unexpanded
  ids in `payment.payment_intent` and `invoice` make a link. Each such
  delivery counts `stripe_invoice_payment`. The invoice is the money.
  The event's amount, currency, default flag and timestamps do not
  override the invoice. The event envelope gives the mode.
- A charge is supplied when there is no payment intent. A refund without
  a payment intent cannot use that link. Charge and payment record links,
  other statuses and malformed objects count `stripe_unmappable`.
- One payment intent can pay more than one invoice. Its allocation
  `amount_paid` can be below `amount_requested`. The refund does not say
  which allocation to reduce. Several payments can also pay one invoice.
  Partial payment is available for subscriptions using `send_invoice`
  and was in private preview for automatic collection at the check.
- **Assumptions.** An unsuccessful attempt never sends this paid event.
  A one-off checkout with invoice creation may send it too, so a payment
  stored under the intent wins over any invoice link.

## Refunds

Read on 2026-12-11 for `#265` at https://docs.stripe.com/api/refunds/object,
https://docs.stripe.com/refunds, https://docs.stripe.com/api/events/types
and
https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing.md?payment-ui=stripe-hosted.
Mapped by `apps/server/src/stripe/refund.ts` (`#265`, `#336`).

| Field | What the mapping does with it |
|---|---|
| event `refund.created` | "Occurs whenever a refund is created." Its object is the refund |
| event `refund.updated` | "Occurs whenever a refund is updated", for example when it succeeds or gets a reference number. Mapped as `refund.created` is |
| event `refund.failed` | A failed refund. Mapped by the same status rule as `refund.updated` (`#338`) |
| `object` | Must be `refund`, or the event is `stripe_unmappable` |
| `id` | The key of the refund and any reversal. Their movement types distinguish them |
| `status` | `pending`, `requires_action`, `succeeded`, `failed` or `canceled`, nullable. `succeeded` is money. `pending` and `requires_action` are `stripe_refund_not_succeeded`. `failed` and `canceled` write a refund and a reversal. Anything else is `stripe_unmappable` |
| `payment_intent` | "ID of the PaymentIntent that's refunded", nullable. A one-off payment's id (`#36`), or the key for looking up the invoice (`#336`). A refund with none is `stripe_unmappable` |
| `amount` | "Amount, in the smallest currency unit." It includes tax (see "The mapping, and what it cannot see"). Kept as `amount_with_tax_minor`, and scaled into `amount_minor` |
| `currency` | Lower case, see "Currencies and amounts" |
| `created` | The row's `occurred_at`, the same in every event about the refund, and the first key of the order a payment's refunds are scaled in |
| `charge`, `customer`, `balance_transaction`, `destination_details` | Not read. The payment intent names the payment, and a refund takes its payment's attribution |
| `description`, `reason`, `metadata`, `receipt_number`, `instructions_email` | Free text or values a person set. Never read |
| `presentment_details` | Not read, see the currency below |

- **Several refunds, never more than the charge.** "You can issue more than
  one refund against a charge, but you can't refund a total greater than
  the original charge amount" (https://docs.stripe.com/refunds).
- **`charge.refunded` is not money.** "Sent when a charge is refunded,
  including partial refunds. Listen to `refund.created` for information
  about the refund." It is not taken, and a charge's running
  `amount_refunded` is never read. `charge.refund.updated` is deprecated
  in favour of `refund.updated` (https://docs.stripe.com/refunds, "Refund
  events").
- **The currency.** Under Adaptive Pricing "You can issue a refund in your
  integration currency, and Stripe refunds your customer in the currency
  they used to make the payment. The refund uses the same exchange rate as
  the original transaction", and the session and its payment intent are in
  the integration currency, which is what the payment row stores. So a
  refund is in its payment's currency. One in another currency is held and
  never converted.
- **A refund can fail after it succeeded.** "A refund can fail if the
  customer's bank or card issuer can't process it ... the bank returns the
  refunded amount to Stripe ... This process can take up to 30 days", and
  then the refund's status "transitions to `failed`". For a refund that
  needs the customer's bank details, the table under "Refunds that require
  action" shows `succeeded` going back to `requires_action` when the bank
  returns the funds, and ending `failed` when the customer does not answer.
  Stripe sends `refund.failed` ("Occurs whenever a refund has failed"). A
  pending card refund that the balance cannot cover fails after 45 days
  with `insufficient_funds`. Some card refunds can be canceled in the
  Dashboard within 30 minutes. **Mapping decision (`#338`).** All three event
  types use the snapshot's status. Failure or cancellation records a
  `refund` and `refund_reversed` at the refund's own `created` time, whether
  or not a success was ever seen. This corrects the refund period, even
  when a failure arrives weeks later. The pair says nothing about when
  the bank returned the money. A later delivery of a success does not
  remove the reversal. A temporary `requires_action` leaves both rows
  alone. See the transaction and rounding rules in `docs/architecture.md`.
- **How late a refund can come.** Stripe's refund pages name no limit.
  **Assumption.** A refund more than 400 days after its payment is rare,
  which is how long a site keeps the payment intents it counted as another
  site's (see below).

**What this tool does** (D2 option B, decided by the owner on 2026-12-11).

- A refund that has succeeded is stored with `amount_with_tax_minor` as
  Stripe sent it and `amount_minor` scaled by its payment's ratio of the
  amount without tax to the total with tax, marked as estimated when that
  is not exact. The arithmetic, the order and the table of exact and
  estimated rows are under "D2, the tax of a refund" in
  `docs/architecture.md`, and the code is `apps/server/src/refund-scale.ts`.
- The payment's total with tax is stored from `#265` on, `amount_total` of a
  one-off checkout and `total` of an invoice. A total below the invoice's
  `total_excluding_tax`, which the docs do not say can happen, is left out
  and the money is stored all the same.
- A refund whose payment is not stored, has no total with tax, or is in
  another currency is held in `revenue_held_refunds`, answered `held`, and
  counted by `GET /v1/sites/{id}/revenue/states`. It is stored in the
  transaction that stores its payment or fills the payment's figures. A
  payment from before the install, or stored before `#265`, gets them when
  the payment is sent to `POST /v1/revenue` again with provider `stripe`,
  its payment intent and `amount_with_tax_minor`. That figure can be set
  once, a second value is a 409, and a figure above the payment's amount
  without tax is taken as given, so check it before sending it. Correcting
  one is `#357`.
- **A refund of a subscription's payment** names a payment intent. With
  one link the invoice supplies the figures and the attribution. Before
  both arrive it waits as `no_payment`. Several linked invoices leave it
  held as `several_payments`, also when a later link undoes an earlier
  assignment (D1, `#336`). A manual row under the refund's own id can
  settle a successful refund when the operator knows which invoice it
  belongs to. A failed or canceled pair goes back on hold together.
  A manual row that would replace either half is refused.
- **On a shared account** a refund names nothing but the payment intent, so
  a site keeps the id of each one-off payment or subscription invoice it
  counts as another site's, another product's or untagged in `stripe_other_payments`, for 400 days.
  A refund of one is counted as `stripe_refund_other_site` and never held,
  and a refund held before that checkout came is dropped and counted the
  same way. The checkout keeps the id before it drops, and a refund that
  was held reads the id again, so the two at once never both miss each
  other. A payment the site stores wins over that memory, and storing a
  payment forgets it. One order still loses a refund, counted as
  `stripe_refund_other_site`. A checkout is counted as untagged, the site's
  `require_site_tag` or `products` changes, the refund comes and is
  counted, and then the checkout is resent and stored. So after changing
  `require_site_tag` or `products`, resend the checkout from Stripe's
  Dashboard and then its refunds (`#365`).

**What only a real merchant of record account can settle** (`#267`). Whether
Managed Payments sends the same refund events, how a refund appears when
Stripe keeps the tax of a refunded sale in some jurisdictions, and whether
`presentment_details` or the amounts differ on refunds under Adaptive
Pricing. Each is an assumption until then.

## Disputes

Checked 2026-12-12 for `#337` against the [Dispute object](https://docs.stripe.com/api/disputes/object),
[event types](https://docs.stripe.com/api/events/types) and
[Event object](https://docs.stripe.com/api/events/object).

- Only `charge.dispute.funds_withdrawn` and
  `charge.dispute.funds_reinstated` record movements. Each carries a
  `dispute` with its own `id`, a disputed `amount` in minor units, a
  three-letter `currency`, a `status` and a nullable, expandable
  `payment_intent`. Without that payment id the event is
  `stripe_unmappable`. An inquiry (`warning_` status) moves nothing.
  Opening, updating or closing the dispute alone writes no money.
- Each movement uses the event's `created` in seconds. The dispute's
  creation time can be months before a return. One withdrawal and one
  reversal fit each dispute id. A second different amount for the same
  movement is a conflict. A retry leaves the first movement time in place.
- A withdrawal and a win each use the disputed amount of their own event.
  On a [partly refunded payment](https://docs.stripe.com/disputes/best-practices)
  Stripe can return only the refunded part and mark the dispute lost.
  The dispute's `amount` alone cannot tell us how much came back.
- For a return without a win, inspect only the dispute's
  `balance_transactions`. Stripe describes this list as the movements of
  that dispute. The [balance transaction](https://docs.stripe.com/api/balance_transactions/object)
  gives gross `amount`, `currency`, `fee`, `net` and a nullable
  `exchange_rate`. Its [reporting category](https://docs.stripe.com/reports/reporting-categories)
  distinguishes a reversal from other adjustments. Stripe lists
  [`dispute_reversal`](https://docs.stripe.com/api/reporting/report_run/create?query=parameters).
  All three references and the partial refund case were read 2026-12-12.
- **Decision.** Accept just one positive entry in that list, categorized
  as a dispute reversal, in the dispute currency, with no exchange rate,
  zero fee and identical gross and net. A second credit might be an earlier
  return. A malformed entry could conceal one. With any ambiguity count
  `stripe_dispute_reinstated_unclear` and store no reversal. Never save a
  balance transaction, charge, evidence, reason or metadata. Only the
  principal enters the same tax calculation as a refund. A later win after
  a partial return can conflict with the one reversal already stored.
- The owner confirmed D2 option B for disputes on 2026-12-11. The shared
  running total, each movement's own amount and the credit rule above are
  implementation choices. See "D2, the tax of a refund" in
  `docs/architecture.md`. A dispute follows its payment's site. A known
  foreign payment costs one `stripe_dispute_other_site` per movement
  dropped, even when the checkout arrives after the funds events.
  A subscription dispute and its reversal follow the same invoice link
  as a refund (`#336`). If a foreign checkout, invoice or invoice link
  races the second lookup of a held dispute or
  refund, only the handler that deletes the held row counts the drop.
  The funds handler answers `counted` either way.
- **Unverified.** Whether Managed Payments sends either event and which
  amounts it returns (`#267`). The fake dispute includes unrelated evidence
  and a balance debit in a different currency. Tests build the credits
  separately and send funds events in both orders.

## Currencies and amounts

Read at https://docs.stripe.com/currencies on 2026-12-10, and ISO 4217 list
one as published on 2026-09-17
(https://www.six-group.com/dam/download/financial-information/data-center/iso-currrency/lists/list-one.xml).

- "Make sure to use all lowercase letters when entering the three-letter
  ISO code in any payment request", and every object writes `currency` in
  lower case. The row takes capitals, so the code is upper-cased.
- "Currencies are two-decimal currencies unless otherwise specified." The
  zero-decimal list is BIF, CLP, DJF, GNF, JPY, KMF, KRW, MGA, PYG, RWF, UGX,
  VND, VUV, XAF, XOF and XPF, for which "the charge and the amount are the
  same".
- Special cases. ISK "transitioned to a zero-decimal currency, but backward
  compatibility requires you to represent it as a two-decimal value, where
  the decimal amount is always `00`". UGX is written the same way, and is
  also on the zero-decimal list. HUF and TWD are charged with two decimals.
- The page says nothing about three-decimal currencies.

**What the mapping does** (D9, decided on the agent's recommendation on
2026-12-10, the owner can overrule, `apps/server/src/stripe/money.ts`). An
amount is stored as Stripe wrote it when Stripe's decimals for the currency
equal ISO 4217's minor unit, which the row's amount is in. ISK is divided by
100, and an ISK amount that does not end in `00` is not stored. Every other
currency where the two disagree, or Stripe is unclear, is counted as
`stripe_currency_unclear` and not stored. That is UGX (Stripe says both),
MGA (no decimals in Stripe, two in ISO), BHD, IQD, JOD, KWD, LYD, OMR and TND
(three in ISO, nothing in Stripe), CLF and UYW (four in ISO), UYI (none in
ISO, two by Stripe's default), and every code with no minor unit. A test
covers each kind.

## Webhook endpoints (`#42`)

Read on 2026-12-11 at https://docs.stripe.com/api/webhook_endpoints/object,
https://docs.stripe.com/api/webhook_endpoints/create,
https://docs.stripe.com/api/webhook_endpoints/list,
https://docs.stripe.com/api/webhook_endpoints/update,
https://docs.stripe.com/api/webhook_endpoints/delete and
https://docs.stripe.com/webhooks (sections "Set up your endpoint", "View
event deliveries", "Automatic retries", "Only listen to event types your
integration requires" and "Roll endpoint signing secrets periodically").

- The endpoint object has `id`, `object` (`webhook_endpoint`),
  `api_version` (nullable, "You can't change this value after you create
  the endpoint"), `application`, `created`, `description`,
  `enabled_events`, `livemode`, `metadata`, `secret` and `status`
  (`enabled` or `disabled`) and `url`.
- `secret` is "The endpoint's secret, used to generate webhook signatures.
  Only returned at creation." The list's example objects have no `secret`.
- `POST /v1/webhook_endpoints` needs `url` and `enabled_events`, and takes
  `api_version`, `connect` (false by default, "events from your account"),
  `description` and `metadata`. It "Returns the webhook endpoint object with
  the `secret` field populated." The pinned `2026-11-18.endive` is among the
  versions `api_version` takes.
- `GET /v1/webhook_endpoints` takes `limit` (1 to 100, default 10),
  `starting_after` and `ending_before`, and answers a list with `data` and
  `has_more`.
- `POST /v1/webhook_endpoints/{id}` updates `description`, `disabled`,
  `enabled_events`, `metadata` and `url`. It takes no `api_version`. "You
  can change the events that a webhook endpoint receives in the Dashboard or
  with the API." It returns the endpoint.
- `DELETE /v1/webhook_endpoints/{id}` returns `{ id, object, deleted: true }`,
  and an error "if the webhook endpoint has already been deleted".
- "You can register up to 16 event destinations with Stripe. Registered
  webhook endpoints must be publicly accessible HTTPS URLs." A local server
  needs a tunnel or `stripe listen`, and live mode requires HTTPS.
- Delivery attempts are shown in the Workbench, on the endpoint's **Event
  deliveries** tab, as `Delivered`, `Pending` or `Failed`. No page of the API
  reference for endpoints names a delivery attempt, a failure count or the
  time of the last delivery.
- A secret is rolled in the Workbench (Roll secret), not through the API.
- If a destination "has been disabled or deleted when we attempt a retry, we
  prevent future retries of that event".

**Assumptions**, not read in those words.

- **An update keeps the signing secret.** The update page says which fields
  may be edited and says nothing of the secret, `secret` is "Only returned
  at creation", and rolling is a separate action in the Workbench. That
  changing `enabled_events` or `url` leaves the secret as it was is read
  from that, is neither confirmed nor refuted by the reference, and is what
  the fake does. The owner's try in `AGENTS.md` has a step that settles it.
- **A signing secret is `whsec_` and 16 to 249 letters, digits, `_` or
  `-`.** Read on 2026-12-11: the webhooks page and the create example show
  `whsec_` and letters and digits, and the debug entry of the signature
  header shows `whsec_` and a redacted tail. Neither the alphabet nor the
  length is documented. `PUT /v1/sites/{id}/stripe/{mode}` refuses any other
  shape (review of `#42`), and the command then deletes the new endpoint and
  says it is a fault to report. The owner's try settles it with a real
  secret.
- **The limit of 16 counts each mode apart.** The page says "up to 16 event
  destinations" and not whether test and live share them. The fake counts
  each account and mode apart.
- **A key sees only its own mode's endpoints.** A test-mode key lists test
  endpoints and a live key live ones, as `livemode` on each object suggests.
  The command checks `livemode` on every endpoint Stripe answers with and
  stops when one is of the other mode.
- **The API refuses a URL that is not public.** The page says registered
  endpoints "must be publicly accessible". Whether the API refuses such a
  URL, and with which error, is not on the page. Reports from Stripe's users
  quote "URL must be publicly accessible". The command warns and lets
  Stripe decide, and prints Stripe's answer.
- **Endpoints made as v2 event destinations are listed by v1.** Not read.
  The command makes v1 endpoints only, and finds them by its own metadata.
- **The id is `we_` and letters and digits**, from the examples and from the
  `destination` debug entry of the signature header ("starts with `we_` or
  `ed_`"). The route refuses any other shape.

**Why `POST /v1/webhook_endpoints` and not `POST /v2/core/event_destinations`**
(read at https://docs.stripe.com/api/v2/core/event_destinations/create and
https://docs.stripe.com/api/v2/core/event_destinations/object, checked
2026-12-11). Both need the same permission. The webhooks page now creates
destinations through v2, and v1 is still in the reference with the pinned
version in its examples. The v2 create returns the secret only when asked
with `include: ["webhook_endpoint.signing_secret"]` ("Public API clients
cannot retrieve it later"), takes JSON, and its examples send a `.preview`
version header, not the pinned `2026-11-18.endive`. The v1 create returns
`secret` in its documented answer, takes `api_version` and `metadata`, and
names event types as the webhook of `#29` reads them. A move to v2 is a change
to `packages/cli/src/stripe/api.ts`, the fake and this section.

**What this tool does.**

- The event types an endpoint subscribes to are the keys of the webhook's
  handler table (`stripeEventTypes` in `apps/server/src/stripe/handlers.ts`),
  answered by `GET /v1/sites/{id}/stripe`. There is no second list. An event
  of a type no handler takes is answered 200 `ignored` and never sent again,
  so the endpoint never subscribes to one. The ten handlers cover three
  checkout events, paid invoices and their payment links, three refund
  events and both dispute funds events. When the set changes, running
  `folkstats stripe connect` again updates
  the endpoint and keeps its secret. `PUT /v1/sites/{id}/stripe/{mode}`
  refuses any other set.
- The command finds the endpoint it made by `metadata[molted_metrics_site]`,
  which holds the site's id, so whoever holds a key of the Stripe account
  can read the ids of the sites connected to it, or by the id of the endpoint whose secret the
  server holds, and names the site on it again when its metadata was
  removed. A conflicting site id stops the command before any change. An
  old URL may contain private data, so only the checked destination is
  printed. The command makes and stores a new endpoint before it deletes
  an old one. If the write times out, a read of the old id cannot rule
  out a later commit. The command leaves both endpoints unless that read
  confirms the new id. It creates the endpoint with `api_version` set
  to the pinned version, the description "molted-metrics webhook for one
  site", and no `connect`.
- The webhook records the time of the last delivery that was verified and
  handled only once it is answered 2xx, and only for the endpoint whose
  secret verified it, so an endpoint of another release, a delivery answered
  500, or a delivery in flight while the secret was replaced never looks
  like one that works. It records the time a signature matched no held
  secret too, for the site, beside the answer through a writer that logs a
  failed write by its class and is drained at shutdown, one row change a
  minute at most for each site unless a verified delivery came in between.
- The `doctor` check reads the endpoint at Stripe only where the mode's key
  is in the environment, and fails one of another major release. For deliveries it reads what the server recorded,
  the time a signature last matched and the count of
  `stripe_bad_signature`, because Stripe's API shows no attempts.

## Restricted keys (`#42`)

Read on 2026-12-11 at https://docs.stripe.com/keys/restricted-api-keys and
https://docs.stripe.com/keys/permissions-reference.

- "A RAK starts with `rk_live_` or `rk_test_`." "If you're a new user,
  Stripe now refers to restricted keys as secret keys." A key is made on the
  API keys page with **Create secret key**, and custom permissions make it
  restricted. "Save the key value. You can't retrieve it later."
- Each resource is **None**, **Read** or **Write**, and "Write permissions
  imply read permissions". `GET` is a read, `POST` and `DELETE` are writes.
- The permissions reference names `webhook_read` for `GET /v1/webhook_endpoints`
  and `GET /v1/webhook_endpoints/{id}`, and `webhook_write` for `POST` on
  both and `DELETE /v1/webhook_endpoints/{id}`. The v2 event destinations
  use the same two. "You can search for these permissions when you create a
  secret key."
- A key without a permission gets a permission error, and the key's request
  logs in the dashboard show it.

**What this tool does.** The command and the check need `webhook_write` and
nothing else. The key is read from `METRICS_STRIPE_TEST_KEY` or
`METRICS_STRIPE_LIVE_KEY`, never from an argument. Its mode is read from its
prefix, and a key of the other mode, a full-access `sk_` key and anything
that is not `rk_` and letters, digits and underscores are refused before any
request. Reconciliation (`#81`) uses a separate read key as described below.
**Assumption.** The label the dashboard shows for `webhook_write` was not
read. The reference says it can be searched by that name.

## Endpoints and accounts (`#42`)

Read on 2026-12-11 at https://docs.stripe.com/keys/permissions-reference and
https://docs.stripe.com/api/accounts/retrieve.

- The permissions reference has no row for reading one's own account.
  `GET /v1/accounts/{id}` needs `connected_account_read` "(Direct)" and the
  id, and its example answer holds the account's email and business profile.
- So a restricted key with only `webhook_write` has no documented way to
  learn the id of its account, and the tool records none. Two sites share an
  account when the account's own list of endpoints, which every key of the
  account reads, holds an endpoint this tool made for another site. Both
  modes are listed apart, so this is decided for each mode.
- One account serves both sites' events to both endpoints ("an account
  webhook endpoint that notifies the specified `url` only about events from
  your account"). A second site that takes every untagged checkout, with
  neither `require_site_tag` nor `products`, would store an untagged
  checkout the first site stores too, so the command and the route refuse it
  until that site sets one.

## What the fake does

`apps/server/src/testing/fake-stripe.ts`, used by every Stripe test.

- It makes signing secrets at runtime, `whsec_` and 32 random bytes in
  base64url. The shape of the random part is an **assumption**. The server
  treats the secret as an opaque string.
- It builds snapshot events with `"object": "event"`, an `evt_` id, the
  pinned `api_version` unless a test sets another, `created`, `livemode`
  and `data.object`. It writes them as JSON with two spaces of indentation.
  That Stripe sends indented JSON is an **assumption**. Nothing depends on
  it, and the raw body test changes the bytes either way.
- It signs exactly as above. The header has `t`, one `v1` for each active
  secret, a `v0` of random hex for a test-mode event, and, when asked, the
  debug entries `secret`, `destination` and `payload`.
- It sends with `POST`, the content type `application/json; charset=utf-8`
  and the `Stripe-Signature` header, and refuses any URL whose host is not
  `127.0.0.1`, `localhost` or `[::1]`. Tests never touch the network.
- `startFakeStripeApi` (`#42`) serves the endpoints API of "Webhook
  endpoints" above on a loopback port. Its restricted keys are made at run
  time, `rk_test_` or `rk_live_` and 48 hex characters, for one account and
  mode, with `webhook_read`, `webhook_write` or both. A missing or unknown
  key is 401 with Stripe's error shape and the key's first eight and last
  four characters, which is an **assumption** about Stripe's wording, and a
  missing permission is 403 naming it. A key sees its own account's endpoints
  of its own mode, newest first. A create refuses a host that is not public
  and, in live mode, a URL that is not HTTPS, as the assumption above says,
  and a seventeenth endpoint of an account. Only a create answers `secret`.
  An update keeps the secret and refuses `api_version`. Ids are `we_` and 24
  hex characters, an **assumption** about their shape past the prefix.

### What the fake sends

- `fakeCheckoutSession` (`#36`) builds a Checkout Session with the fields of
  "Checkout Sessions" above, a paid session in `payment` mode by default,
  with an amount of 2400 of which 400 is tax, in `eur`, and a
  `customer_details` with an email and a name, so a test can prove none of
  it is stored. It has no `line_items`, as a real event has none. The ids
  are random. Their shape (`cs_test_`, `pi_`, `cus_`) is an **assumption**
  read from the examples on the object's page, and nothing depends on it
  beyond the row's ref pattern.
- `fakeInvoice` (`#264`) builds a paid invoice of a subscription with the
  fields of "Invoices" above, a first invoice (`subscription_create`) of
  2400 with 400 of tax in `eur` by default, its `paid_at`, one line with a
  price and a product, and a customer's email and name so a test can prove
  none of it is stored. The shape of its ids (`in_`, `il_`, `si_`) is an
  **assumption** read from the examples on the object's page.
- `fakeInvoicePayment` (`#336`) builds a paid allocation with the caller's
  invoice and payment intent and 2400 in EUR by default.
- `fakeRefund` (`#265`) builds a refund with the fields of "Refunds" above, a
  refund of 2400 in `eur` that has succeeded by default, of the payment
  intent the test names, with a description and a note in its metadata so
  a test can prove none of it is stored. The shape of its ids (`re_`,
  `ch_`, `txn_`) is an **assumption** read from the example on the
  object's page.

## Comparing Stripe with stored revenue (`#81`)

Checked 2026-12-12 against Stripe's reference. These are assumptions about
the reference tested with fakes. Nobody used a real account for these tests.

- [Balance transactions](https://docs.stripe.com/api/balance_transactions/object)
  have an amount, fee, net and sometimes an exchange rate. They describe the
  balance of the account. Neither the gross movement nor its net after fees
  establishes one site's original currency sale excluding tax. A
  [charge](https://docs.stripe.com/api/charges/object) has an amount captured
  and a running amount refunded. Neither dates the individual refunds.
  Reconcile the supported sales and adjustments below, separately in each
  mode and original currency. A match says nothing about payouts, fees, tax
  remitted, FX or a merchant of record's balance. Under
  [Managed Payments](https://docs.stripe.com/payments/managed-payments/how-it-works)
  the merchant of record handles indirect taxes. Check the actual invoice
  and checkout amounts and event coverage under `#267` before relying on
  these assumptions.
- [List Events](https://docs.stripe.com/api/events/list) allows up to 20
  types and covers 30 days. Filter for completed and asynchronously paid
  Checkout Sessions, paid invoices and invoice payments, and dispute funds
  withdrawals and reinstatements. Each event keeps the version at creation.
  The request's Stripe-Version cannot rerender it. Require the same named
  release as Folkstats, a snapshot and the fields needed to identify the
  movement. A paid one-off checkout uses the paid event time and intent,
  total less tax. A subscription invoice uses paid_at and the invoice id,
  total_excluding_tax. Disputes use the funds event times and dispute id.
  Count won reinstatements at face value and accept a non-win only for
  one positive reversal transaction in that currency without fees or FX.
- [List refunds](https://docs.stripe.com/api/refunds/list) by creation time.
  The [Refund](https://docs.stripe.com/api/refunds/object) gives amount,
  currency, intent and current status. No livemode field is required on a
  Refund. The restricted key, checked endpoint and parent establish mode.
  A late failure or cancellation leaves two movements at creation, debit
  and credit. Pending moves nothing. An unresolved requires_action prevents
  comparison. Re-read after the status changes.
- Resolve a missing parent from [Checkout Sessions by intent](https://docs.stripe.com/api/checkout/sessions/list)
  or [paid invoice payments](https://docs.stripe.com/api/invoice-payment/list)
  filtered by payment type and intent, then [retrieve the invoice](https://docs.stripe.com/api/invoices/retrieve).
  A direct payment with a paid event takes precedence. A one-off checkout
  without that event makes the comparison blind even for an older session.
  Creation can precede settlement and today's tag may have changed. Supply
  a statement if routing rules changed since the original sale. Missing
  invoice parent types, payment types or required price and product details
  also make the comparison blind. Ambiguous links, a missing
  recent invoice paid event or a partial adjustment of an old sale whose exact
  rounding requires unavailable history make the comparison blind. For
  recent sales scale each movement by the change in the floor of cumulative
  signed gross times sale excluding tax divided by sale including tax.
  Place dispute credits beside the debit for rounding only.
- [Restricted key permissions](https://docs.stripe.com/keys/permissions-reference)
  for GETs are webhook_read for the endpoint, event_read for Events,
  charge_read for refunds, checkout_session_read for sessions and invoice_read
  for both invoice payments and invoices. No write permission. Event access
  can expose customer data for the whole account, even with a site-restricted
  Folkstats key. Use a trusted operator environment. The CLI sends only the
  chosen site's normalized facts to Folkstats and prints no raw provider data.
- [Pagination](https://docs.stripe.com/api/pagination) uses limit 100 and
  starting_after until has_more is false. Repeated ids, an incomplete page,
  a rejected request or reaching the reader budget mean blind. Limits per
  site and mode are 20 pages per list and 32 requests overall, serially
  spaced by at least 50 ms within the read. [Stripe's usual limits](https://docs.stripe.com/rate-limits)
  are 25 requests per second per endpoint, 25 globally in sandbox and
  100 live. Other activity shares the budget. The CLI reads 30 days of
  context even for one day, so volume and missing parents determine cost.
  A shorter comparison alone may still need a supplied statement.

The provider and database reads do not share a snapshot. Stripe timestamps
are seconds. Round each lower and exclusive upper API filter up to seconds
and check movements against the exact millisecond interval. Allow for clock
skew, the moving 30-day cutoff and delivery lag. Rerun after writes settle.
For `#90` record the exact UTC bounds before the run, check current site rules
and coverage independently and compare live currency totals for that week.
Unmapped sales outside Checkout and subscription invoices, missing provider
events, shared untagged sales, changed settings or a blind interval require
independent evidence. A caller's statement alone cannot certify the gate.
Keep ids, key material and statement files out of the issue and repository.
