# Release rehearsal and owner checklist

The owner chose `@folkstats/cli`, `@folkstats/web` and `@folkstats/node`
for local rehearsal on 2026-12-15. No release is authorized.
The security review (`#94`), registry choice, publishing permissions
and public availability (`#110`) remain open. CI is paused. Never
give a session credentials, ask it to tag a commit or delegate publishing.
The commands in the first section are local checks only.

## Rehearse in a trusted checkout

Use the pinned Node and pnpm with a clean checkout, no local credentials
or production data, and a local Docker Unix socket. Use the repository
Compose file with no local overrides or custom service mounts. The package checks
use a fresh temporary directory and an empty npm cache. The normal
dependency install and Docker build can still need network access.

```sh
pnpm install --frozen-lockfile
pnpm test:root scripts/release/checks.test.mjs
pnpm release:rehearse --packages-only
pnpm release:rehearse --tag v0.0.0
```

The example is the development version. Replace it with the proposed
version, prefixed with `v`. The argument only checks the name. No Git
tag is created. Without an argument the check uses the server manifest
unless the CI ref is already a tag. A tag ref controls the version and
requires the complete rehearsal. The existing read-only CI image job
includes that rehearsal. While automatic triggers are paused, there is
no hosted evidence from a pull request or tag push.

The script checks the shared version and [changelog](../CHANGELOG.md)
before packaging. It creates private temporary staging directories
for these three packages.

| Package | Contents and local checks |
| --- | --- |
| `@folkstats/cli` | One executable. The existing pinned Rolldown bundles the private workspace libraries, Zod and openapi-fetch. Their license notices accompany it. After installation, both `folkstats` and its alias `molted-metrics` must pass `--version`, `version`, `version --json`, `--help` and offline `validate`. Local Compose setup requires the checkout. The installed command supports `setup --existing`. |
| `@folkstats/node` | Compiled SDK and declarations. The installed client factory must import successfully. |
| `@folkstats/web` | Built tracker, browser, click helper and React modules and declarations. The installed browser and click helper exports and tracker file are checked. React remains an optional peer. The package rehearsal does not mount a React component. |

The source manifests stay private. The script checks the stage, the
file list from `npm pack` and a clean offline installation of the three
tarballs. No npm lifecycle scripts run. Unexpected files, symbolic links,
maps and private workspace imports fail the checks. The allowlist cannot
recognize arbitrary sensitive text inside an otherwise permitted file.
Review the contents and scan the commit separately.

The full check also builds the Compose image with a unique local name,
the release version as its tag and the current Git commit. It starts
disposable services, reads the actual image name and `/health` inside
the server container, and checks the version, commit and status against
the installed packages. The stack, volumes, local image and temporary
files are removed. A package-only pass skips this check. A successful
run covers this checkout and local platform only. Recheck after a change
to the commit, toolchain, dependencies, Dockerfile, Compose settings,
registry policy or publishing account.

## Standalone exclusion checks (`#631`)

Use a fresh checkout with Python 3.10 or later and a local Docker
daemon with BuildKit. The release rehearsal scans the actual npm
archives, including in packages-only mode. The full command also builds
the dashboard, server, libraries and MCP. It checks generated types,
OpenAPI, the config schema, CLI index, browser chunks and maps. Stale
files in existing output folders count against this check.

Before Compose starts, the rehearsal exports the Docker context through
a scratch build using the repository ignore rules. After the build it
reads the image configuration and every saved layer, including files
hidden in a later layer. Inspecting only a running container would miss
those files. No archive is unpacked into the repository. Allow local
scratch space for a context and image archive. An unreadable archive,
unsupported compression or missing output stops verification.

The check rejects known private paths and distinctive runtime signatures.
The dashboard isolation test sends forged headers and remains a required
control. Ordinary provider names, including Google Cloud, Stripe and
Polar, remain valid. Text checks cannot establish provenance or detect
every transformed, renamed or encrypted implementation. Review the
source manifest, release content and separate compatibility results on
the same commits before any distribution. The check runs locally and
in the existing manual image workflow. It publishes nothing.

## Repository ownership and publication hold

Publication requires separate owner approval. Start with a reviewed
snapshot, a fresh issue tracker and no prior artifacts or workflow runs.
Before any distribution, check all refs and history, the file manifest,
license notices, contributor credit, the exact build and every artifact.
Keep the source mapping and signed review in restricted storage outside
the repository. Stop on any uncertainty. Retain the last verified version.
A copy already distributed may remain available indefinitely.

## npm name checks on 2026-12-15

Anonymous public metadata requests for the selected
[CLI](https://registry.npmjs.org/@folkstats%2fcli),
[Node SDK](https://registry.npmjs.org/@folkstats%2fnode) and
[web module](https://registry.npmjs.org/@folkstats%2fweb) each
returned HTTP 404. This cannot establish whether a name is reserved,
private or available to the owner. Confirm the scope, account and rights
again before release. The [npm instructions](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/)
explain scoped visibility and publication. Use the owner's interactive
two-factor approval. Do not stage a package in the registry as a test.

## Container registry notes from 2026-12-13

[GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
is a candidate. Initial visibility is private. A command-line push alone
does not link the repository. Review package visibility and permissions
independently, including any inherited access. Private pulls require
read access and pushing requires write access. GitHub lists a 10 GB
per-layer ceiling and a 10-minute upload timeout. Its
[billing guide](https://docs.github.com/en/billing/concepts/product-billing/github-packages)
currently lists container image storage and bandwidth as free. No owner
account, organization policy, spending setting or private upload was tested.

## Owner only, after release approval

Follow the [publication hold](#repository-ownership-and-publication-hold)
first. These are future manual steps. No workflow publishes anything.

1. Complete the security review and approve the exact names, audience,
   version, tested commit, platform and registry. Confirm scope ownership
   and that every artifact may be made available to that audience. Stop if
   a package or tag already exists. Never reuse a released version.
2. Follow the [version and notes procedure](../CONTRIBUTING.md#release-proposals).
   Verify the clean candidate with the full suite, secret scan and
   rehearsal. Review backup, upgrade and rollback instructions. Record
   the reviewed commit. Create the approved tag on that commit personally.
3. In a clean checkout of that tag, set `VERSION` to the approved numeric
   version and `IMAGE` to the approved image path without a tag. Review
   the output of the following local commands. Set `TARBALLS` to the
   reported temporary directory and inspect the three archives before
   proceeding. Remove that temporary directory after use.

   ```sh
   git rev-parse HEAD
   pnpm install --frozen-lockfile
   pnpm release:rehearse --tag "v$VERSION" --keep-packages
   docker build --build-arg METRICS_COMMIT="$(git rev-parse HEAD)" --tag "$IMAGE:$VERSION" .
   ```

4. Verify the rebuilt image's health in isolation and record its digest.
   Confirm that the approved npm names still match the archive names.
   Authenticate personally outside this checkout using the providers'
   protected login flows. Never paste account material in a command, log
   or repository. Only the owner may run the following publishing commands
   after separate approval of public npm access and image visibility.

   ```sh
   docker push "$IMAGE:$VERSION"
   npm publish "$TARBALLS/folkstats-cli-$VERSION.tgz" --access public
   npm publish "$TARBALLS/folkstats-node-$VERSION.tgz" --access public
   npm publish "$TARBALLS/folkstats-web-$VERSION.tgz" --access public
   ```

5. Check published visibility, digest and tarball integrity, then verify
   the installed version and health in a disposable environment. If any
   step fails, stop and check which artifacts are already visible before
   retrying. Record the result and publish the reviewed notes. Use the
   [recovery procedure](operations.md#backup-restore-and-upgrade) before
   reverting an installation with changed data.
