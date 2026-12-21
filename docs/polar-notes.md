# Polar orders and refunds (`#453`)

Development only. Use one disposable Extended site and synthetic data.
Privacy refuses raw money and identities. For aggregate reporting, a
separate backend can send [daily sales](daily-sales.md) instead.

## Provider contract

Checked 2026-12-13 against the Polar references linked below and Polar's
public source on `main`. See the separate
[operator results](#operator-sandbox-check) for the scope tested.

- Pin [API version](https://polar.sh/docs/api-reference/versioning)
  `2026-10` independently on the raw webhook endpoint and API reads.
  Expect `webhook-api-version` and the signed body's `api_version` on
  delivery, and `Polar-Version` on requests and responses. Recheck
  support before upgrading. An old delivery keeps its original version.
- [Sandbox](https://polar.sh/docs/integrate/sandbox) has separate
  organizations, products, credentials and API (`sandbox-api.polar.sh`).
  Production uses `api.polar.sh`. Bind the mode to the verified endpoint
  or selected API origin. Never infer it from an order, key text or metadata.
- Only the owner sets up a dedicated [endpoint](https://polar.sh/docs/integrate/webhooks/endpoints)
  for this organization, site and mode. Choose raw JSON, the exact approved
  HTTPS destination and the four events below. Use a fresh Standard Webhooks
  secret. Polar documents a different legacy scheme for secrets generated
  before 2026-09-08 UTC. Keep secrets in private operator storage. Connecting
  or disconnecting Folkstats locally does not change Polar.
- [Deliveries](https://polar.sh/docs/integrate/webhooks/delivery) sign the
  webhook ID, timestamp and exact body bytes with HMAC-SHA256. Verify
  before parsing, with five minutes of clock tolerance. A success needs
  a 2xx reply within ten seconds. Ordering is not guaranteed. Polar
  documents ten attempts and endpoint disabling after ten consecutive
  failed events. Check the private delivery log after any gap. The
  webhook ID identifies the delivery event, never the money.
  A 2xx reply can also acknowledge an excluded, ignored or unsupported
  event. The latest result cannot establish an unbroken history.
  Compare independent totals even after a successful delivery.

## Changing the Polar version

Checked 2026-12-13 against [Polar versioning](https://polar.sh/docs/api-reference/versioning),
[Polar MCP](https://polar.sh/docs/integrate/mcp) and the published
[2026-10](https://github.com/polarsource/polar/blob/b0baa6af107e88bf0ec3e9379dbf201278151a3e/docs/openapi/2026-10.openapi.json)
and [2027-01](https://github.com/polarsource/polar/blob/b0baa6af107e88bf0ec3e9379dbf201278151a3e/docs/openapi/2027-01.openapi.json)
schemas. Folkstats pins `2026-10` for reads and deliveries. MCP uses
`2027-01`, the changeable Next contract. An MCP read cannot verify the
pinned HTTP response or a signed delivery. Recheck at the
[quarterly review](provider-versions.md).

The preview adds order tax fields and product catalog information. It
requires a start time on an embedded subscription and can include an
`event_id` on deliveries. Keep tax IDs out of the ledger. Continue to
use the order or refund UUID for movement identity. The refund fields and
the net and tax fields used here agree in both snapshots.

1. Wait until Polar lists the target as Current. Compare the frozen schemas
   again. Exercise both versions in a sandbox. Check the response header on
   every page of both lists. A version mismatch invalidates the comparison.
2. In one change update the API pin, endpoint expectation, generated
   references, CLI and tests. The reader for the proposed January pin
   accepts exactly January and October deliveries. It is exercised only
   by tests today. Verify signatures and require the version header and
   signed body to match for either version. Keep API reads on one pin.
3. Verify with a disposable site before any operator cutover. Deliver an
   older payment and partial refund again after the upgrade. Check that
   there is still one row per movement and the totals agree by currency.
   Test new deliveries too. Check delivery status even after a 2xx reply.
4. The owner rolls out the compatible reader before changing the endpoint
   at Polar. Changing the API header alone leaves the endpoint unchanged.
   If a check fails, pause the rollout. While the old version is supported,
   restore the previous endpoint version for future events. Keep the
   two-version reader in place for events already created, reconcile any
   gaps and replay missing deliveries. A rollback to a single-version
   reader would reject outstanding events from the other version.

## Checkout and attribution

One site can select a whole organization or an explicit set of products.
Use separate products or require the site tag for overlapping selections.
Both the embedded customer and product must agree with the order IDs and
the configured organization. A conflicting organization field, missing
product or conflicting subscription identity is unsupported. An order
outside the selection is foreign.

Have the trusted application backend create the
[Checkout Session](https://polar.sh/docs/api-reference/2026-10/checkouts/create-checkout-session).
Choose the product and `metadata.mm_site` from server-owned settings.
Use the site's public key as the tag. A different tag excludes an order
even when the tag is optional. A missing required tag is unsupported.
Polar's [order service](https://github.com/polarsource/polar/blob/main/server/polar/order/service.py)
copies metadata from checkout or subscription to the order. Verify the
tag on both the first order and a renewal. The mapper reads only the
order's own tag. A public tag selects a site and proves no identity.

**Account attribution is off by default for external IDs.** Before
enabling `trust_external_customer_id`, the owner must verify that only
the trusted backend assigns Polar's [external customer ID](https://polar.sh/docs/features/checkout/session)
from the authenticated account, including existing customers and all
other checkout paths. Keep it off if this is uncertain. After separate
permission, identify that same account in Folkstats and pass its opaque ID
as `external_customer_id` at checkout. Only `customer.external_id` in
the order can supply a user ID, limited to 1–255 ASCII letters, digits
and `-_.:`. Never use personal data. An invalid or absent value supplies
no user ID. Never accept browser-supplied identity, email matching,
checkout visitor IDs, [link parameters](https://polar.sh/docs/features/checkout/links),
custom fields or arbitrary metadata as account evidence.

Orders keep the Polar customer ID. Existing customer attribution can
carry forward to renewals. A refund follows the payment. Missing
evidence remains unexplained. Browser withdrawal cannot stop signed
provider deliveries. If individual consent must be rechecked at each
payment, leave the direct integration disconnected and enforce that
decision in the billing backend.

## Payments

[order.paid](https://polar.sh/docs/api-reference/2026-10/order_paid)
carries an order. The order UUID is the raw `provider_object_id` with
provider `polar`. Payment and renewal share one movement identity per
site and mode. Pick one ingestion path. A generic revenue write under
a different provider label or a checkout ID would describe different
money. A generic write with the same provider, UUID, site, mode and
movement shares the row. It cannot prove a signed Polar order for a
later refund. Never send the same order down both paths.

The [order schema](https://github.com/polarsource/polar/blob/main/server/polar/order/schemas.py)
and [order model](https://github.com/polarsource/polar/blob/main/server/polar/models/order.py)
supply details that the generated examples omit.

- Require `paid: true` and status `paid`, `partially_refunded` or
  `refunded`. A later API read still gives the original sale. Ignore
  unpaid draft, pending and void orders. Reject contradictory flags.
- `billing_reason` of `purchase` needs a null subscription ID.
  `subscription_create` is a payment. `subscription_cycle`,
  `subscription_update` and `subscription_meter_cycle` are renewals by
  mapping policy, including a cycle following a trial. Subscription
  reasons need the subscription UUID. Unknown reasons are unsupported.
- Use integer minor units directly only where Polar's
  [currency factors](https://github.com/polarsource/polar/blob/main/server/packages/currency/src/polar_currency/__init__.py)
  agree with [the project's ISO units](stripe-notes.md#currencies-and-amounts).
  JPY uses whole yen. ISK and UGX use two decimals in Polar but zero in
  ISO. MGA uses zero in Polar but two in ISO. Reject all three and
  currencies outside the checked list. Normalize the lower-case code
  to upper case. Store
  `net_amount` after discounts and before tax. Require
  `net_amount + tax_amount = total_amount` and keep `total_amount` as
  gross. Ignore fees and settlement currency. Reject a nonzero
  `applied_balance_amount` because credits or debts change what was paid.
- Both API and webhook use each object's own `created_at`, in UTC to
  milliseconds. This is a reporting convention. An order can predate
  payment and a refund can predate success. The delivery timestamp and
  mutable `modified_at` cannot date a movement consistently.

## Refunds

[order.refunded](https://polar.sh/docs/api-reference/2026-10/order_refunded)
is a notification. Its `refunded_amount` and `refunded_tax_amount`
are cumulative in the order model. Never book those as a new refund.

[refund.created](https://polar.sh/docs/api-reference/2026-10/refund_created)
can arrive in any status. [refund.updated](https://polar.sh/docs/api-reference/2026-10/refund_updated)
can carry the same money. Read the [refund schema](https://github.com/polarsource/polar/blob/main/server/polar/refund/schemas.py)
and [status values](https://github.com/polarsource/polar/blob/main/server/polar/models/refund.py).
Count only `succeeded`, once per refund UUID. Link `order_id` to the
original payment. The [refund service](https://github.com/polarsource/polar/blob/main/server/polar/refund/service.py)
applies `amount` before tax and `tax_amount` separately. Store the first
as net and their sum as gross. A tax-only return has zero net. Distinct
partial refunds retain distinct IDs.

The refund identifies an organization but cannot prove a product or site.
Require its matching order on that site and in that mode, with the same
customer, subscription and currency. If it arrives first, check for a
retry after the order or have the owner redeliver it. An unresolved
parent reports pending and receives a retryable response. A connection
retains its last pending or unsupported result for review after later
successes. A verified foreign paid order can let its endpoint ignore a
later excluded refund using a temporary, per-connection in-memory digest.
Restart, expiry or eviction loses this hint. Refunds for
products outside the selection can exhaust retries when no site has
recorded their orders. Prefer a dedicated organization. Never guess based
on customer alone. Pending, canceled and failed refunds carry no active
refund in a statement. Polar's service can reverse a success to failed or
canceled. There is no automatic reversal here. A stored refund then
differs from a fresh statement covering its creation date.

## Independent comparison

Use an organization token limited to [orders:read](https://polar.sh/docs/api-reference/2026-10/orders/list-orders)
and [refunds:read](https://polar.sh/docs/api-reference/2026-10/refunds/list-refunds)
only for the approved comparison. No provider API token is needed for
webhook ingestion. Read both lists independently from Folkstats. Compare
the same site, mode, period and currency, including the original orders
of refunds that fall in the period. Review discrepancies and unsupported
objects privately. A match can miss a shared mapping error. It cannot
establish bank settlement, tax remittance, delivery coverage or attribution.

## Operator sandbox check

**Accepted for anonymous, untagged payments on 2026-12-14.** The
owner approved a dedicated Extended test site for one sandbox
organization. No account IDs or site tags were needed for this scope.

- Signed `2026-10` webhooks recorded a taxed purchase, a subscription
  start, a renewal and two distinct partial refunds of the purchase.
  All 57 deliveries received a successful response. Six paid deliveries
  represented three orders, each counted once. The renewal order arrived
  about 15 minutes after the period advanced. Count the paid order,
  never the schedule change. Disconnect cleared the local secret and
  delivery state and left the five movements intact. No live rows appeared.
- Independent sandbox reads through the `2027-01` MCP connection matched
  amounts before and after tax in one currency. The CLI compared a
  normalized statement from those reads against the five stored rows.
  It detected a one-unit change, a missing refund, a different parent
  and a substituted ID that kept the total unchanged. A narrower
  comparison still matched with the purchase outside the refund window.
  The automatic CLI comparison read the sandbox orders and refunds
  directly with the `2026-10` pin. The same period matched with no
  missing movements, mismatches or difference in net revenue.
- A local replay used fresh signatures and substituted IDs and tags.
  An early refund returned 503, then counted once on retry after its
  order. The other site stayed empty. A generic duplicate added nothing.
  With synthetic accounts identified through the backend, Folkstats
  credited the payment by user, the renewal by customer and the refund
  by payment. With trust off, all three remained unattributed.

The tagged checkout exercise
remains separate. Verify that a real sandbox checkout supplies a
trusted account ID and keeps its tag through renewal before relying
on those features. No live use or cutover was tested.

Local tests use selected synthetic fields in
`packages/core/src/testing/polar-order.json` and `polar-refund.json`.
No provider account, network or real funds are required for those tests.

For a repeat exercise, verify a sandbox order with tax, a first
subscription and renewal, two partial refunds on one order, a duplicate
delivery, a refund received before the order and rejection on a second
site. Record which deliveries were simulated. Check the site tag and
account link if enabled. Confirm unchanged live totals, private
delivery status and independent per-currency totals. Record date,
API version, case counts, results and any unsupported fields. Omit payloads,
identifiers, URLs, credentials and customer details. Leave publication,
live use and provider changes outside the development exercise.
