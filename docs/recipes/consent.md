# Connect the site's consent controls

Before adding code, have the owner review the proposed mode, collection
purposes, identifiers, payment measurement and storage periods. Decide
separately when a grant is required, how Global Privacy Control (GPC)
works, and when even loading an SDK is permitted. No mode or setup flag
answers those questions. Have the operator check the
[two drafts and review questions](../privacy-notice.md) against the
deployment before publication. A shorter cookie lifetime or a change of
daily salt does not erase stored history. Define retention and deletion
for the server, logs and backups separately.

## Find the site's decision

1. Inspect the existing preferences UI, its category definitions, the
   root layout, tag manager, consent store, service workers and backend
   middleware. Find when the store is ready, how a decision is read,
   when it expires, and how changes and withdrawals reach open pages,
   other tabs, backend jobs and callbacks. Test how someone returns to
   preferences. A click on a dialog or a marketing grant is insufficient.
2. Ask the owner which explicit choice authorizes each operation. Cover
   visit counts, custom events, return visits, identification, payments
   and transfers separately. Do not infer consent from login or purchase.
   If a required choice is missing, ambiguous or stale, keep that path
   disabled and list the missing hook for the owner. Never install a
   second banner.
3. For gated collection, set `privacy.require_consent: true` in config
   and verify `settings.require_consent` on the site. Before the first
   possible page view set [the tag](tag.md)'s `data-require-consent`,
   [the module](spa.md)'s `requireConsent: true` or
   [the React component](next.md)'s `requireConsent`. Use one tracker.
   Align `privacy.respect_gpc` and the tracker option `respectGpc`,
   both true here. If even the download must wait, defer loading too.
4. Subscribe to readiness, changes and withdrawal before reading the
   current choice. Use a fresh snapshot after each signal, including
   after a restored page. Discard out-of-order async results. An
   integration with no reliable withdrawal path must stay disabled.

The [runnable adapter](../../examples/recipes/spa/consent.js) expects a
synchronous current snapshot and an initialization/change subscription.
For a provider that loads late, register the listener first and have
`read()` return no choice until ready. Integrate with its own API.
For example, after initializing a waiting tracker once, pass the
site's existing controls through this projection.

```js
connectConsent({
  read: () => ({ analytics: sitePreferences.currentVisitChoice() }),
  subscribe: notify => sitePreferences.onReadyOrChange(notify)
}, consent)
```

Here only the exact value `"allow"` for this purpose means yes.
The [SPA](../../examples/recipes/spa/app.js) uses its own two example
buttons in place of a consent service. Choose **Decline analytics** at
any point to withdraw, or **Allow analytics** to grant. This isolated
sample stores only `allow` or `deny` in the site's tab-scoped
`sessionStorage` entry `example.analytics.v1`, separate from the
cookieless tracker. It reads the entry on reload and on a persisted
`pageshow`. A blocked read leaves collection off. A failed write stops
it on this page. The example has no cross-tab or account synchronization.
Do not reuse this storage in place of an existing preferences tool.

The tracker follows client navigation. Calling `consent(true)` releases
the current held page view once. Refused custom activity is dropped.
A pending browser identify can also be released. Avoid calling identify
before its separate grant and use `reset()` to clear held identification
on sign-out. Stop optional calls and call `consent(false)` when consent
is withdrawn. Never replay refused actions or rely on browser withdrawal
to recall in-flight sends or erase prior records.

If using [persistent identity](../persistent-identity.md), check the
Extended setting, separate purpose authorization, explicit tracker opt-in,
expiry and HTTPS proxy. Withdrawal requests deletion of the HttpOnly
credential. A blocked request, GPC or another tab can leave a cookie in
place. Test revocation and cleanup at the proxy before relying on them.

## Check the backend independently

The [backend example](../../examples/recipes/backend.mjs) takes a trusted
account and a synchronous policy lookup supplied by the site. It uses
separate clients for ingest and test revenue. The browser sample has no
server permission bridge. Keep backend reporting off until the site can
verify its own current choice. Never trust a browser-supplied user ID,
revision, grant header or checkout IDs as authority. Enforce the site's
GPC policy on incoming requests and in the stored decision used by jobs.
Here any Sec-GPC header blocks optional reporting. Unknown policy fails
closed. Increment the decision revision on every change.

| Path | Check at the point of sending |
| --- | --- |
| Public server page | With visit permission, `pageRequest` takes `{consent:true}` and reads Sec-GPC from the request. Avoid double-counting a tracked page. |
| Server event | Check Extended and account activity permission before calling `track`, including for a job with no browser request. |
| Identify | Check visit and account permission before supplying browser proof or calling backend `identify`. |
| Checkout | This example omits browser identifiers. Elsewhere, gate `ids()` and each handoff, recheck after awaiting IDs, discard them on refusal, and omit analytics metadata. An account link can expose a shared session. |
| Payment callback | Authenticate the provider and order. Complete necessary billing independently. Only send optional test revenue if the account and payment grants were present at checkout and are still current under the same revision. |

The example holds that revision in a closure for one synthetic order.
Bind it to the correct order and account on a real backend, with fresh
checks on delayed delivery, retries, renewals and refunds. A revoked and
later restored grant does not authorize an old callback. Backend events,
backend identify and revenue have no automatic browser consent gate.
An already connected direct Stripe webhook can continue receiving and
linking payments, including through existing customer references. Omitting
checkout IDs alone cannot disable that path. If your policy requires a
decision per payment, keep the direct analytics webhook disconnected and
use a gated backend path. Never process the same payment through both.
Declining analytics neither cancels billing nor deletes earlier records.

## Test only with synthetic traffic

Use the [development prerequisites](../../CLAUDE.md#commands). The first
command runs with an intercepted collector. The second uses local doubles.

```
pnpm test:e2e e2e/consent-recipe.spec.mjs
pnpm exec vitest run --config vitest.root.config.mjs scripts/consent-recipe.test.mjs
```

Inspect attempted sends before checking accepted events. A fresh page,
decline, unknown choice and GPC must send no analytics. Grant, navigate,
reload and check one view per public page plus one allowed custom event.
Withdraw, revisit and reload. Check no additional sends, storage or ID
handoff. Test backend paths separately. A clean drop counter alone cannot
verify a gate. These examples do not test a real consent service, secure
persistent cookies or a processor.

For the owner-led `#108` exercise, request `--analytics-mode extended` at
creation for the attributed payment, with the owner's explicit consent
policy. Use the in-repository fake Stripe and an authorized synthetic
purchase only. The simulated backend callback above tests gating only.
For the Privacy alternative use a separate site, omit identify, Stripe
and individual payments and optionally show [daily totals](../daily-sales.md).
That alternative cannot demonstrate attributed checkout. The owner picks
the fresh agent, resolves human steps and checks the run log for secrets.
