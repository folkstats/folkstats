# Rehearse a Plausible migration and hand off the decision

## Prompt for a fresh agent

> Work only in a disposable development checkout of Folkstats. Read
> the rehearsal below and run its one command. Use the built-in synthetic
> sample and local fake only. Do not inspect credentials, supply site
> data, use a real provider, change tracking or publish anything. Report
> elapsed time, the missing evidence, the interrupted and repeated upload,
> the changed map, the offline totals from both interfaces and the rollback
> outcome. On any failure stop and report only the failed step. State
> which decisions and real-site tests still belong to the owner.

## Rehearsal

Use a prepared checkout with Node from `.nvmrc`, the locked dependencies,
Docker and Playwright Chromium as described in [CLAUDE.md](../CLAUDE.md).
Use a clean shell without deployment overrides and a local Docker host.
Use a free loopback port. Choose a fresh Compose project for every run.
The shell below uses its process id in the project name. The harness
deletes the named test project, including its volumes.

```sh
MM_E2E_PROJECT="mm-rehearsal-$$" METRICS_PORT=3494 pnpm test:e2e e2e/migration.spec.mjs
```

[The sample](../e2e/migration.mjs) serves two versions of one product
page. Chromium grants synthetic consent and clicks the same button on
each version. A local collector checks the built tracker. Outbound
navigation is suppressed. A separate local fake serves historical
reports for both versions using the Plausible Stats API v2 contract.
The fake and sample collector both use loopback. The CLI, Folkstats API,
PostgreSQL and dashboard run from this checkout. Nothing sends email. Do not pass
credentials. The fixture creates a temporary Extended site and scoped
key in a disposable stack. The site, permissions, dates and approvals
are fixed inside the test. They authorize no changes elsewhere.

Read the [flow assertions](../e2e/migration.spec.mjs) alongside the
result. A passing run demonstrates the following sequence.

1. The sample produces two page views and two outbound events with
   one stable button code. Historical rows cover two closed UTC days.
   A device report lacks one day. The staged copy fails verification
   and no import is selected.
2. Restoring the missing report changes the plan. The third committed
   batch loses its response. Looking up the import by plan finds three
   stored rows. Verification rejects the interrupted copy. Applying
   the same plan replays three batches. One more run reuses the same
   revision without adding any rows.
3. Exact verification passes for both renamed page rows and both link
   rows. The test explicitly activates that revision. Correcting an
   ownership start date invalidates the old approval, even with no
   change to the totals. A complete replacement is planned, staged,
   verified and explicitly activated.
4. The fake shuts down and the CLI loses access to its provider key.
   The CLI reads 12 page views and five outbound clicks by mapped code.
   The dashboard independently shows 12 imported page views. These
   historical totals are synthetic and separate from the sample clicks.
5. The test previews and confirms restoration of the earlier revision,
   then previews and confirms a return to native reports alone. The
   original native total for these dates is zero. It previews removal
   of the replacement and checks it is still available. Cleanup revokes
   the scoped key, archives the temporary site and tears down the stack.

Record only elapsed time, counts, gaps and anonymous conclusions.
The Playwright total includes stack startup and teardown. The case
duration measures the rehearsed flow after setup. A pass covers one
synthetic case. It cannot measure delivery on a real site, prove the
provider is complete or compare two live trackers. Repeat after changing
the provider contract, application, mapping, settings, dates or build.

## Owner handoff for a real deployment

Keep the existing collector running. Hand off this checklist to the
owner. Use the [migration guide](migration.md) for individual commands.
Review each operation on its own. The rehearsal is never a reason to
confirm one.

1. **Approve the deployment and scope.** Confirm owner setup and a supported
   deployment first. The [setup command](../AGENTS.md) (`#95`) covers
   development. Verify [proxy and health checks](operations.md) (`#85`)
   and the deployment's privacy and logging checks (`#96`). Confirm
   consent, GPC, paths, public codes, bot rules and the site's fixed
   analytics mode. Check the install recipe (`#103`) against the
   application, the agent guide (`#105`) and an independent fresh setup
   (`#108`). Check network policy and delivery on the deployed pages.
   Leave optional email reports disabled.
2. **Grant only the needed access.** The owner verifies the HTTPS
   source origin and supplies `PLAUSIBLE_API_KEY` to an operator on a
   trusted machine. The separate Folkstats origin and site-scoped key use
   `METRICS_URL` and `METRICS_API_KEY`. Never share values or save them
   in config, commands, chat or tickets. Inspection and planning use
   only Plausible. Queries and the parallel comparison require Folkstats
   `read`. Status, frozen verification, rollback and removal require
   `manage`. Staging and activation require both. Verification and
   comparison also reread the source.
3. **Decide which history is usable.** Follow the
   [read-only inspection](plausible-notes.md#owner-run-read-only-smoke-check).
   This exercise targets Stats API v2 with site and goal metadata.
   Daily-only v1 cannot establish mapped history. Confirm the provider
   and destination use the same reporting zone. Resolve differences
   before planning. Never repair mismatched calendar days by relabelling
   them. Choose inclusive closed days, goals, prior-import treatment
   and the first native day. Confirm historical ownership and button
   changes privately. Preserve the old reports for any unsupported
   metric, unresolved ownership, missing interval or unavailable goal.
   Imported aggregates cannot recreate individual journeys, payment
   attribution or distinct people across history and native dates.
4. **Approve staged evidence.** Review the destination UUID and slug,
   interval, map, plan fingerprint, coverage and every omitted report.
   After approval, stage and [verify the frozen copy](migration.md#verify-a-frozen-import).
   Save the plan, import ID and prior selection privately. An exact
   match covers only the requested evidence. Never activate a failed
   verification. Any changed mapping, new day or corrected source needs
   a fresh full-interval plan and review.
5. **Measure a real overlap.** Before collection, the owner records the
   [thresholds and dates](migration.md#owner-comparison-sheet) for
   seven full local days. Run both trackers under the agreed controls.
   Verify the real host, network, consent paths and delivery at both
   ends. Compare native people, page views and top sources with the
   original thresholds. Investigate every gap. Keep this analytics
   handoff separate from `#90`'s payment validation. Digest previews
   (`#22`, `#26`) are optional future work.
6. **Approve the switch separately.** Refresh and verify the full
   archive through the last agreed provider day. Get explicit approval
   for [activation](migration.md#select-historical-coverage), then check
   the imported, combined and native views at the boundary. Activation
   selects data. It changes no site scripts. Only the owner can approve
   retiring the old tracker. Check real native delivery, counts and
   expected gaps after the change. Record the date, elapsed time,
   anonymous differences, limitations and the owner's decision only.
7. **Keep a way back.** If the switch fails, the owner restores the old
   tracker separately. Preview rollback and confirm the exact impact
   before selecting the prior revision or native-only reporting. Keep
   the earlier copy until the owner decides otherwise. Permanent removal
   needs a fresh preview and its own explicit approval. Revoke temporary
   access and keep private materials outside this repository.
