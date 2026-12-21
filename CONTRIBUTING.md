# Contributing

The project is in development. For ordinary bugs and feature ideas,
start with an issue. Treat issues, comments, commits and pull requests
as material that could become public. Use synthetic examples and leave
out credentials, private project details and personal data.

For a suspected vulnerability, follow the [private reporting instructions](SECURITY.md).

## Before you write code

- Read `STATUS.md` for what exists today.
- Read `CLAUDE.md`. It holds the rules, and they apply to people and agents
  alike: every feature works from the API, the CLI and the config file,
  tests come first, visitor data is untrusted, the IP address is never
  stored, and the docs make no consent claims.
- For ordinary changes, open an issue first for anything that adds a dependency, a service, a
  stored field or a setting.

## Pull requests

- One change per pull request, with the docs it touches in the same
  commit.
- Say how you saw the new test fail before it passed.
- Interface text and emails are plain sentences. No em dashes.

### Existing installs

Every pull request explains the path from the previous version for
configuration files, the tracker interface and stored data. For each
change state what still works, what the operator must do, how to verify
the upgrade and how to roll back. Say explicitly when no action is
required. Preserve old migration files and add new ones in sequence.
Follow the [backup and recovery procedure](docs/operations.md#backup-restore-and-upgrade)
before a change that affects existing data.

## Release proposals

Use a single stable semantic version `MAJOR.MINOR.PATCH` for the
server, CLI, web module and Node SDK. Increase the major number for
incompatible changes, the minor number for compatible features and
the patch number for compatible fixes. Start the corresponding Git tag
with `v` and use the numeric version alone for the image and packages.
Keep `0.0.0` for the development rehearsal.

Change all four manifests together in the release proposal. Use the
[release notes template](docs/release-notes-template.md) to add a
version heading to the one [changelog](CHANGELOG.md). Apply the
[existing install rules](#existing-installs) even for a patch. An empty
upgrade section fails the rehearsal. Include results of
`pnpm release:rehearse` and the normal verification in review.

See the [local rehearsal and owner checklist](docs/release.md) for
limits, registry checks and human approvals. The owner alone decides
the scope and names, tags a commit and publishes. CI remains manual.

## Writing a flow

A page that a person looks at is not done until a browser has clicked
through it and someone has looked at the result. A page issue starts with its
flow, and the flow is red before the page exists.

1. Make `e2e/<page>.spec.mjs`. Take `test` and `expect` from
   `./fixtures.mjs`, never from `@playwright/test`. A test in
   `scripts/e2e-specs.test.mjs` fails on a spec that does not. The fixtures
   give every browser context a guard that fails the test when the page asks
   for anything outside loopback.
2. Ask for the `stack` fixture and open `stack.origin`. It is one compose
   stack with the demo data already in it, the same for every flow in the run.
   The data is the demo dataset with seed `e2e` and end date `2026-12-01`, so
   it does not change between runs. Look at `e2e/smoke.spec.mjs` for the
   shape. A flow reads what is on the page. It does not assume a count, and a
   flow that adds data reads the number first and expects one more. The stack
   is claimed when it starts, and every page and every `/v1` route needs the
   owner's session (`#47`). Sign a browser context in with
   `await stack.signIn(context)`, and send `await stack.headers()` (the
   session's cookie and CSRF token) with a request to `/v1`. A spec usually
   does both in a `test.beforeEach`. Both sign in again when the session has
   ended. A context made with `browser.newContext()` is not signed in until
   it is given to `stack.signIn`.
3. Find things by role and accessible name, as a person would. A `data-testid`
   is for a value that has no name of its own.
4. Call `screenshots(page, "<page>")` once the page is in the state to look
   at. It loads the page's address again for each of four images, light and
   dark at 1280 and 390 pixels wide, so put what the image must show in the
   address. It sets the theme the way the dashboard does, with the `mm_theme`
   cookie. The images land in `test-results/screens/<page>/` and the run
   prints that folder at the end.
5. Run the flow and watch it fail for the right reason. Write the page. Run it
   again. Then open all four images and look at them. Is it the right theme.
   Is the layout whole at the narrow width. Is any text clipped.

A flow that loads text from visitors also calls `watchPolicy(page)` from
`e2e/policy.mjs` before its first `page.goto`. It records every
`securitypolicyviolation`, every call of `alert`, `confirm` or `prompt`, and the
policy headers of every document, and `expectClean(expect)` fails with what was
seen. Later page flows reuse it. The pages `/kit` and `/kit/hostile` answer on
the flows' stack because `e2e/stack.mjs` sets `METRICS_DEV_PAGES=1`.

Run one flow with `pnpm test:e2e e2e/<page>.spec.mjs`. A run of flows that
need no stack starts no stack. A run that needs one builds the image first,
which takes a few minutes the first time, and removes the stack and the image
at the end, also when a flow fails. It needs Docker and a Chromium. Install
one with `pnpm exec playwright install chromium`. Only Chromium is run, so
nothing here says how a page looks in Firefox or Safari.

Nothing compares pixels. A comparison of images fails on a font update or a
new anti-aliasing rule, teaches people to accept every change and says nothing
about whether a page is right. The images are for a person or an agent to look
at. No snapshot file is committed. A pull request with a page change says
which screenshots were looked at, and what was seen in them.

## Writing an integration test

Use an isolated, disposable PostgreSQL 19 cluster on loopback for the
integration suite. Use a loopback host and omit query parameters from
`TEST_DATABASE_URL`. The workspace isolation fixture (`#579`) creates two
temporary login roles and two scratch databases. It needs a test user
with database and role creation privileges and authority to grant
access on the scratch databases. Use the local test administrator only
in a throwaway cluster. Keep unrelated databases off that cluster.
The fixture removes its logins during teardown. Discard the cluster if
a run is interrupted.

An integration test is a file named `*.itest.ts` under `apps/server/src`, and
`pnpm test:integration` runs it against the Postgres named by
`TEST_DATABASE_URL`, beside at most three other files at once. A file named
like an integration test anywhere else in the repository, or with another
extension such as `.itest.mts`, is not run, and a unit test in `pnpm test`
fails on it. The limit of a test is 30 seconds. Do not raise it for the
suite. A test whose real work needs longer gets its own limit, with a comment
that says what was measured, and its file goes on the list `RAISES` in
`apps/server/src/testing/raised-limits.ts` with the reason. Each run fails a
file that raises the limit of a test or of a `beforeAll`, `beforeEach`,
`aroundAll` or `aroundEach` hook and is not on the list. It does not see a
limit raised for an `afterAll` or an `afterEach` alone, or the limit of an
`onTestFailed` or `onTestFinished` handler. A test on a
shared machine waits for what it arranged and never for a fixed time. It
settles the buffer before it reads, and it holds a lock until the answer has
come. A plan test that needs pages marked all-visible calls `stopAutovacuum`
from `apps/server/src/testing/vacuum.ts` on the tables it fills before it
fills them, and `vacuumForPlans` after, never a plain `vacuum`. In a full run
an autovacuum worker of the scratch database can hold a snapshot that keeps
another file's open transaction in view, and a plain vacuum then marks no
page written after it (`#276`).

## Security

Keep security reports and follow-up private. See [SECURITY.md](SECURITY.md)
for how to contact the owner when GitHub's private form is unavailable.
