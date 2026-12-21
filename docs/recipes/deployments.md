# Mark a successful deployment

[release-marker.mjs](../../examples/release-marker.mjs) is a standalone
Node 26 sender. Copy the reviewed file to a trusted job or use it from
this checkout. It needs no package install, repository access or provider
SDK. It sends a change marker only. It never counts a visit, sale or
conversion. A marker near a traffic change does not establish a cause.

## Try it without a provider

Run this in a clean shell outside GitHub Actions. These values describe a
synthetic release for preview only. No secret, account or network is
needed. The timestamp is the deployment's completion time.

```sh
export RELEASE_SOURCE=ci RELEASE_OPERATION=deploy
export RELEASE_ENVIRONMENT=production RELEASE_STATUS=success RELEASE_LIVE=true
export RELEASE_ID=sample-release-42 RELEASE_TIME=2026-03-08T03:01:02.321-07:00
export METRICS_SITE_ID=4a287c65-72ba-4f84-99e9-d393ce77648d
export METRICS_URL=https://metrics.example.test
node examples/release-marker.mjs
```

Expect a preview of **Production release** at `2026-03-08T10:01:02.321Z`.
Close the sample shell. Never use these success constants for a real
deployment. In a separate environment the trusted release controller
must supply the actual target, deployment result, operation, unique ID
and completion timestamp. Set `RELEASE_LIVE=true` only after confirming
the intended revision is serving production. A completed build, accepted
deploy request or passing test is insufficient. Leave the marker off if
the controller cannot prove that handoff.

## Human approval and setup

1. Ask the owner which site, HTTPS origin, production project, instant,
   public caption and **one** publisher to use. Confirm the deployment
   job and its trust boundary. Do not edit or trigger the production
   pipeline without separate authorization. Practice with a disposable
   site and synthetic successes and failures first.
2. In that site's existing `metrics.config.json`, set
   `site.settings.marker_automation` to `true`. Preserve the other fields.
   Run `folkstats validate` and `folkstats plan --json`.
   Inspect the proposed change with the owner, apply with
   `folkstats apply` only after approval and confirm a clean plan.
   The policy works in both analytics modes and starts off.
3. Have the signed-in owner [grant one site-only markers key](../site-markers.md#give-a-job-its-own-key).
   Keep it in the publisher's secret store as `METRICS_MARKERS_KEY`.
   Supply the approved site UUID as `METRICS_SITE_ID` and canonical HTTPS
   origin as `METRICS_URL`, with no path or trailing slash. Other keys,
   owner sessions and a repository's ordinary manage key cannot deliver
   markers. Use separate credentials for planning and verification.
4. Keep these values outside source, build jobs, artifacts, PR or fork
   jobs, browser bundles and deployment metadata. Disable debug and shell
   tracing. Never dump a provider event, header, token or environment.
   Pin trusted Node and sender paths and use an isolated runner. Never
   take executable paths, destinations or environment overrides from an
   event. Do not install dependencies or execute application code in this
   job. A script guard cannot protect a credential already exposed.
5. Preview with no argument. After approval run
   `node examples/release-marker.mjs --send` as a separate nonblocking
   job. It makes one POST to `/v1/sites/{id}/markers/deliver` using Bearer
   authentication. It refuses redirects. Each HTTP call times out after
   six seconds. Cap the external job and its input stream as well. A failed analytics call must
   never gate a release or cause the deploy job to run again.

The sender supplies the deployment category, production environment,
success status, fixed caption, source, UTC instant and SHA-256 reference
derived from the opaque deployment ID. The server hashes the reference
again. Do not put an author, branch, URL, commit description, key or
customer identifier in a label or ID. The [CLI alternative](../site-markers.md#report-one-successful-production-deployment)
uses `folkstats markers deliver` with the same fields and reference.
The CLI expects the marker key as `METRICS_API_KEY`, while this sender
reads only `METRICS_MARKERS_KEY`. Do not enable both paths.

## GitHub Actions

Use the existing trusted **push to protected main** workflow. Add this
job only after a human approves. The existing job named `deploy` must
wait for production and export the six trusted release outputs shown
below. They are a contract with that job, not built-in GitHub outputs.
Use an isolated ephemeral runner restricted to this trusted workflow
with the reviewed sender preinstalled. Protect the separate
`release-markers` environment, restrict it to main, pin the numeric
repository ID in its variables and configure any required approvals.

```yaml
# Under jobs in the existing trusted release workflow
mark_release:
  needs: deploy
  if: >-
    github.event_name == 'push' && github.ref == 'refs/heads/main' &&
    github.ref_protected && needs.deploy.result == 'success' &&
    needs.deploy.outputs.environment == 'production' &&
    needs.deploy.outputs.status == 'success' &&
    needs.deploy.outputs.live == 'true'
  runs-on: [self-hosted, isolated-marker]
  permissions: {}
  environment:
    name: release-markers
    deployment: false
  timeout-minutes: 1
  continue-on-error: true
  steps:
    - name: Record verified release
      env:
        METRICS_SITE_ID: ${{ vars.METRICS_SITE_ID }}
        METRICS_URL: ${{ vars.METRICS_URL }}
        METRICS_MARKERS_KEY: ${{ secrets.METRICS_MARKERS_KEY }}
        EXPECTED_REPOSITORY_ID: ${{ vars.EXPECTED_REPOSITORY_ID }}
        DEPLOY_JOB_RESULT: ${{ needs.deploy.result }}
        RELEASE_SOURCE: github
        RELEASE_OPERATION: ${{ needs.deploy.outputs.operation }}
        RELEASE_ENVIRONMENT: ${{ needs.deploy.outputs.environment }}
        RELEASE_LIVE: ${{ needs.deploy.outputs.live }}
        RELEASE_STATUS: ${{ needs.deploy.outputs.status }}
        RELEASE_ID: ${{ needs.deploy.outputs.deployment_id }}
        RELEASE_TIME: ${{ needs.deploy.outputs.completed_at }}
      run: /opt/markers/node /opt/markers/release-marker.mjs --send
```

No checkout or GitHub token permissions are needed. Never run this job
on a runner shared with untrusted builds. Exclude both pull request
events, including `pull_request_target`, and privileged jobs that consume
untrusted artifacts. The sender checks GitHub's Actions, event, protected
ref and repository variables in addition to the job result. It refuses
other publisher modes in Actions. The runner must support
`deployment: false`, which avoids creating a second deployment and is
incompatible with custom deployment protection rules. Where the required
isolation or protection is unavailable, use an approved external job.
Do not rely on a second workflow triggered by a status emitted using
`GITHUB_TOKEN`.

Checked 2026-12-13 against GitHub's [job outputs and results](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#needs-context),
[runner variables](https://docs.github.com/en/actions/reference/workflows-and-actions/variables),
[job syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax),
[environment secrets](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments),
[fork restrictions](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)
and [trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

## Vercel

Use an external trusted HTTPS receiver. Never add a publisher to the
Vercel build. As checked 2026-12-13, [account webhooks](https://vercel.com/docs/webhooks)
require Pro or Enterprise. Select **Deployment Promoted** for one project.
[The event reference](https://vercel.com/docs/webhooks/webhooks-api)
distinguishes production promotion from deployment success. A staged
deployment can pass checks without serving production.
[Promotion](https://vercel.com/docs/deployments/promoting-a-deployment)
may be automatic or manual. An instant rollback event indicates acceptance
before the switch is necessarily complete.

Configure `RELEASE_SOURCE=vercel`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`
and a separate private `VERCEL_WEBHOOK_SECRET` on the receiver. The
receiver must cap requests at 256 KiB, enforce timeouts and authenticate
before queuing work. For a synchronous adapter, run the sender directly
with those fixed settings, the single `x-vercel-signature` header in
`VERCEL_SIGNATURE` and the **unchanged raw bytes** on standard input.
Close the stream. Never parse and reserialize the JSON or invoke a shell
with event text. Do not map the rest of the inbound headers to environment
variables. Folkstats itself does not accept a Vercel webhook.

The sender verifies the hex HMAC-SHA1 over the raw body in constant time
using Vercel's contract. It requires `type=deployment.promoted`,
the configured `payload.team.id` and `payload.project.id`. It uses
`payload.deployment.id` and event `createdAt`, not the delivery ID.
A missing team is unsupported. No target field is required by the
promoted event. A contradictory nonproduction target is refused. Ignore
ready, succeeded, preview, error, canceled and rollback events. Return
success to the provider only for authenticated handled deliveries, an
intentional skip after authentication, or durable acceptance. Vercel
documents retries for up to 24 hours. Do not log bodies.

If the hook or a safe receiver is unavailable, an external controller
can instead [read the production alias](https://vercel.com/docs/rest-api/aliases/get-an-alias)
with an approved Vercel Bearer token. Require the exact team, project,
fixed production domain and expected new successful deployment ID
matching `deploymentId`. Use the generic job only if the release and
completion instant are independently confirmed. This alternative needs
its own adapter. Polling can miss rapid replacements.

## Cloudflare Pages

A Pages build ends too early. Run a trusted external job with
`RELEASE_SOURCE=cloudflare`, `CF_ACCOUNT_ID`, project name `CF_PROJECT`,
`CF_PROJECT_ID`, and a separate account-scoped `CF_PAGES_READ_TOKEN`
with Pages Metadata Read. Pass the expected new deployment ID and operation
from your release controller in `RELEASE_ID` and `RELEASE_OPERATION`.
[Pages notifications](https://developers.cloudflare.com/notifications/notification-available/)
can wake a job using project, production and Deployment success filters.
For a [generic webhook](https://developers.cloudflare.com/notifications/get-started/configure-webhooks/)
require the separate `cf-webhook-auth` secret. Do not treat a notification
as proof or forward the event to Folkstats.

Both preview and send read the [Pages project](https://developers.cloudflare.com/api/pages/methods/get/)
over the Cloudflare API using the approved account and project. The
sender verifies API success, project name and ID and requires
`result.canonical_deployment` to match the expected release. It checks
`environment=production`, `latest_stage.name=deploy` and
`latest_stage.status=success` and uses `latest_stage.ended_on`.
No use of the latest build or preview as a fallback. The response is
limited to 512 KiB. Only a fixed summary leaves the job. The
[deployment reference](https://developers.cloudflare.com/api/pages/deployments/methods/get/)
shows timestamps with and without a zone. Skip ambiguous timestamps and
investigate rather than guessing UTC. [Rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/)
can restore a previous production deployment. Never choose an arbitrary
current ID as a new release. These Cloudflare references were checked
2026-12-13.

## Retry, verify and disable

- Use `deploy` or `redeploy` for a new production deployment. Use a
  stable site-unique ID of 1–128 ASCII letters, digits, underscores or
  hyphens. Preserve the same ID across two delivery paths. Keep one
  publisher and the entire original payload for retries. Commit hashes
  alone merge distinct redeployments. Attempt numbers split one release.
  A new deployment, even for the same commit, gets its own ID.
- Use the actual completion time with seconds and Z or an explicit
  offset. The sender truncates fractions to milliseconds. It accepts
  numeric webhook dates in epoch milliseconds, dates from 2000 onward
  and at most five minutes of positive clock skew. It skips rollbacks.
  After verifying a completed rollback the owner can add a separate manual
  marker. Never silently reuse an old deployment as a new release.
- `created` and `replayed` both mean one marker. In a separate terminal
  with site read access, use
  `folkstats markers list UUID --from 2026-03-07 --to 2026-03-09 --json`
  with the real site and its local dates. Follow the cursor if present.
  Check the source, automatic flag and exact instant, including the
  reporting day around midnight. A retry should leave the count unchanged.
- `skipped` means no eligible event. Check target, status, deployment
  ID and approval. `invalid` means bad inputs, signature or unavailable
  provider evidence. Check time zone, clock, account and credentials.
  `refused` means check site, policy, key, request and permissions.
  `conflict` needs owner review of a changed payload or a corrected or
  removed marker. Do not invent a fresh ID. For `unconfirmed`, check the
  site separately. Retry the original record only, with bounded backoff.
  The sender never retries the deploy or a delivery on its own.
- Disable the job and hook, revoke its marker key, remove provider secrets
  and set the site's marker automation policy to false through review and
  apply. Existing markers remain. Recheck for other publishers before
  turning off a shared site policy.

## Verification limits

Run `pnpm exec vitest run --config vitest.root.config.mjs scripts/release-marker.test.mjs`.
The tests exercise the standalone preview and all four adapters with
synthetic outcomes and local request doubles. They cover no live accounts.
They cannot prove a job is isolated, a webhook arrived, a deployer's
attestation is true or a release stayed live. Recheck after changes to
the pipeline, provider event contract, secret scope, site, URL or clock.
