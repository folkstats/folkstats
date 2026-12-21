# Checking surface parity (`#71`)

Run `pnpm test` as part of `pnpm verify`. The two suites print their
coverage on every run. Compare those lines with the proposed change. Resist
adding an exception just to make a pull request green. If the operation
belongs on a surface and has no implementation, file the gap and link it
from the pull request.

## What the tests cover

- [The CLI registry test](../packages/cli/src/registry.test.ts) reads every
  operation under `paths` in the checked-in OpenAPI document. The identifier
  is the HTTP method and literal path template, for example
  `PATCH /v1/sites/{id}`. Each operation must occur in the command registry
  or have a reason for being absent. The reverse check also runs. Each
  registered command has at least one real invocation in the test harness.
  Across those invocations the requests seen by the local API double must
  match the command's exact set of operations. Offline commands make none.
  The output gives the operation, exception, command and invocation counts.
- [The config check](../packages/cli/src/testing/surface.ts) treats a
  collection and a member as one resource by dropping a final path segment
  consisting of a single template parameter. A nested action such as
  `/v1/sites/{id}/pin` has its own decision. Every resource must have a
  config declaration or a reason for being absent. The test reads every
  permitted top-level section of the generated schema, skipping `$schema`,
  `version` and forbidden properties. Each section must map to a documented
  write listed by `apply`. The site, privacy, traffic, Stripe and email sections
  share site writes. Email setup and the sender probe are imperative
  operations covered by `email setup` and `doctor`. Tracking plans and funnels have separate routes. The
  output counts resource types, configured resources, sections and exceptions.
- [The dashboard guards](../apps/dashboard/guards.test.ts) read all
  dashboard JavaScript, TypeScript and CSS sources, including server
  components, outside dependencies, test files, generated Next declarations
  and build directories. They print the number of files, visible client
  calls and distinct operations. A separate check verifies form POST paths.
  The owner privacy controls (`#408`, `#411`) can preview a notice, patch
  the site and record a review through their fixed client. All three
  operations count in the scan.
  The change panel (`#450`) has five operations for markers and comparison.
  Search (`#448`) has four for connection status, sync status, stored
  comparison and live terms. The guard checks each exact list separately
  and limits each client to its own component. Server components still
  have a read-only list. The existing guards also
  reject database access, server imports and requests outside the
  client module.

[One exceptions file](../packages/cli/src/testing/surface-exceptions.ts)
holds exact operation names for the CLI and exact resource names for
config. Each entry needs a nonblank reason. Stale, duplicate and already
covered names fail. No pattern exempts a future resource. For example,
the CLI covers the history verification report, daily sales reads and
writes, and notice previews. Each resource has a separate config decision
because a deployment cannot declare measured traffic, recorded sales or
the owner's review of a generated notice.

## How to exercise the failures

[Fixtures](../packages/cli/src/surface.test.ts) add uncovered methods on a
known path and add a subresource with a command but no config decision.
They also remove required config writes and blank exception reasons.
The dashboard fixtures call an unknown route in a server component.
During development we also added a temporary PUT path to the checked-in
document, then called that path from a page after restoring the document.
The registry test reported both missing decisions and the dashboard test
named the page and unknown call. Removing a registry operation exposed the
real request still made by that command.

## What can escape the check

A route absent from OpenAPI is invisible to this comparison. Regenerate
both schemas and keep the independent drift checks in `pnpm verify`.
An invocation exercises only its chosen arguments and fake replies. The
config check covers resource and section wiring. A new field on an existing
resource still needs a test of its value through the relevant commands.

The dashboard scan reads text, including comments. A visible method with a
computed path and a generic `api.request(...)` call fail for review.
The scanner cannot resolve computed strings
or follow arbitrary aliases, dynamic method names or generated calls. Keep
client calls direct with literal path templates. Comments and strings that
look like calls can also trigger a failure.

## When to run again

Any change to a route, registry, invocation, dashboard source, resource,
schema, binding or exception makes the previous result stale. Turbo runs
these unit tests without caching. CI includes the same `pnpm test` step.
The owner has paused automatic pull request runs. Run locally on the
current commit or dispatch CI manually until the triggers are restored.
