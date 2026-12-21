# Checkout recipes

For Polar, use [the Polar checkout and attribution rules](polar-notes.md#checkout-and-attribution).
Use the order UUID for each sale and the refund UUID for each refund.
Keep Stripe-specific references and browser account data out of Polar metadata.

How the money a site takes is joined to the visit it came from (`#54`). Read
"Joining money to an account" in `docs/architecture.md` for the rules, and
"The revenue event" for `POST /v1/revenue`.

**A product with its own accounts needs none of this.** It sends its own
account id with the money, as `user_id` on `POST /v1/revenue` or `userId` on
`client.revenue`, and links the visitor's sessions to that id with a proven
`identify` (`#83`). The Stripe adapter (`#36`) reads the account id from where
the site's `stripe` setting says it lives, in `client_reference_id`,
checkout metadata or subscription metadata (see "Stripe" in
`AGENTS.md`). An account id in the `client_reference_id` of a Payment Link
is never read, because anyone with the link can change its URL. No helper
on this page is needed, and nothing changes in the checkout code, except the
site tag below when one Stripe account serves more than one site.

For a guest purchase the page hands the visitor id and session id to the
checkout. They come back with the money, which can then be attributed to
the session they name.

## What the pieces are

- **`ids()`** in the browser, in the script (`window.folkstats.ids()`) and
  in the module (`ids()` from `@folkstats/web/browser`). It gives a
  promise of `{ visitor_id, session_id, ref }`, or `null`. The server finds
  them from the address and the user agent of the browser's request, as it
  does for each event, with `GET /api/event`, so they are the ids the next
  event from that address and user agent gets.
  `ref` is both in one value, `mm1_<visitor id>_<session id>`, 73 characters
  of letters, digits, dash and underscore. It is `null` when consent is
  required and not given, under Global Privacy Control, on an excluded path,
  when the server has no open session for the browser, and on any failure.
  It always settles, with `null` at the latest 1.5 seconds after the call,
  and calls share the question in flight. Ids are kept for the page view, and
  after a null the next call asks again, at most once in five seconds. It stores nothing on
  the device. See `packages/web/README.md`.
- **The `mm-ids` header.** The page sends `ref` in this header with its
  request to its own backend.
- **`checkoutIds(request)`** in the Node SDK reads that header and gives
  `{ mm_visitor_id, mm_session_id }`, the metadata keys the Stripe adapter of
  `#36` reads, or `null`. **`checkoutMetadata(request, { site })`** gives the
  same ids with the site tag below when `site` is the site's public key, and
  is what the recipes use (`#266`). **`idsForRevenue(metadata)`** gives the
  `visitorId` and `sessionId` of `client.revenue` from that metadata, or an
  empty object. See `packages/node/README.md`.
- **The codec** is `encodeCheckoutRef` and `decodeCheckoutRef` in
  `packages/core/src/checkout.ts`, with `CHECKOUT_METADATA_KEYS`. The Stripe
  adapter of `#36` reads the ids with them.
- **The site tag** is `mm_site` in checkout metadata
  (`CHECKOUT_SITE_METADATA_KEY` in the same file), holding the site's public
  key. A site whose Stripe account serves only it needs none. When one
  account serves several sites, every site's endpoint receives every
  checkout, so each checkout names its site, and a site with
  `require_site_tag` in its `stripe` setting ignores a checkout with no tag.
  **On a shared account, every site but at most one must set
  `require_site_tag`.** A site at the default takes an untagged checkout as
  its own, so with sites a and b on one account, both at the default, one
  untagged paid checkout is stored on a and again on b. Untagged checkouts
  happen even when your checkout code tags, for example from a Payment Link
  made without `mm_site` or a checkout made by another tool. Run
  `doctor` after connecting or changing the filters. Its `stripe_shared`
  check (`#272`) needs read access to the sites and the account's endpoint
  list for each mode (see `docs/doctor.md`). **Once any site on a shared
  account names `products`, every site on it must name its products or
  require the tag.** Site a names `prod_plan` and site b names nothing and
  requires nothing, and one untagged `prod_plan` invoice is stored on both.
  A site that requires the tag never takes untagged money, so it names no
  products. Keep product and price ids separate across sites. Even
  distinct filters can match the same invoice through different lines
  or a product and its price, which the check cannot see.
  **A site that names products counts its untagged one-off
  checkouts as `stripe_untagged` and stores none of them, because a
  checkout event carries no lines.** Tag one-off checkouts on such a site.
  A tag names a site and grants nothing. Money is only ever stored for the
  site whose webhook address and signing secret received it, and a checkout
  tagged for another site is counted there and not stored.

**The ids are not secret and prove nothing.** They are the ids of the open
session of an address and a user agent, which people behind one address with
one browser version share, and anyone at a shared address can ask for them
with a client that is not a browser. They reach your backend from the
visitor, who can send any ids it holds. `POST /v1/revenue` counts them only
when they name a stored session of the site under that visitor id, whose
visitor id is not marked as shared, and otherwise stores the money with no
session. The visitor id is a daily hash.

**For signed-in customers, send only the account id from your backend.**
Use a proven identify (`#83`) for the session. Leave page ids out of the
payment and Stripe metadata, even if the request carries `mm-ids`.

A valid pair can count for attribution regardless of the session's age.
With `user_id` and live money, the revenue API and Stripe webhook can also
link a session to the paying account if it started inside the site's
lookback window before the server received the money (`#18`). Test money
never creates a link. On a shared network, a paying customer can supply
another person's session ids and link that session to their own account,
even after leaving the network. The owner accepted this risk and kept
both uses of the ids without extra proof (`#259`, option 1).

**Checkout goes on without ids.** Every recipe below proceeds when there are
none, because the script was blocked, consent was not given or the server did
not answer in time. `ids()` never makes a checkout wait more than 1.5
seconds.

**Nothing in front of `/api/event` may cache a `GET`.** The answer is
`private, no-store` and differs for each visitor while the address does not.
A CDN rule that overrides the server's headers would serve one visitor's ids
to everyone. The server also answers the question only on the name it is
reached by (`METRICS_PUBLIC_URL`, as for the dashboard), and a first-party
proxy has to forward the host the browser asked for in `X-Forwarded-Host`.
See the proxy recipe in `packages/web/README.md`.

## Stripe facts these rest on

Checked 2026-12-10, the same as on 2026-12-06.

- A Checkout Session's `client_reference_id` holds up to 200 characters, and
  `metadata`, `subscription_data.metadata` and `payment_intent_data.metadata`
  are parameters of its creation. The reference page showed API version
  `2026-11-18.endive`.
  https://docs.stripe.com/api/checkout/sessions/create
- Metadata holds 50 keys, 40 characters a key and 500 a value. It is not
  copied between objects, except a Payment Link's onto its Checkout Session, a
  PaymentIntent's onto its Charge, and a Subscription's onto each Invoice as
  `parent.subscription_details.metadata`. `subscription_data.metadata` of a
  Checkout Session sets the subscription's metadata, and
  `payment_intent_data.metadata` the payment intent's.
  https://docs.stripe.com/metadata
- On a Payment Link, `client_reference_id` is a URL parameter that may hold
  letters, digits, dashes and underscores, up to 200 characters. An invalid
  value is silently dropped, and the page still works. It is sent in the
  `checkout.session.completed` event.
  https://docs.stripe.com/payment-links/url-parameters
- A Payment Link's own metadata is set when the link is made, so it cannot
  carry one visitor's ids. Only `client_reference_id` can.

What the adapter does with each event is in `docs/stripe-notes.md`. Since
`#36` a paid one-off checkout is stored when Stripe says it is paid, keyed on
its payment intent. Its amount is `amount_total` less the tax, which
includes shipping, decided on the agent's recommendation on 2026-12-10 and
open to the owner's overruling (`#267`). Since `#264` the money of a
subscription comes on its paid invoices, keyed on the invoice, and the
subscription's checkout keeps its account id and ids for the first invoice.
Refunds and disputes are `#265`. The renewal of a
subscription is attributed through the customer's stored snapshot (`#18`), so
it does not depend on the metadata surviving.

## A subscription with a Checkout Session

In the page, before it asks its backend for the session.

```js
// A blocked script gives undefined, and the checkout goes on without ids.
const ids = await window.folkstats?.ids?.();
const res = await fetch("/api/checkout", {
  method: "POST",
  headers: ids ? { "mm-ids": ids.ref } : {},
});
location.assign((await res.json()).url);
```

In the backend, with the Stripe SDK and your own secret key from the
environment.

```js
import { checkoutMetadata } from "@folkstats/node";

const metadata = {
  // Keep the site tag. Ignore the browser's ids for signed-in accounts.
  ...checkoutMetadata(req.user ? "" : req, { site: process.env.METRICS_SITE_KEY }),
  // The site's own id for the signed-in account, when there is one.
  ...(req.user ? { account: String(req.user.id) } : {}),
};
const session = await stripe.checkout.sessions.create({
  mode: "subscription",
  line_items: [{ price: process.env.PRICE_ID, quantity: 1 }],
  success_url: "https://shop.example/thanks",
  metadata,
  subscription_data: { metadata },
});
```

For signed-in customers the example passes an empty ref to
`checkoutMetadata`, so it keeps the site tag and omits the page ids. For
guests it reads the ids from the request. Set `account_id_from` to
`subscription_metadata` and `account_id_key` to `account`. Then each
invoice carries the available metadata, regardless of delivery order.
With `checkout_metadata` the account comes only through the checkout's
event, so an invoice that comes first waits for it and holds any session
its own ids name aside. One whose checkout never
comes is resolved on that session alone four days later, with no account.
A subscription checkout's `client_reference_id` is never read
as an account id, because Stripe's pricing table takes it from the page and
the session does not say a pricing table made it.

`metadata` is on the Checkout Session and `subscription_data.metadata` on the
subscription, whose invoices carry it. For a guest with no ids, the
helper gives only the site tag and checkout goes ahead. The site key is public,
the one the script tag names, and is not a secret. `checkoutMetadata` adds
`mm_site` only when `site` is a site key in the form the server makes it,
`mm_` and 32 lower case hex characters, and passes it on exactly as given.
An unset variable, an empty value or anything else adds no tag, so an API
key put in the wrong variable never reaches Stripe's metadata, which anyone
with access to the Stripe dashboard can read. Leave `site` out when the
Stripe account serves one site only.

## A one-off payment with a Checkout Session

The page is the same. The backend puts the ids on the payment intent too.

```js
const metadata = checkoutMetadata(req, { site: process.env.METRICS_SITE_KEY });
const session = await stripe.checkout.sessions.create({
  mode: "payment",
  line_items: [{ price: process.env.PRICE_ID, quantity: 1 }],
  success_url: "https://shop.example/thanks",
  metadata,
  payment_intent_data: { metadata },
});
```

## A Payment Link

A Payment Link needs no backend. The page puts `ref` on the link as
`client_reference_id`.

```js
const link = document.querySelector("#buy");
// A blocked script gives undefined, and the checkout goes on without ids.
const ids = await window.folkstats?.ids?.();
if (ids) {
  const url = new URL(link.href);
  url.searchParams.set("client_reference_id", ids.ref);
  link.href = url.href;
}
```

The ref holds only characters a Payment Link keeps and is 73 characters long,
so Stripe never drops it. The tracker gives `null` rather than ids in any
other form. A Payment Link carries one `client_reference_id`, so a link that
already uses it for something else cannot also carry the ref. The adapter of
`#36` tells a ref from an account id by its `mm1_` prefix, which keeps a value
shaped like a ref from being read as an account id. It does not make the
`mm-ids` header safe. A visitor can send any text in it, so a backend passes
it through `checkoutIds` or `decodeCheckoutRef` and never copies it raw into
the field its account id is read from. A Payment Link
cannot carry the site tag per visitor, so on a Stripe account that serves
several sites, set `mm_site` in the link's own metadata when you make it, and
a Payment Link's metadata is copied onto each of its Checkout Sessions.

## When you post the money yourself

A site that takes money some other way, or reads Stripe's events itself,
posts it with `client.revenue` and the ids it kept. The key needs the
`revenue` scope.

**Use one door for each money object.** Once the Stripe webhook is
connected (`#42`), it stores a paid one-off checkout as `provider: "stripe"`,
keyed on the session's payment intent (`pi_...`), with the amount
`amount_total` less `total_details.amount_tax`, so without tax and with
shipping, in the session's currency in capitals. A site that also posts the
same money gets a second row when it keys it on anything else, such as the
checkout session or the charge, and a conflict when it uses the payment
intent with another amount, such as one with tax. So either stop posting
Stripe money yourself when the webhook is connected, or post it with
exactly that key and amount. A subscription's paid invoice is keyed on the
invoice id (`in_...`) with `total_excluding_tax` as its amount, the first
as a `payment` and the rest as `renewal`s. The same will hold for refunds
(`#265`) when they land.

```js
import { createClient, idsForRevenue } from "@folkstats/node";

const metrics = createClient({
  url: process.env.METRICS_URL ?? "",
  apiKey: process.env.METRICS_API_KEY ?? "",
  site: process.env.METRICS_SITE_KEY ?? "",
});
await metrics.revenue({
  provider: "stripe",
  providerObjectId: invoice.id,
  type: "payment",
  occurredAt: new Date(invoice.created * 1000),
  amountMinor: invoice.amount_paid,
  currency: invoice.currency.toUpperCase(),
  livemode: invoice.livemode,
  customerRef: invoice.customer,
  ...idsForRevenue(invoice.parent?.subscription_details?.metadata),
});
```

`idsForRevenue` gives both ids or neither, as the route needs. The fields
read from the invoice here are an example of where the metadata can be, not
a mapping. The mapping of Stripe's events is `#36`'s.

## Run the Stripe recipes locally

Use this checkout's pinned toolchain and a disposable Postgres 19 with
`TEST_DATABASE_URL` set to the test database as in [development](../CLAUDE.md).
No Stripe account, endpoint or key is needed. From the repository root run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @folkstats/server exec vitest run --config vitest.integration.config.ts checkout-recipes.itest.ts
```

[The four examples](../apps/server/src/checkout-recipes.itest.ts) run the
served tracker on a synthetic page in Node. They send signed test events
to the local webhook and check the stored session for each payment.

- A Payment Link carries the page ref. An invalid parameter drops the
  entire ref in the fake and leaves the sale unattributed.
- A one-off checkout sends the header to the Node helper. The example
  checks the PaymentIntent metadata at creation. Its webhook carries
  the Checkout Session's metadata and the PaymentIntent ID.
- A subscription sends metadata on the session and the subscription.
  A renewal without those IDs inherits the first invoice's attribution.

These examples simulate Stripe's URL and metadata rules. They cannot
verify a Stripe account or a deployed checkout. The direct revenue
examples use [a separate test](../apps/server/src/ids.itest.ts).
