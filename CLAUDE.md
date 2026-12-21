# CLAUDE.md

Guidance for agents developing this repository. An agent that only wants to
install and run Folkstats reads `AGENTS.md` instead.

## What this is

Folkstats is a self-hosted web analytics tool. It ties visitors to
purchases, shows one visitor's journey, and computes funnels over custom
events. A coding agent can set all of it up from the customer's repository.
The server, dashboard and Postgres run on one machine. A fourth,
short-lived container runs database migrations before the server starts.
Reports and alerts are
emailed through [Molted Email](https://molted.email).

It has two jobs. It has to be an analytics tool people would choose on its
own merits, and it shows what Molted is for. The first job comes first: the
analytics work with no email configured.

## Status

The live state of the project is in `STATUS.md`. **Read it first.** It says
what is built, what is verified and what is not, and names the next thing
to do. This file holds rules that stay true. `STATUS.md` holds what is true
today, and it wins when the two disagree.

Keep this repository private under the
[publication hold](docs/release.md#repository-ownership-and-publication-hold).
Write every commit, issue and comment as if strangers read it today.
Selected material may later accompany the public core.

## Commands

Get the toolchain first. Node comes from `.nvmrc` (26.14.0) through a
version manager such as nvm or fnm. Node 26 ships without corepack, so
install pnpm with `npm install -g pnpm@12.26.0`. Then run `pnpm install`.

| Command | Does |
|---|---|
| `pnpm lint` | Biome check in every package and over the root files, through `turbo run` |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm test` | Vitest in every package, and for the scripts at the root. The `web` package builds the tracker first (`tsc` for the types, then `rolldown` bundles the served script and the npm module and minifies the script) and then measures the minified file, so its size test never reads a stale file |
| `pnpm test:integration` | Vitest against a real Postgres named by `TEST_DATABASE_URL`, in its own task and not part of `pnpm test`. It fails with a message when the variable is missing and never skips. Each test file gets a scratch database that the harness creates and drops, and the run fails if one is left behind. It runs at most `WORKERS` files at once (4, in `apps/server/vitest.integration.config.ts`, `#218`), not one for every core, because every file makes its own scratch database on the one Postgres and the machine is often shared. A unit test in `pnpm test` (`src/integration-suite.test.ts`) fails when a file named like an integration test anywhere in the repository is one the suite does not run, when the cap is removed or above 4, when the limits of 30 seconds change, or when the package's script adds a flag. A test whose real work needs longer than 30 seconds carries its own limit with the measurement in a comment, and its file is on `RAISES` in `apps/server/src/testing/raised-limits.ts` with the reason. At run time `src/testing/limits-setup.ts` reads the limit vitest applies to every test and every `beforeAll`, `beforeEach`, `aroundAll` and `aroundEach` hook, and fails a file that raises one and is not on the list, or is on it and raises none. Its self-test `src/testing/limits-self-check.itest.ts` raises one of each of those five kinds and fails when the check did not see all five. It cannot see a limit raised for an `afterAll` or `afterEach` hook alone, because vitest keeps that one inside a closure, nor the limit of an `onTestFailed` or `onTestFinished` handler, which a test adds while it runs. A test that calls `/v1` gets a session from `ownerSession` in `apps/server/src/test-helpers.ts`, a test-only helper that writes an owner and a session row through the store, and sends its cookie and CSRF token. Nothing switches the gate off. **Needs a Postgres 19 that is not a real database** |
| `pnpm build` | `tsc` to `dist/` for the packages and the server, `next build` for the dashboard |
| `pnpm openapi:generate` | Builds the server and writes `apps/server/openapi.json` from its routes. The file is generated and never edited by hand. Biome does not check it |
| `pnpm cli:index` | Rebuilds the CLI and writes [the command and flag index](docs/cli-index.md) from the registry and command help. Run after changing a command or option and commit the file. The CLI unit suite in `pnpm verify` rejects stale output. |
| `pnpm client:generate` | Writes `packages/api-client/src/schema.ts` from `apps/server/openapi.json`. Run it after `pnpm openapi:generate` and commit the file. A unit test in `pnpm test` fails when the committed file is stale. The generator runs on TypeScript 5.9.3, which only that package holds, because `openapi-typescript` needs the TypeScript 5 JavaScript API and the repository's TypeScript 7 has none. Everything else in the package runs on the repository's TypeScript |
| `pnpm openapi:check` | Builds the server and exits non-zero with a message when the committed `apps/server/openapi.json` is stale. A unit test in `pnpm test` makes the same comparison |
| `pnpm config:generate` | Builds `packages/core` and writes `packages/core/metrics.config.schema.json`, the JSON Schema of `metrics.config.json`, from the zod schema in `packages/core/src/config.ts` (`#82`). The file is generated and never edited by hand. Biome does not check it |
| `pnpm config:check` | Builds `packages/core` and exits non-zero with a message when the committed `packages/core/metrics.config.schema.json` is stale. A unit test in `pnpm test` makes the same comparison |
| `pnpm init:env` | Writes `.env` with a new database password, encryption key and bootstrap token, mode 0600. It prints names only and refuses to overwrite an existing file |
| `pnpm demo:seed` | Builds the server, runs the migrations, then writes the demo data (`#19`) into the database named by `METRICS_DATABASE_URL` in the environment. It never takes the address from an argument and never prints it. A missing or malformed variable stops it with a message that names the variable. It makes 24 demo sites with 90 days of traffic, one silent site and one with no events, hostile strings in referrer hosts, paths, event names, property values and campaign values, a few actors that only send server events, and money on the provider `demo` (`#14`), which is purchases, monthly renewals, one refund and one dispute that was won in the whole dataset, one payment in a second currency and one payment in test mode, drawn from a fork of the seed of its own so the events and links of a seed are the same as before. The revenue store resolves every row by its own rules (`#227`), so there is money attributed through a linked user, through a checkout session, by a customer and by a payment, and money in each of the three unexplained states. The seed writes no state and links nothing for money, and prints how many rows are in each state. It never writes money into a site that is not a demo site, even with `--force`. It links some browser sessions of the two biggest demo sites to users (`#78`) through the store's identify links (`#79`), with a hostile user id of every class on one and one visitor id marked as shared on the other, from a fork of the seed of its own, and never into a site that is not a demo site. One seed gives one dataset. Options are `--seed TEXT`, `--end YYYY-MM-DD` (the day after the last day, default today at 00:00 UTC, and 2000-03-31 or later, so the 90 days start on or after the floor of a revenue time), `--scale N` or `--events N` (about that many events, at least 5000, and not both), and `--force`. It refuses before it writes anything when a site it needs exists, is not a demo site and holds events, when a slug is taken by a site that is not a demo site, when a host name belongs to another site, or when its demo sites are still there. Demo sites are explicitly Extended. `--force` lets it write into an existing Extended site that is not a demo site, which `demo:reset` never removes, and never lets it take a host name from another site. It prints counts, the time and the peak memory, and never a row. A **development tool**, not a product feature, so it has no route (a deliberate exception to surface parity) |
| `pnpm owner:reset` | Builds the server and sets a new password for the install's owner from `METRICS_OWNER_PASSWORD`, in the database named by `METRICS_DATABASE_URL`, both read from the environment and never from an argument. It deletes every session in the same transaction, prints how many and sends no email. In the compose stack the same is `docker compose exec -e METRICS_OWNER_PASSWORD server node dist/owner-reset.js`. It refuses a database that is not migrated and an install that has no owner yet |
| `pnpm demo:reset` | Deletes the demo sites and every event, session, revenue row and customer that belongs to them, and their host names, in one transaction, and nothing else. It takes no options, never drops a partition and says how many it removed. It does not migrate, and refuses a database that is not migrated. **A development tool** |
| `pnpm release:rehearse` | Local [release checks](docs/release.md) with Python 3.10+ and Docker BuildKit. Runs offline package installation and a disposable Compose image check. Use `--packages-only` to skip Docker. Nothing is published. |
| `pnpm verify` | The whole suite in one chain that stops at the first failure. `lint`, `typecheck`, `test`, `build`, `openapi:check`, `config:check`, `test:integration`, `pnpm audit --audit-level high`, `test:stack`, then `test:e2e`. **Needs `TEST_DATABASE_URL`, Docker and a Chromium**, and fails loudly without them. It does not run gitleaks, so scan the commits too |
| `node scripts/sizing/run.mjs target` and `node scripts/sizing/run.mjs tenfold` | [Manual sizing run](scripts/sizing/README.md) for `#101`. Run one at a time after building the checkout. Needs a local Docker daemon, the build cache and several GB of free disk. Uses a new loopback stack per run. No pipeline starts it. |
| `pnpm timing:run --funnel` | The `#87` benchmark uses the `#52` isolated stack, resources, seed and runs below. It creates a saved eight-step signup funnel on the busiest site and times the last 30 days through the authenticated API. The three warm-ups must show progression. Every counted request must answer 200 in under 2,000 ms. Cold is recorded separately. Use the default event count for the mark. A smaller `--events` run only checks the harness. `--mark` is refused in this mode. |
| `pnpm timing:run` | The timing run of issue `#52`. It builds the image, starts the compose stack under its own project name (`MM_TIMING_PROJECT`, port `METRICS_PORT`), claims the stack with the bootstrap token it generated and signs in (`scripts/stack/owner.mjs`, and every measured request carries the session's cookie and CSRF token), sets the limits of the pass mark in `scripts/timing/mark.json` on the three running containers with `docker update`, seeds the demo data inside the server container (`--events N`, default the mark's 5,000,000, with an end date of the day after the run so the 90 days end with the day of the run), measures the requests of the mark over HTTP on loopback (3 runs not counted, then 10 counted, then the first run after a Postgres restart as cold), records the plans of slow statements with `auto_explain` in a separate pass, prints a table and writes the whole result as JSON under `test-results/timing/` (`--out` names another file). The result holds the exact Postgres version and its settings, and for every answer that is not 200 its status, the code of its error body and the lines of the server's log that name the request. Beside the lines of the mark it records, without judging them, the same requests over 7 days, a page load with a filter on a channel, and the last 30 days with the period before, which holds data. `--mark FILE` takes another mark, for a run that must miss. `--slow-ms N` lowers the 200 ms threshold of the plan pass, to see plans at a small size. It tears the stack, its volumes and its image down in every outcome. The free disk is the disk the Docker daemon writes volumes to, always read inside the daemon with `df` in a short-lived `postgres:19-alpine` container on an anonymous volume (`disk.measured_by` in the result), before the build, after it, after the seed and at the end (`#281`). The run stops with exit 2 when `docker version` does not answer within 30 seconds, when there is less than 900 bytes an event plus 1.5 GB before the build, and when a reading before the build, after it or after the seed fails or takes more than five minutes, whether the image is still being pulled or `df` itself hangs (it runs under `--init`, so the signal that ends it reaches it). A reading that fails at the end, after the teardown, is printed as a warning line and kept in the result as `disk.at_end_error`, and the run prints its table and verdict and exits with the verdict's code. **On a Mac with Docker Desktop** the room has to be on Docker Desktop's own virtual disk, whose size is a setting of Docker Desktop, and free space on the Mac's own disk does not count. Exit 0 on a pass, 1 on a miss, 2 on a run that could not be made. **Needs Docker, several gigabytes of disk and minutes** (the full size takes much longer). **Not part of `pnpm verify`** and no pipeline starts it. Changing a number in `mark.json` is changing the mark and the issue says so first, and a test (`scripts/timing/mark.test.mjs`) fails when a number of the file differs from the issue's |
| `pnpm bots:compare` | Builds the server and runs `scripts/bots/compare.mjs`, which is not in the server's build or its image and reads the two public lists of declared bots (monperrus/crawler-user-agents and ai-robots-txt/ai.robots.txt) from their default branches over the network, and prints each upstream entry that the rules file `apps/server/src/bots/rules.ts` calls a person. It runs no pattern from the lists and never writes a rule, because each rule needs review and a test in `rules.test.ts` (`#57`). A **development tool**, with no route. Not part of `pnpm verify` |
| `pnpm merge:gate <n>` | Reads pull request `<n>` and its `ci` runs through `gh api`. Exits 0 and prints the head commit only when the pull request is open, not a draft, has no conflict, and the newest `ci` run for that head commit completed with success. It refuses a missing, queued or failed run, a run for an older commit, a conflict and any API error, with one line on stderr. Needs `gh` signed in, or `GITHUB_REPOSITORY` and the same |
| `pnpm test:stack` | Builds the image, starts the compose stack under its own project name and port, checks it and removes it. After its first test it claims the stack with the token it generated and signs in, and it runs the password reset command in the server container. **Needs Docker.** Not part of `pnpm test` |
| `pnpm bots:bench` | Run the [bot bench](docs/bot-detection.md#example-app-bench-115) against the loopback example. Includes slow Chromium and the missing-field replay. Same Chromium as below. No Docker |
| `pnpm test:e2e` | Playwright, Chromium only. It builds `packages/core`, `packages/web`, `packages/node`, `packages/api-client`, `packages/cli`, `apps/mcp` and `apps/server`, then runs every spec in `e2e/`. Every spec takes `test` from `e2e/fixtures.mjs`, which fails a test whose browser asked for any address outside loopback (the request is refused before it leaves, `e2e/guard.mjs`). `delivery.spec.mjs`, `tracker.spec.mjs`, `network-guard.spec.mjs` and `next-app.spec.mjs` need **no Docker** and start their own loopback servers. `next-app.spec.mjs` builds and starts the example Next.js app in `packages/web/example` (`#86`), which takes a minute or more. A flow that asks for the `stack` fixture gets one compose stack with the demo data in it (`skeleton.spec.mjs`, `smoke.spec.mjs`, `freshness.spec.mjs`, `overview.spec.mjs`, `sign-in.spec.mjs`, `sites.spec.mjs`, `timeline.spec.mjs`, `visitor-text.spec.mjs` and `visitors.spec.mjs`). The first such flow builds the image, starts the stack under its own project name and port, seeds it inside the server container (`demo:seed` with seed `e2e` and end `2026-12-01`, so every run has the same data), and claims it with the token it generated. A flow signs a browser context in with `stack.signIn(context)` and sends `await stack.headers()` with a request to `/v1`. `sign-in.spec.mjs` removes the owner with a test-only step inside the server container to see the claim form, and claims it again with the same owner. A run that selects no such flow starts no stack. At the end of every run, passed or failed, the global teardown removes the stack and its image. A failing flow makes the command exit non-zero. `takeScreenshots` (the `screenshots` fixture) writes four images of the page a flow is on, light and dark at 1280 and 390 pixels wide, to `test-results/screens/<flow>/`, and the run prints that folder. Nothing compares pixels. **Needs a Chromium, and Docker for the flows that use the stack.** Install Playwright's own with `pnpm exec playwright install chromium`, or set `MM_CHROMIUM_PATH` to a Chromium that is already installed. `MM_E2E_PROJECT` and `METRICS_PORT` choose the stack's project name and port. Run one flow with `pnpm test:e2e e2e/smoke.spec.mjs`, or one test with `-g "words of its title"`. See "Writing a flow" in `CONTRIBUTING.md`. Not part of `pnpm test` |

The [recipe flows](examples/recipes/README.md) (`#103`) use the stack,
the built CLI and loopback apps. The Next.js production build runs in
`packages/web/recipe`, separate from the SDK example in `packages/web/example`.

Only `build` is cached by turbo. Lint, typecheck and the tests always run,
because a check that replays an old answer is not a check, and several tests
read files outside their own package, such as `apps/server/openapi.json`,
`docs/design.md` and `db/migrations`.

CI is `.github/workflows/ci.yml`, named `ci`. **It is paused since
2026-12-06 by the owner's decision.** It runs only when started by hand from
the Actions page (`workflow_dispatch`), and the suite runs locally with
`pnpm verify` before every merge. To switch it back on, restore the
`pull_request` and `push` triggers, which are left in the file as commented
lines. When it runs, its jobs each report their own status. They are
`lint`, `typecheck`, `test` (unit tests, build, `openapi:check` and
`config:check`),
`integration` (a Postgres 19 started in the job), `secrets` (gitleaks over
the commits of the change, with checks that the scanner can read the commits
and flag a planted secret), `audit` (`pnpm audit --audit-level high`),
`image` (`pnpm test:stack`) and `e2e` (`pnpm test:e2e`, with Chromium
installed in the job). It uses no secret and a read-only token.

**The server outside Compose.** Build with `pnpm build`. Supply
`METRICS_DATABASE_URL` privately for a disposable database. Run
`node apps/server/dist/migrate.js` from the checkout root and require
exit code 0 before starting the server with the same database. Repeat
after changing migrations. Keep `db/migrations` with the build. Tests
that launch the real server must migrate their own scratch database
first unless they exercise startup refusal. Never migrate the test
administration database.

**Dashboard builds (`#628`).** `pnpm build` and the ordinary Next dev server
use `apps/dashboard/edition/` for standalone setup, navigation and Search.
Share the report components and the generated API client. Never select
a product from a cookie, a header, an environment variable or an API
response. Keep alternate entry points and build outputs outside this repository.

**The dashboard in development.** After migrating, run the server on
a port, then start the Next.js dev server in another terminal and open
it. Its rewrites send `/v1`, `/api/event`, `/script.js` and `/health` to
the server, so the browser needs
nothing else. In production the server answers those paths and has no
rewrites.

```
METRICS_LISTEN_PORT=3345 node apps/server/dist/main.js     # with the server's environment
METRICS_DEV_PAGES=1 METRICS_API_URL=http://127.0.0.1:3345 pnpm --filter @folkstats/dashboard dev -p 3344
```

`METRICS_API_URL` is where the dashboard's server components and the rewrites
reach the API. It defaults to `http://127.0.0.1:3210` for the rewrites. The
pages `/kit` and `/kit/hostile` answer only when `METRICS_DEV_PAGES=1` is in
the dashboard's environment, and they answer 404 otherwise, in the image too.
`/kit` shows every card state and chart with fixed data. `/kit/hostile` reads
the hostile strings of the demo data through the query API (give it
`?from=YYYY-MM-DD&to=YYYY-MM-DD` inside the seeded window) and shows each one
through every component that shows visitor text. The browser tests set the
variable on their stack. The content security policy is set by the server, so
a dashboard opened directly on its own port, as above, has none. Open the
server's port to see a page as the owner sees it.

**The command line.** `packages/cli` is the `folkstats` command (`#77`),
a client of the API through `packages/api-client`. `pnpm build` builds it to
`packages/cli/dist/main.js`, and `node packages/cli/dist/main.js --help`
lists its commands from the registry in `packages/cli/src/registry.ts`, which
is one table with an entry for every command (its name, its summary, whether
it is destructive and the operations it calls, written as method and path,
because the OpenAPI document has no operation ids). It reads `METRICS_URL`
and `METRICS_API_KEY` from the environment, or from
`$XDG_CONFIG_HOME/molted-metrics/credentials.json` (or
`~/.config/molted-metrics/credentials.json`), a JSON file with `url` and
`api_key` that must have mode 0600. No flag takes a secret. Every string from
the server goes through `escapeText` before it is printed. Exit codes are 0
for success, 1 for a failure, 2 for a usage error and 3 when the server cannot
be reached. A new command is an entry in the registry and a function in
`packages/cli/src/commands/`, and the registry tests fail until both exist and
the entry lists exactly the operations the command calls. Its unit tests run
every command against a fake of the API on a loopback port. The integration
test `apps/server/src/cli.itest.ts` runs the built CLI as a process against
the built server in `pnpm test:integration`. The server lists the CLI as a
dev dependency only so that turbo builds the CLI before that task.

**Deployment examples (`#451`).** The [release sender](examples/release-marker.mjs)
previews by default. Keep [the recipes](docs/recipes/deployments.md)
and `scripts/release-marker.test.mjs` in sync. The root suite uses local
doubles. Do not trigger or change a production pipeline without approval.

**Setup (`#95`).** The development-only command uses the built checkout,
one trusted directory and explicit environment credentials. Its
[setup guide](AGENTS.md#setup-command-for-development) lists the
human inputs. Preserve the [operations reference](docs/agent-reference.md)
alongside it. In the guide, keep each CLI invocation on its own line in
a `sh` fence, each example config in a `json` fence and dotted config paths
in inline code. The CLI test `agent-guide.test.ts` runs each invocation
with help, checks positional counts and config examples, compares setup
handoffs and checks the README prompt. A misspelt command, flag, config
key and step each failed it. It covers those marked statements across
the entire guide. It cannot catch incorrect advice using real names,
test user decisions or validate a deployment. Renaming a command, field
or human step can invalidate any prior result. Rerun the normal tests
on every change. Use only a disposable local project for tests.
`node scripts/stack/setup.mjs` after the CLI build exercises a killed
run, both setup modes, a restricted key and two unchanged plans. It needs
Docker and runs separately from verification. Keep setup credentials out
of the build context and the Docker subprocess environment.

**Query output (`#100`).** Use `query-input.ts` for shared flags and
untrusted values. Project visitor text before formatting either output.
Keep [the report rules](docs/architecture.md#what-an-agent-reads-back)
and the registry's documented query coverage test in sync.

**Fresh-agent exercise (`#108`).** See [operator procedure](scripts/agent-check/README.md)
before the first run. The test-only wrapper uses the built CLI and a
loopback fake. Keep the operator terminal and credentials separate from
the agent. The decision checks run in the root suite. The supervised
exercise needs Docker, Chromium and owner review.

**Search authorization (`#508`).** Inject the same optional Google client
in the owner routes and the worker. Keep the environment adapter separate
from the provider. See [the authorization boundary](docs/architecture.md#search-console-access-445).
Only fake Google in tests. No issued credentials, callback queries or
property lists in logs, tickets or agent prompts.

**Search reports (`#447`).** Keep the [aggregate comparison](docs/search-reports.md)
separate from live operator-only terms. Public page labels go through
`query-input.ts` in the CLI. Keep native evidence inside the EventStore
and the import boundary map. Use the site, grant and run checks on every
report. Never send provider results or sensitive labels to a live service
in tests.

**Analytics mode (`#405`).** Use `settings.analytics_mode` on the API and
`privacy.mode` in config. The fixed site column defaults new sites to
Privacy and preserves pre-0050 sites as Extended. Treat new read and write
paths as aggregate only unless the site explicitly allows Extended.
Fixtures exercising account or payment features need an explicit mode.
See [the mode rules](docs/privacy-mode.md).

**Daily sales (`#406`).** `sales send` and `sales show` use the site's
`daily-sales` resource. Keep Privacy calendar-day totals out of Extended
transactions, joins, rolling windows, alerts and reconciliation. The
[contract](docs/daily-sales.md) includes correction and coverage rules.

**Persistent identity (`#99`).** `identity_mode` defaults to `cookieless`
even on Extended sites. Only Extended sites can enable `persistent`.
Keep `cookie_lifetime` within 13 UTC calendar months using `cookieExpiry`.
Never expose `identityGeneration` on the API. Rotate it atomically under
the site lock on policy changes. Keep visitor credentials out of logs,
reports, config and the CLI. A reported visitor id must never prove
possession of a browser cookie. See [the opt-in and its limits](docs/privacy-mode.md#persistent-identity-on-extended-sites).

**The config file.** `metrics.config.json` (`#82`) is checked by the schema in
`packages/core/src/config.ts`, which `validate`, `pull`, `plan`, `apply` and `schema` in the
CLI use, and the committed JSON Schema is generated from it. The fields of a
site, their rules and their limits live once in `packages/core/src/site.ts`,
and both the server's site routes and the file's schema are built from them,
so a change to a site field is made there. A new section of the file needs
`pnpm config:generate`. Email grants (`#22`) use recipient UUIDs only. Keep
addresses and keys in the sealed registry outside config.

The integration tests refuse a `TEST_DATABASE_URL` whose database name does
not contain the word `test`. Start a throwaway Postgres on a spare port and
point the variable at it, reading the password from a shell variable.

```
docker run -d --name mm-test-db -e POSTGRES_PASSWORD="$PGPASS" -e POSTGRES_DB=metrics_test -p 127.0.0.1:54329:5432 postgres:19-alpine
export TEST_DATABASE_URL="postgres://postgres:$PGPASS@127.0.0.1:54329/metrics_test"
```

Biome is the only lint and format tool. To fix formatting, run
`pnpm exec biome check --write .` from the repository root. Telemetry for
Next.js and Turborepo is switched off in the scripts, so nothing needs
setting in a shell. To run one package, use `pnpm --filter <name> <script>`.

The stack in `docker-compose.yml` has three long-running containers.
The one-off `migrate` service waits for Postgres, runs `node dist/migrate.js`
and exits. Compose starts the server only after success. Only the server
publishes a port, on `127.0.0.1` and `3210` unless `METRICS_PORT` says
otherwise. Never pass `-f` to compose in scripts or docs, so a person's own
`COMPOSE_FILE` keeps working.

```
pnpm init:env                                  # once, writes .env
METRICS_COMMIT=$(git rev-parse HEAD) docker compose build
docker compose up -d --wait                    # then open http://127.0.0.1:3210
docker compose down                            # add -v to delete the database volume
```

`curl http://127.0.0.1:3210/health` shows the commit the image was built
from. `pnpm test:stack` takes `MM_STACK_PROJECT` and `METRICS_PORT` to run
beside a stack that is already up, and `pnpm test:e2e` takes `MM_E2E_PROJECT`
and `METRICS_PORT` the same way. The project name also names the image, so
two runs on one machine need two project names.

For the slow-upgrade check (`#307`), use a fresh disposable project and
free port with `MM_STACK_SLOW_MIGRATION=1 pnpm test:stack`. A trigger
in the scratch database delays the first migration by 95 seconds.
The test checks that `migrate` exits successfully before the server
starts and that all three long-running services become healthy.

## Rules

- **Surface parity.** A feature is done when it works from the HTTP API,
  the CLI and `metrics.config.json`. The dashboard calls only routes that
  are in the generated OpenAPI document. It never reads the database and
  never imports the server's code, in a server component or anywhere else.
  Nothing is dashboard-only. If a
  step truly needs a person, `AGENTS.md` says so in its list of human
  steps. [The parity check](docs/surface-parity.md) runs in `pnpm test`
  (`#71`). Map every documented method and path in the CLI registry, exercise
  each command, and map each declarable resource to an `apply` write. Put
  intentional CLI and config exceptions with their reasons in
  `packages/cli/src/testing/surface-exceptions.ts`.
- **Migrations are sequential and never edited.** A schema change is a new
  file in `db/migrations/` named `NNNN_short_name.sql`, numbered from 0001
  with no gap and no repeat. A file that has been merged is never edited.
  The numbering check in `pnpm test` guards the folder. The runner applies
  pending files. The server verifies the ledger and refuses missing,
  pending or unknown migrations. See `db/migrations/README.md`.
  Build the standalone installation with its own migration history only.
- **Tests first.** A behaviour change starts with a failing test. The pull
  request shows the failure under "Red first". A UI change writes its
  Playwright flow first and watches it fail too.
- **A guard gets a test that was seen to fail.** For anything that protects
  something (a limit, a signature check, an auth check, a leak test, a
  scope check): break the guard, watch its test fail, restore it, and say
  so in the pull request.
- **A new check states four things before it is trusted.** This applies to
  a CI job, a `doctor` check, a monitor or a gate. How it was driven to
  fail once. Which cases have no branch at all. What share of the real
  population it runs on. What change of state makes its result stale. A
  check that cannot fail is not a check. A check that cannot see says so:
  healthy and blind must never look the same.
- **Routes and errors follow one convention.** A route is defined with zod
  schemas for its params, query, body and responses, with `createRoute` from
  `@hono/zod-openapi`, so it is in the OpenAPI document and there is no
  second place to list it. Commit the regenerated `apps/server/openapi.json`
  with the route. Management and query routes live under `/v1`. Every error
  the server produces is `{ "error": { "code", "message", "request_id" } }`
  with a code from the fixed list in `packages/core/src/errors.ts`, and its
  message is fixed text. A validation failure is a 400 that names schema
  fields only and never a value or a key from the request. Do not call
  `.openapi()` on a schema that comes from `packages/core`, because it may
  have been made before zod was extended. Use `.meta`. Every answer carries
  an `x-request-id` that the server made. An id sent by a client is never
  used. See "API conventions" in `docs/architecture.md`.
- For every new stored field or log line, add a planted value to
  `apps/server/src/privacy.itest.ts` (`#96`) in the same pull request and
  show that the test fails when the value leaks.
- **Log fields are a closed set and never hold request data.** The logger in
  `apps/server/src/log.ts` takes named, typed fields, and a new field is a
  change to the logger and to `log-leak.test.ts`. A line names the route
  pattern, never the path. It never holds an address, a user agent, a
  cookie, an authorization header, a key, a query, a body or the message of
  an error. Code that holds something to drain registers a named handler
  with the shutdown hook, and does not install its own signal handler.
- **The dashboard has no database and makes no request of its own.** Its
  package lists no database or server package, imports none, and no import
  leaves `apps/dashboard`. Only `lib/api/server.ts` creates the client and
  names the API's address, through `@folkstats/api-client`, and every
  route it calls is in the OpenAPI document. The Live badge reads only
  the rolling count. The Live page adds countries, today's totals and
  hourly traffic, plus live revenue series on Extended sites only. Use
  the fixed same-origin client, owner CSRF for query POSTs and no
  redirects. The day chart may read site changes through the shared
  date-checked listing only. The Changes report uses the same listing
  and the read-only marker comparison route with owner CSRF. Check the
  selected marker revision and local dates before showing results.
  Keep the tracking plan on the server when
  choosing a signup label. The browser's privacy
  form (`#408`) may use only the generated client in that module with the
  current origin and owner CSRF for the site notice POST, the explicit
  privacy review POST with a live revision (`#411`) and an explicit
  site PATCH limited to consent, GPC, identity mode and lifetime. Keep
  its exact allowlist separate from the server components. The timeline (`#104`) uses two fixed same-origin POSTs in
  the same module, with owner CSRF, explicit confirmation and redirects
  disabled. Keep actor IDs in the request body. The site
  change panel (`#450`) has its own allowlist in the same module. It
  reads and maintains site markers and posts the comparison query
  with same-origin owner CSRF and redirects disabled. The delivery
  operation is never available to it. The Search
  panel (`#448`, `#508`) uses its own generated-client operations on the
  same origin. Owner-only operations check OAuth choices, start,
  confirm or cancel a flow and disconnect the local grant. The browser
  may follow a validated Google consent link only on explicit action. It checks status and import progress, requests a stored
  comparison and only on explicit Extended owner action requests live
  terms. Every write and query POST requires owner CSRF. Never persist or forward terms.
  The Funnels editor (`#561`) may only create dashboard definitions,
  replace a dashboard definition at its observed revision and PATCH
  the site's primary funnel alone. Use the same-origin owner client
  with CSRF and no redirects. A config definition stays read-only even
  when the owner selects it as primary.
  The Add site dialog (`#558`) alone uses the same-origin owner client
  for site creation. Keep redirects disabled, check the reply against
  the approved choices and navigate only to the local setup path.
  Keep private credentials out of instructions and clipboard text.
  A server component's client
  forwards the incoming `cookie` header and nothing else from the request.
  With it goes the session's CSRF token, which the client reads from
  `GET /v1/auth/session` itself (`#47`). The claim, sign-in and sign-out forms
  post to the paths in `FORM_ACTIONS` in the same module, each a reviewed
  entry of the third guard. A route handler, a
  middleware, a proxy and a server action are not allowed in the dashboard.
  The first two guards in `apps/dashboard/guards.test.ts` enforce this. A page load makes
  no request to another host. Only the two bundled dashboard fonts listed
  in `docs/design.md` may load, both from the same origin. Never loosen
  a guard to make a change pass, change the change.
- **Everything a visitor sends is untrusted.** Paths, referrers, user
  agents, event names and properties are written by strangers. Render them
  as text in the dashboard and in emails, never as HTML or a link. In the
  dashboard that is `VisitorText`, and a referrer is `ReferrerLink`, whose
  link is made by `referrerHref` from a checked host name and nothing else.
  A third guard in `apps/dashboard/guards.test.ts` refuses any HTML sink and
  any new `href`, `src`, `action` or `style`. It cannot see a renamed import, a
  computed property name, props spread from an object built elsewhere or a
  library that sets HTML itself, so review covers those. The policy stops
  scripts and nothing but review stops navigation. The server sets a content
  security policy with a nonce per request on every dashboard answer
  (`apps/server/src/csp.ts`), and the dashboard sets none. Output
  an agent may read leaves free text out unless it is asked for. Never
  interpret them, and never let them reach a shell, a URL, a query string
  built by hand or the config.
- **The visitor hash is not an identity.** It collides for people behind
  one network. Never join two accounts, two journeys or a payment on the
  hash alone. The account id is the root, and an `identify` must be proven.
  See "Identity" in `docs/architecture.md`.
- **A bot label needs a reason, and unknown stays a person.** A wrong label
  hides a real visitor from every report. Labels come from a tested rules
  file, carry their reasons and can be overruled by the operator. A marker
  from a browser can never make something a person. The tool measures
  traffic and never blocks it. No device fingerprinting.
- **Sites are walls.** One install holds many sites. A visitor id, a key
  restricted to a site, a config file and a prune never reach across them.
  Nothing follows a person from one site to another.
- **Collect less.** The IP address is used to compute the visitor hash,
  then dropped. It is never stored and never logged. The other uses are
  the attempt limit of the claim and the sign-in, which keeps a keyed hash
  of it (its /48 for IPv6, `#317`) in memory for at most a day after that
  client's last attempt. At a sweep up to 1,440 clients can have a count
  left in the day and 60 more only in the minute after successful sign-ins
  (`#164`, `#341`, `#367`). The other uses include
  the limits on rate of
  `/api/event`, for events, browser identifies and the ids of a page (`#66`,
  `#83`, `#54`), which keep a keyed hash of it (its /64 for IPv6) with the site
  key in memory until its bucket has refilled, 30 seconds at the defaults of
  events, 20 seconds for an identify or an ids question, and at most an hour
  within the settings' bounds, the Stripe webhook, which keeps a keyed hash
  of it (its /48 for IPv6, `#243`) in memory only while that address has a
  webhook body in flight, from before the body is read until the answer is
  made (`#29`), and compares it in memory with Stripe's published list of
  webhook addresses to decide which slots it may take, keeping nothing of
  that (`#318`), and the address rules of a site's traffic rules,
  which compare it in memory with a range the operator stored and keep
  only the rule's name (`#114`), on `/api/event` and on
  `/v1/page-requests`, where it is the visitor's address the site's backend
  passed on (`#89`). A page view a rule matched on a site that reports page
  requests also keeps its visitor id in memory. In cookieless mode that
  id is a keyed hash of the address and user agent with the day's salt.
  The server uses it during the
  one-minute window that pairs it with the other half of the page. The first
  page view of any site with traffic rules after that window removes it, so
  on a quiet server it stays until that call or a restart, and never more
  than 80,000 such marks are kept (`#114`). The key of each other hash is made
  at process start and never written. Query
  strings are stripped except for the allowlist. A new stored field needs a
  reason in the pull request.
- **No consent claims.** The docs may say that the default mode sets no
  cookies and stores nothing on the device. They never say "anonymous",
  "compliant", "GDPR-ready" or "no consent needed" about a mode that can
  follow one visitor. See "Consent and the law" in `docs/architecture.md`.
- **Revenue reconciles.** Stored revenue is compared with the provider's
  own totals, never with itself. Money that cannot be attributed is a
  visible row computed from stored rows. It is never a remainder, never
  dropped and never guessed.
- **Secrets stay out of git, logs and chat.** Keys live in a gitignored
  environment file or a mode 0600 file. Never print a key, a token or a
  signing secret. Never read `.env` into a session. A command that needs a
  secret reads it from the environment, never from an argument. Test
  fixtures that look like keys are built at runtime, never written as
  literals, because the secret scan covers every commit.
- **Tests never touch the network.** Stripe and Molted are tested against
  in-repo fakes. A fake implements what the notes file says
  (`docs/stripe-notes.md`, `docs/molted-api-notes.md`), not what would be
  convenient. Change the notes and the fake together.
- **Outside facts carry a date.** A claim about Stripe, Molted, a
  competitor, a law or a version is written with where it was checked and
  when, or it is written as an assumption. Do not code against a guess.
- **Small footprint.** The server, dashboard and Postgres stay running.
  The migration service (`#307`) exits before the server starts.
  A new runtime dependency, a new
  service or a new background process needs an issue and a reason first.
- **The interface stays quiet.** `docs/design.md` holds the rules. Use a
  neutral base and rounded controls. Reserve colour for navigation and
  data signals. Include a cue that works without colour.
- **A UI change needs a real click-through.** Green CI is not enough. Run
  the Playwright flow, take screenshots and look at them.
- **Docs sync.** A change to commands, config fields, API routes, setup
  steps, stored data or behaviour a user can see updates the docs it makes
  wrong, and `STATUS.md`, in the same pull request.
- **Copy rules for every email and every user-facing string.** Plain
  sentences. No em dashes, and no colon inside a regular sentence.
- **Deferred scope is an issue**, not a TODO comment. Keep a pull request
  to what its issue asks for.
- **Commit and push at the end of every working session.** A commit that is
  not pushed is not saved.

Once the core is public, one more rule applies. Assume strangers run it.
A change to setup, the config format, the tracker's interface or the
stored data needs a path for people who installed yesterday.

## Workflow

Read [the contribution guide](CONTRIBUTING.md). Run `pnpm verify` and Gitleaks on the exact candidate before review.
