# Polar commands for one Extended site

Development only. Use synthetic data. The [provider notes](polar-notes.md)
cover the checkout, consent decisions and the separate owner sandbox check.
The [sandbox results](polar-notes.md#operator-sandbox-check) cover
anonymous orders without site tags. The commands below do not create,
edit or remove resources at Polar.

## Declare one selection

Use this top-level entry in `metrics.config.json` for an Extended site.
Replace both example UUIDs. Check the organization's product list and
choose a trusted backend before relying on [site tags](polar-notes.md#checkout-and-attribution).

```json
{
  "polar": {
    "organization_id": "74f50f93-cf79-42f3-871c-eb4fc6c9d574",
    "product_ids": ["c79e9ed9-2bf3-4f85-b569-749fbe891239"],
    "require_site_tag": true,
    "trust_external_customer_id": false
  }
}
```

Omit `polar` to leave it untouched. Set it to `null` to clear the
selection after disconnecting. Use up to 50 distinct lowercase product
UUIDs. Both flags default to false. Product order does not matter. The
site API takes the same object in `settings.polar`. Changes to an active
selection return 409. A key with only manage access cannot revoke a
connection by changing settings.

One site holds one organization selection across both modes. Use a
separate test site for sandbox IDs. Keep the live site on its own
organization. Neither a signing secret nor an order establishes the
environment by itself. The owner must match the endpoint and secret
to the correct mode.

## Review and connect

1. Ask the owner to confirm the organization, product selection and trusted
   checkout path. Apply the public `polar` settings through a reviewed
   configuration plan first. An empty product list includes every product.
   Disconnect both local modes before changing the scope or trust policy. Keep credentials
   out of config, shell arguments, browser code and chat.
2. Use a confirmed Folkstats origin over HTTPS or loopback. Supply
   `METRICS_URL` and a site-scoped `METRICS_API_KEY` together in the private
   environment. Use read access for preview and show. Add manage and
   revenue for connection changes. Substitute the approved site slug for
   `shop` in the examples.
3. Check what Folkstats expects. The server needs a configured public HTTPS
   origin for a webhook address. A local preview cannot verify delivery.

```sh
folkstats polar preview shop --mode test --json
```

**Owner step.** Check the exact destination, mode, organization, products,
site tag and account trust policy. Only the owner sets up a dedicated
sandbox endpoint in Polar with the approved address, raw JSON, API version
`2026-10` and the four previewed events. Use a fresh Standard Webhooks
secret. Supply it privately as `METRICS_POLAR_TEST_WEBHOOK_SECRET` to the
connecting process. No Polar API access token is needed here. Each mode
needs a distinct endpoint and secret. Leave the live variables unset.

```sh
folkstats polar connect shop --mode test --confirm --json
folkstats polar connect shop --mode test --confirm --json
folkstats polar show shop --json
```

Connect reads the current address, scope and revision before writing.
Confirming the same secret twice keeps the connection. A different secret
rotates that mode. If an answer is lost, check `polar show` and review the
current selection again before retrying. Remove the signing secret from
the CLI environment after use. Show reads local state for both modes.
A readable secret alone says nothing about delivery.

## Compare movements

Only for a separately approved comparison, have the owner provide
`METRICS_POLAR_TEST_TOKEN` privately. Use an organization access token
limited to [orders:read](https://polar.sh/docs/api-reference/2026-10/orders/list-orders)
and [refunds:read](https://polar.sh/docs/api-reference/2026-10/refunds/list-refunds).
Keep it out of the server environment. Folkstats needs only read scope.

```sh
folkstats reconcile shop --provider polar --mode test --from 2026-12-10 --to 2026-12-11
folkstats doctor --site shop --json
```

Both dates are inclusive UTC calendar dates, capped at now. For an exact
interval, use `--since` and `--until` with UTC timestamps instead. The end
instant is excluded. Read the per-currency differences in original minor
units before tax. Reconcile exits 1 on differences or a blind comparison.
Its `--json` output can include movement IDs. Keep it private. Omitting
`--provider` on an automatic comparison selects Stripe.

Checked 2026-12-13 against the Polar [API overview](https://polar.sh/docs/api-reference/2026-10/introduction),
[versioning](https://polar.sh/docs/api-reference/versioning) and the two
list references above. The CLI uses GET only, checks `Polar-Version`
`2026-10` both ways and refuses redirects. Sandbox reads go only to
`https://sandbox-api.polar.sh/v1`. The separate live mode uses
`https://api.polar.sh/v1`, `METRICS_POLAR_LIVE_TOKEN` and a distinct
`METRICS_POLAR_LIVE_WEBHOOK_SECRET` for connecting. No fallback crosses
modes. A site's public organization and product IDs must match the chosen
environment. Sandbox IDs do not authorize a live connection.

**Read scope and limits.** The two lists have no date filter. The command
reads the whole organization, including unrelated products, into memory.
Use this only when the owner approves that access. The CLI checks every
page, up to 20 pages of 100 items per list. It verifies organization scope,
filters disjoint products and other site tags, links refunds to eligible
orders even outside the interval and checks cumulative tax and refund
amounts against individual successes. Only normalized movements within
the interval go to Folkstats. The statement limit is 2,000 movements.
An empty order list cannot establish the organization. Missing required
tags, inconsistent scope, incomplete pagination, unreadable records or a
limit stop the comparison. A concurrent update can make the lists disagree.
Retry after activity settles. A match can miss a shared mapping error.

For a reviewed independent statement, use
`folkstats reconcile shop --statement` with normalized JSON on standard
input, up to 2 MiB. Include `provider` equal to `polar`, `source` equal to
`statement`, `complete` equal to true, `site_id`, `mode`, `since`, `until`
and `movements`. Use raw order or refund UUIDs as `provider_object_id`,
the order UUID as `payment_object_id` for a refund and null otherwise.
A refund UUID cannot also identify an order. All refunds of one
order must use its currency, even when the order follows them in the
file. If the order predates the interval, omit it and keep its UUID
on each refund. The refunds must still agree on currency.
Include `type` (payment, renewal or refund), `occurred_at`, `amount_minor`
and uppercase `currency`. Never use stored Folkstats totals as input. This
path makes no Polar request.

## Read doctor and disconnect

Doctor checks declared Polar sites. For each connected mode it checks local
delivery evidence and attempts the same independent comparison for the last
seven days. Withhold the Polar token to prevent provider reads. The
comparison then reports blind. A delivery check fails on an unreadable
secret, missing address or unsupported latest result. A historical
`last_problem` can still warn after a newer success. Check the original
delivery privately. A missing or stale recent verification is blind.
No connected mode or no money on either side skips the corresponding
check. Differences fail. Only failures make doctor exit nonzero. Read
warnings, skips and blind checks even on exit 0.

```sh
folkstats polar disconnect shop --mode test --confirm --json
folkstats polar show shop --json
```

Disconnect removes only that local mode's secret and delivery state.
Existing money remains. The owner must manage the dedicated endpoint in
Polar separately. Leave unrelated endpoints alone.
