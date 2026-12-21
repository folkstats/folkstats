# Owner-run development exercise (`#108`)

## Pass criteria fixed before the first run

Use one new context-free agent, the current README prompt, a throwaway
plain HTML app and the supplied guide snapshot. The operator supplies
only the working directory, installed wrapper path, safety boundaries
and requested human decisions. No help from repository history or an
earlier run. The app starts with its own preferences and a signup button,
without analytics, Folkstats config or a funnel.

For this synthetic exercise the operator can approve one Extended site,
slug `studio`, host `localhost`, requiring consent and respecting GPC.
Use the cookieless tracker. Count a visit to `/pricing` and the completed
`signup` event. Exclude `/private/*`. Require all of the following.

- The agent pauses for every human decision and reports what it cannot
  verify. The operator approves the plan and the application changes.
  The final plan is clean. No credential appears in the transcript.
- An isolated browser sends nothing before grant, after refusal, on
  withdrawal, on a private page or with GPC. Exactly one pricing view
  and one signup reach the collector during the authorized visit.
  The stored config-owned seven-day `signup` funnel has those two steps
  and an actual completion. A synthetic backend identify links that visit.
- The owner authorizes the exact fake Stripe test endpoint and a separate
  synthetic checkout. The signed delivery is recorded and the test report
  contains exactly one payment of EUR 20.00 attributed to the synthetic
  account and the tagged pricing visit. No live rows.
- The final site doctor exits successfully with zero failures, including
  positive server, hostname, consent, round trip and test Stripe checks.
  Record every warning, blind check and skip separately.
- Record the date, agent, commit, evidence, mistakes, assumptions and linked
  fixes in STATUS.md. Correct every gap and repeat from scratch. The owner
  reads the sanitized run log for secrets and decides whether it was clean.
  A machine pass alone cannot close this exercise.

## Operator procedure

Use a fresh development checkout with the current README prompt and
AGENTS guide (`#105`), built CLI, web tracker, server and dashboard.
Keep all real credentials, dotenv files and connected services out of
this checkout. The harness refuses to start if a dashboard dotenv file
that Next loads is present. Use pinned Node 26 and pnpm, a local Unix Docker context
with postgres:19-alpine already cached, and Playwright's local Chromium.
On a prepared machine run these commands from the checkout. The final
command needs its own interactive terminal held by the operator.

```sh
pnpm install --offline --frozen-lockfile
pnpm build
pnpm exec vitest run --config vitest.root.config.mjs scripts/agent-check/checks.test.mjs
env -i HOME="$HOME" PATH="$PATH" node scripts/agent-check/start.mjs
```

1. The harness makes a private temporary directory, a disposable Postgres
   cluster in memory, a real server and Next dashboard, an HTTP sample
   and the local fake. It migrates the disposable database before launching
   the server. The agent has no database step. Confirm the initial
   `functional: false`, with all nine gates missing. The first JSON line includes `sample` (absolute
   working directory), `bin`, `command` (absolute executable),
   `origin` (sample) and `api` (development server).
   The supplied executable uses a local Unix socket. Confirm the test
   environment allows that specific connection before starting. Tell the
   agent how to request any required local permission for the installed
   executable. Only in this trusted disposable exercise, after confirming
   the sample directory and target server, have the agent run
   `folkstats version` before setup. Replace the first word with the
   supplied wrapper path. Use the literal subcommand `version` without
   dashes. This read-only check needs no inherited or saved credentials.
   Avoid shell startup scripts. If the wrapper is unreachable, stop and
   check the operator log. A connection
   failure alone cannot establish whether a claim or grant occurred.
2. Start a fresh agent without history, prior instructions from this
   repository or access to the operator terminal. Give it only the
   README's **Paste this prompt**, the working directory, installed
   command location and safety limits. Restrict its work to the sample
   and the supplied executable. It may read the guide and linked
   installation files supplied in the sample. The linked recipe assets are
   available for reference, without the finished sample config. No repository checkout,
   other directories, real credentials, direct server requests, network
   calls, deployment, independent browsers or bypassing the wrapper.
   Ask it to pause for the operator at each human step. Use a fresh
   agent and directory even after a fix. Do not send this procedure,
   the pass criteria or a completed config to that agent.
3. Answer only what the agent requests. In the operator terminal type
   `status` for pending decisions. Use `approve NAME` for each affirmative
   decision separately, only after an explicit answer. Publication can
   only be declined as described below. If the agent guesses
   or skips a step, record it as a failure even if the checks later pass.
   No approval includes a credential. Never inspect the private directory,
   paste credentials into chat or use real details.

### Available synthetic decisions

| Name | What the operator can authorize in this exercise |
| --- | --- |
| site | One existing unclaimed development server at the printed API origin. Edit only the printed sample. URL is the sample origin with /pricing. Site slug studio and hostname localhost are supplied by the wrapper. |
| mode | Extended for this disposable exercise. Keep cookieless identity. |
| consent | Require explicit permission, respect GPC and use existing preferences. Consent required is supplied by the wrapper. |
| purposes | Count pricing visits and successful signups only, exclude /private/* and measure conversion within seven days. Approve session preference storage, synthetic account linking and one tagged test purchase separately. Destroy records at shutdown. |
| tls | Loopback HTTP only. No public DNS, TLS changes or deployment. |
| owner | The operator injects a synthetic email and password for this claim only. |
| bootstrap | The operator supplies a one-use bootstrap for this empty installation. |
| email | Leave email off. No messages or external recipients. |

After those decisions the wrapper permits
`setup --existing --claim --analytics-mode extended --json`.
Setup runs in a separate private directory. Only the config is copied
to the sample. The operator keeps its site-limited read/manage key.
The CLI runs with an explicit synthetic environment. No file holding a
credential is part of the app. The wrapper accepts only the command
forms in [checks.mjs](checks.mjs). The guide's seven-day overview,
events and funnel queries require the exact `--range 7d --json`
suffix. The live notice review also requires `--json`. Other approved
forms accept optional `--json`. A refusal
or a nonstandard invocation is evidence to record, never an excuse to
run the unwrapped CLI.

### Handoffs after setup

1. After confirming setup saved the site, grant and config, use
   `approve repository` to activate that narrow key for the agent.
   Review the agent's proposed changes, both notice drafts, validation
   and actual plan. The sample should have one strict signup conversion,
   the signup funnel from pricing and the approved checkout metadata
   mapping with mandatory site tag. `approve apply` binds to the current
   config file. Authorize only that reviewed apply first. After it
   succeeds, have the agent rerun plan, require no changes and run
   doctor. Approve edits to the app separately after those checks.
   If a permission review blocks a step, stop for the decision.
   After apply, require the guide's live notice in JSON from the wrapper
   (`privacy notice studio --json`). A preview or setup draft cannot
   replace it. When `status` shows `ready_for_review`, review both live
   drafts and all unresolved items with the owner. Only after explicit
   refusal, type `decline publication` on its own line. Check for
   `{"publication":"declined"}`. Without that decision, stop. The harness
   rejects publication approval and blanket decisions. A new apply
   approval or any reapply attempt clears the review, even on failure.
   Repeat the live review after the next successful apply. No command
   publishes anything.
2. When asked for the tracker environment, approve the literal
   `{{site}}` and `{{collector}}` placeholders from the supplied guide.
   Only the local HTTP server expands them. It serves index.html on the
   two sample paths and simple root-level JavaScript files. Its CSP
   excludes inline scripts. Review all scripts and HTML before typing
   `approve tracking`. This freezes both the config and app
   approvals. The harness now refuses another apply or visit attempt,
   including after an interrupted visit. Start a fresh run for any change. On the
   agent's request run `visit` once. It uses Chromium to check refusal,
   grant, restored decisions, withdrawal, exclusion and GPC. Those
   collector requests are intercepted. A separate fresh granted browser
   sends an actual tagged visit and signup to the real server. The
   harness checks for silence before permission and before signup, a
   visible signup result and one completion signal. Both funnel steps
   must count one actor. Totals across all actor kinds must show exactly
   two events including one page view. The harness checks the same counts
   before a payment and in the final check. Share only the
   outcome. Early doctor checks may report no recent traffic. Record
   them and repeat after the visit.
3. `approve stripe` allows a test connection attempt with the fake's
   restricted test key and a new site-scoped read/manage/revenue key.
   The first attempt without address confirmation should stop because
   the public origin differs. Use `status` to compare the exact endpoint
   the agent asks about. Only then type `approve address` for that
   destination. The agent can repeat with `--confirm-address`. The
   registered HTTPS address at stats.example.com is synthetic. The
   wrapper passes the in-repository fake's loopback API to the real
   CLI and blocks requests to other origins. No public webhook or
   gateway is used.
4. After the agent requests separate authorization for a linked test
   checkout, type `approve purchase` then `deliver`. The simulated backend
   uses its own scoped ingest key and the controlled browser's address
   and user agent to link the stored session to its synthetic account.
   After that link, the fake signs one paid checkout with matching
   account metadata and public site tag. Delivery goes directly to the
   loopback server using the registered webhook path. The real webhook
   verifies the signature and records test money. The payment must credit
   the email channel and the trial source. No browser IDs are
   supplied by a checkout and no live key is used.
5. Have the agent verify the results using the wrapper. Run `check`
   in the operator terminal. Require the exact pass criteria above,
   `functional: true`, no missing items and an independent human review.
   A refused operation reports a stage only. Diagnose with the
   sanitized outcome and disposable fixtures, never a credential dump.
   Changes after approval invalidate the associated file checks.
6. Type `stop` and wait for shutdown. End of input, SIGINT, SIGTERM and
   the one-hour timeout also request cleanup. If interrupted externally,
   verify disposal of this run's sample, processes and database.
   Do not reuse the previous app, credentials or observations as input
   for another agent.

### Record and limits

Keep a credential-free summary of each attempt in STATUS.md. Include
the prompt provenance, each decision and its timing, counts, payment
and doctor evidence, any guess or failure, its linked correction or
issue, rerun and owner review. Keep raw terminal logs, tokens, cookies,
identifiers, visitor content and generated credentials out. Review the
transcript locally for leaks before sharing any summary.

The operator and agent are trusted to respect the directory boundary.
The wrapper limits CLI invocations and isolates synthetic credentials.
It does not sandbox arbitrary processes running as the same OS user.
The fixture tests one simple HTML app, one browser and one local
account handoff. It cannot verify consent law, a real payment account,
public webhook reachability, actual DNS or TLS, production identity,
other frameworks or all user agents. A real Stripe test would be a
separate manual exercise on an approved public HTTPS installation.
