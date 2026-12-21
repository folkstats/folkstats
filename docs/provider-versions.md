# Quarterly provider review

Review on January 8, April 8, July 8 and October 8. Start with
`#483`
on 2027-01-08. Check earlier when a provider announces a deadline.
The maintainer records the review in GitHub and opens the next review
issue before closing this one. This is a manual review.

| Integration | Where to check the contract | What to exercise |
| --- | --- | --- |
| [Polar](polar-notes.md) | [Revenue mapper](../packages/core/src/polar-mapping.ts) and [list requests](../packages/cli/src/polar-provider.ts) | Signed deliveries, replay and independent totals. Follow the [upgrade procedure](polar-notes.md#changing-the-polar-version). |
| [Stripe](stripe-notes.md) | [Version and major release](../apps/server/src/stripe/version.ts) and the CLI's read requests | Endpoint version, event shapes, refund and dispute totals, retries and reconciliation. |
| [Plausible](plausible-notes.md) | [Migration client](../packages/cli/src/plausible/) | Stats v2, optional v1 calls, self-hosted compatibility, paging and incomplete history. |
| [Search Console](search-console.md) | [Property access](../apps/server/src/search-console/provider.ts) and [reports](../apps/server/src/search-console/analytics.ts) | Read-only authorization, property selection, paging and incomplete days. Keep search terms disabled. |

1. Inventory clients, SDKs and configured endpoints separately. Compare the
   actual pins with official release notes, supported versions and retirement
   dates. Link the sources and date the review. Record unknowns explicitly.
2. Compare the fields we use, including currency units, nulls, error handling,
   pagination, scopes and private fields. Exercise changed contracts against
   synthetic fixtures. For account checks, get operator approval and report
   aggregate results only. Record gaps where an endpoint or event was absent.
3. For each provider, record the decision to keep or change the pin, who
   owns the next action, its deadline and the next check. File upgrade work
   before removal. Include operator steps, rollback and old deliveries.
   A review changes no provider settings.
