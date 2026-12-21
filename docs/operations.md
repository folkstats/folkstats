# HTTPS and the client address (`#85`)

These are proposed configurations for an already claimed development
stack. Neither has been verified on the public internet. Keep the stack
private while the [release checks](../STATUS.md) are open. See the
[backup and upgrade procedure](#backup-restore-and-upgrade) before a change.
The exposure review (`#94`)
remains separate.

## Upgrading an existing checkout to Folkstats

Keep the existing Compose project name and database volume. Compose can
derive the project name from the directory. If you move the checkout,
use the original project name with `docker compose -p` on every command.
Confirm the volume and take a backup before starting the new build.
The default local image tag is now `folkstats:local`. An explicit
`METRICS_IMAGE` still takes precedence.

Keep `metrics.config.json`, `.molted-metrics/`, the original credentials
directory and all `METRICS_*` environment names. The CLI still reads
`molted-metrics/credentials.json` under the same XDG config directory.
The command is now `folkstats`. The package also declares the old
`molted-metrics` command as an alias. When running from source, keep
using the built CLI as described in the [setup guide](../AGENTS.md).

Change local package imports to `@folkstats/web` and `@folkstats/node`
when rebuilding consumers. These packages remain unpublished. Existing
script tags use the same path and site key. The [browser SDK](../packages/web/README.md)
keeps the previous browser and React names as aliases. Load the tracker
only once. The rename requires no data migration or key rotation.

## Sizing a local install

Start with the [measurements and limits](../STATUS.md#local-sizing-at-two-volumes).
Count the busiest site's traffic over the reporting window, along with
total events, actors and sessions. For the 20-site test, 405,000 events
on one site met all the report targets. At 4,050,000 on that site, the
30-day Overview and eight-step funnel both missed their five-second
targets. Ingest still passed. Do not use the write rate to predict
interactive speed.

Compose reserves 384 MiB for Postgres shared buffers (`#283`), up from
256 MiB. The [timing runs](../STATUS.md#overview-timing-with-larger-postgres-buffers-283)
kept the same 1 GiB database limit, leaving 128 MiB less for other work
and the file cache. The separate sizing trial above used 256 MiB.

Allow separate memory for the host and Docker. Allow disk for indexes,
write-ahead logs, maintenance and backups in addition to the measured
database. Repeat the [sizing trial](../scripts/sizing/README.md) on an
isolated development machine before relying on a different configuration.
Exercise the expected concurrency, retention and query mix separately.
The warm runs give no guarantee for a cold restart or a production host.

## Before opening a route

- [Claim the install privately (`#47`)](agent-reference.md#the-owners-account).
  Sign in, then confirm an anonymous browser cannot open the dashboard or
  read `/v1/sites`. A restored database with no owner reopens the claim.
- Restrict backend keys (`#55`)
  to the site and scopes each caller needs. Keep keys off public pages.
  **The site hostname allowlist stops accidents. It is not authentication.**
  Anyone can copy a public site key and submit a URL.
- Check ingest limits (`#66`)
  with `folkstats sites show <site>` and inspect
  `folkstats sites drops <site>`. Verify site and address rates and
  bursts. Behind an untrusted private gateway the site limit can be the
  only one taking effect.
- Before [Google OAuth](search-oauth.md), verify the exact public
  origin and suppress query strings, cookies, headers and bodies at
  every proxy, upstream log and trace. Test with synthetic values.
  Keep a pending owner flow on one instance and keep the Google client
  secret out of the dashboard, image and resolved Compose output.
- Run the full-cycle [privacy checks](../apps/server/src/privacy.itest.ts)
  from `#96` on the exact build. Require green results for
  [logs](../apps/server/src/log-leak.test.ts),
  [addresses](../apps/server/src/address-leak.itest.ts) and
  [visitor data](../apps/server/src/visitor-leak.itest.ts).
  These tests cannot check the
  proxy or the tunnel provider. Disable request logging, debug traces and
  caching at every intermediary. Check what the provider retains before
  routing visitor traffic, owner cookies or backend credentials through it.
- [Check the address path (`#37`)](architecture.md#the-client-address) as
  described below. Keep the [Compose](../docker-compose.yml) port on
  `127.0.0.1`. Never publish the database, dashboard, Caddy admin endpoint
  or port 3210. The recipes proxy the whole origin, including sign-in,
  the API, collector and health check.

## One trusted peer

Use **one** recipe. Both put Caddy and the server on a dedicated Docker
network. Check that the example subnets are free. If you change them,
update the static addresses, proxy target, trusted address and connector
matcher together. Only the operator should control this host and its
Docker networks. Replace `stats.example.com` everywhere with one hostname
you control. Do not add a path to the public URL.

Save this common override as `edge.yml` alongside the Compose file.
Use local, untracked files. Append `edge.yml` and then the chosen recipe
file to the operator's Compose file list. For example, on Linux with
the repository defaults, the direct recipe uses
`COMPOSE_FILE=docker-compose.yml:edge.yml:direct.yml`. Preserve any
existing overrides. [Compose merges files in order](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/).
Use the same list for every Compose command. Check with
`docker compose config --quiet`. Never print the expanded configuration.
Changing the server environment requires recreating its container.

```yaml
services:
  server:
    environment:
      METRICS_PUBLIC_URL: https://stats.example.com
      METRICS_TRUSTED_PROXIES: "172.30.85.2"
    networks:
      default: {}
      edge:
        ipv4_address: 172.30.85.3
networks:
  default: {}
  edge:
    ipam:
      config:
        - subnet: 172.30.85.0/29
```

The server's `METRICS_TRUSTED_PROXIES` is a comma-separated list of IP
addresses or CIDRs, empty by default. A malformed entry or a `/0` stops
startup. It is an install setting outside `metrics.config.json`. Trust
only the socket peer that replaces the visitor's header. Never trust a
whole bridge, every private range or a shared gateway. The host's
published port can make unrelated clients appear as the same gateway.

[Client address selection](../apps/server/src/client-address.ts) ignores
`X-Forwarded-For` unless the socket peer is trusted. It scans from the
right for the first untrusted address. A missing, malformed or entirely
trusted list falls back to the peer. Neither `X-Real-IP` nor
`CF-Connecting-IP` determines the address in Folkstats. Preserve
`User-Agent`, `Sec-GPC`, `Origin` and browser fetch metadata. These
examples assume a dedicated analytics hostname. A first-party rewrite
needs [its own forwarding rules](../packages/web/README.md).

## IPv4 clients on an IPv6-only host

Leave `METRICS_TRANSLATION_PREFIXES` empty unless the network operator
confirms the selected source addresses come exclusively from a translator
using [the /96 layout](architecture.md#the-client-address). This includes
the well-known prefix. The operator must prevent other clients from using
that space. A wrong prefix can merge visitors, misapply address rules or
assign a webhook the wrong share of capacity. A shared gateway that hides
the original client cannot be fixed by this setting.

For a translator using `64:ff9b::/96` the setting would be

```sh
METRICS_TRANSLATION_PREFIXES=64:ff9b::/96
```

List multiple networks with commas. Use network addresses with the last
32 bits zero. A malformed entry stops startup. Keep proxy trust separate.
Never trust the translator's whole network as a proxy. Verify both direct
and proxied paths with synthetic traffic on a disposable install. Compare
counts and drop reasons without logging client addresses. A clear
`one_address` check cannot detect a shared rate bucket.

Apply the same setting to every server process and recreate the server
containers. An operator can remove the setting and recreate them to revert.
Changes affect future requests, can split an active cookieless visit and
do not rewrite stored history.

## Keep requests out of proxy logs

Leaving access logs off is insufficient. On an upstream failure Caddy
can include the [request](https://github.com/caddyserver/caddy/blob/v2.11.9/modules/caddyhttp/server.go#L602-L606)
with the [address, URI and headers](https://github.com/caddyserver/caddy/blob/v2.11.9/modules/caddyhttp/marshalers.go#L32-L52)
in its [error log](https://github.com/caddyserver/caddy/blob/v2.11.9/modules/caddyhttp/server.go#L717-L728).
Keep the [global log block](https://caddyserver.com/docs/caddyfile/options#log)
at the top of each Caddyfile. It [discards](https://caddyserver.com/docs/caddyfile/directives/log#discard)
the default runtime log. Leave site access logging and debug mode off.

Both recipes also use Docker's [none logging driver](https://docs.docker.com/engine/logging/configure/#supported-logging-drivers)
for Caddy and, where present, the connector. Do not mount log files or
forward standard output elsewhere. Recreate these containers after changing
the logging driver. Check earlier log destinations for retained requests.
This loses useful diagnostics, including certificate and connectivity
errors, and leaves no output in `docker logs` for these services. Watch the
outside health check and certificate expiry. Troubleshoot with synthetic
traffic on an isolated copy, never by turning on logging for live traffic.

## Direct TLS with Caddy

Use `METRICS_TRUSTED_PROXIES=172.30.85.2` from the common file. Caddy
must receive the actual client connection. Use a host where Docker
preserves the external client address, with no CDN, forwarding service
or address-translating proxy in front. Stop if Caddy sees only a gateway.
For a future deployment point DNS at that host and allow TCP 80 and 443
to Caddy for [automatic HTTPS](https://caddyserver.com/docs/automatic-https).
Keep the certificate data volume across restarts.

`direct.yml`

```yaml
services:
  edge-proxy:
    image: caddy:2.11.9
    logging:
      driver: "none"
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - /etc/molted-metrics/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    networks:
      edge:
        ipv4_address: 172.30.85.2
volumes:
  caddy-data: {}
  caddy-config: {}
```

`/etc/molted-metrics/Caddyfile`

```caddyfile
{
    log {
        output discard
    }
}

stats.example.com {
    reverse_proxy 172.30.85.3:3210 {
        header_up Host stats.example.com
        header_up X-Forwarded-Host stats.example.com
        header_up X-Forwarded-Proto https
        header_up X-Forwarded-For {remote_host}
    }
}
```

Caddy replaces the caller's address list with the immediate peer.
Do not enable additional trusted proxies in Caddy. See
[header handling](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
and [request placeholders](https://caddyserver.com/docs/caddyfile/concepts).

**Evidence on 2026-12-12**. Direct TLS was **not tested on a real machine**.
The disconnected laptop fixture below exercised a local certificate and
header replacement. DNS, public certificate issuance and renewal, public
ports and preservation of an external source address are unverified.

## Cloudflare Tunnel with a private Caddy listener

Use `METRICS_TRUSTED_PROXIES=172.30.85.2` again. Choose `tunnel.yml`
in place of `direct.yml`. Do not publish either container's ports.
Cloudflare terminates public TLS and the connector reaches Caddy over
a separate local bridge. Caddy accepts requests only from that connector.
Keep the connector off the network used by Folkstats.

For a future deployment, create a dedicated [remotely managed tunnel](https://developers.cloudflare.com/tunnel/get-started/).
Route just `stats.example.com` to `http://172.30.86.2:8080`. Set the
[HTTP Host Header](https://developers.cloudflare.com/tunnel/reference/origin-parameters/)
to `stats.example.com`. Require HTTPS at the edge, bypass caches and
disable request rewrites. Allow the connector outbound access. Store
its token alone in a mode 0600 file outside the repository, owned by
the connector's runtime UID. Pass the file using
[`--token-file`](https://developers.cloudflare.com/tunnel/reference/run-parameters/).
Never paste the token into Compose, a command line or a log.

Even without debug logging, a failed [QUIC request](https://github.com/cloudflare/cloudflared/blob/2026.12.0/connection/quic_connection.go#L194)
can log the destination at error level. Keep the local
[log level](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/run-parameters/#loglevel)
at `fatal`, with no log file or log directory. The old
[transport level](https://github.com/cloudflare/cloudflared/blob/2026.12.0/cmd/cloudflared/flags/flags.go#L126-L127)
has no effect in this release.

**The local controls cannot suppress Cloudflare's own processing.**
The connector's [management writer](https://github.com/cloudflare/cloudflared/blob/2026.12.0/logger/create.go#L67-L77)
receives events independently of the local level and can pass them to
[active log streams](https://github.com/cloudflare/cloudflared/blob/2026.12.0/management/logger.go#L87-L108).
Restrict who can start a stream, leave remote log streaming off and review
account logging, diagnostics and retention. Use the direct recipe if you
cannot accept this exposure.

`tunnel.yml`

```yaml
services:
  connector:
    image: cloudflare/cloudflared:2026.12.0
    logging:
      driver: "none"
    restart: unless-stopped
    command: ["tunnel", "--no-autoupdate", "--loglevel", "fatal", "run", "--token-file", "/run/tunnel-token"]
    volumes:
      - /etc/molted-metrics/tunnel-token:/run/tunnel-token:ro
    networks:
      tunnel:
        ipv4_address: 172.30.86.3
  edge-proxy:
    image: caddy:2.11.9
    logging:
      driver: "none"
    restart: unless-stopped
    volumes:
      - /etc/molted-metrics/Caddyfile:/etc/caddy/Caddyfile:ro
    networks:
      tunnel:
        ipv4_address: 172.30.86.2
      edge:
        ipv4_address: 172.30.85.2
networks:
  tunnel:
    ipam:
      config:
        - subnet: 172.30.86.0/29
```

`/etc/molted-metrics/Caddyfile`

```caddyfile
{
    log {
        output discard
    }
}

http://stats.example.com:8080 {
    bind 172.30.86.2
    @connector {
        remote_ip 172.30.86.3
        header_regexp visitor CF-Connecting-IP ^([0-9a-fA-F:.]+)$
    }
    handle @connector {
        reverse_proxy 172.30.85.3:3210 {
            header_up Host stats.example.com
            header_up X-Forwarded-Host stats.example.com
            header_up X-Forwarded-Proto https
            header_up X-Forwarded-For {re.visitor.1}
        }
    }
    handle {
        respond 403
    }
}
```

The [matcher](https://caddyserver.com/docs/caddyfile/matchers) rejects
a missing address or comma-separated chain and passes a single captured
value to Folkstats for IP parsing. Never take that header on an open listener.
Do not use this recipe with Workers on the route, stacked CDNs, removal
of visitor headers or Pseudo IPv4 overwrites. These can change or remove
[Cloudflare's address evidence](https://developers.cloudflare.com/fundamentals/reference/http-headers/).

**Evidence on 2026-12-12**. The tunnel was **not tested on a real machine**.
On an arm64 Mac running Darwin 25.6.0, local help for cloudflared 2026.5.0
listed the token-file option. No account, token, connector, public route
or actual provider headers were exercised. The local fixture used a
synthetic header and a loopback peer.

## Check the result

On a controlled test site, use two independent networks and the same
browser version. Compare visitor counts with proxy trust empty and with
the single peer above. Without trust, the proxy collapses the addresses.
With trust, the networks should separate. Repeat from one network with a
forged `X-Forwarded-For` on synthetic traffic. Changing that header at
the public edge must never create another visitor. A request delivered
directly by the trusted peer is different. The application must accept
its replacement header. See the [application fixture](../apps/server/src/doctor/one-address.test.ts).
Check consent, GPC, sign-in, collector and ID lookups through the same
route. If a check fails, close the public route, remove the overrides
and recreate the private server before investigating.

Run `folkstats doctor` with an install-wide read key. The
[`one_address` check](doctor.md) warns when at least 95% of a sample
of at least 50 address observations share one address. It uses up to 200
observations from the last ten minutes across all sites in one process.
A site key or too few observations gives `BLIND`. A pass only means the
threshold was not reached. An office can trigger a warning,
and rotating proxies can escape it. A restart loses the sample. Repeat
after new traffic arrives whenever the proxy changes.

From outside the host, request `https://stats.example.com/health`
every minute with no credentials, no redirects and a ten-second timeout.
Require a valid certificate, HTTP 200 and JSON with `status` equal to
`ok`, `database` true and `dashboard` true. Alert on any failure,
including DNS, TLS, timeout, malformed JSON or a 503 with `degraded`.
A cached response hides outages. This [health route](../apps/server/src/app.ts)
does not prove an event was collected.

[Optional silence alerts](agent-reference.md#silence-alerts-35)
compare stored events with prior weeks. They cannot fire if the
app or its jobs are dead. Keep the outside probe above. Separately
run `folkstats doctor` with all-site access and investigate a
missing runner heartbeat, an overdue job or a held message. A
responding web server alone cannot confirm the runner is working.

## Sources and limits

Checked the linked configuration references and upstream releases on
2026-12-12. The latest published versions were
[Caddy 2.11.9](https://github.com/caddyserver/caddy/releases/tag/v2.11.9)
and [cloudflared 2026.12.0](https://github.com/cloudflare/cloudflared/releases/tag/2026.12.0).
The image tags above are proposed pins. Verify image availability for
your architecture and pin reviewed digests before use.

On the same arm64 Mac, Compose 5.1.1 accepted both
overlays with `config --quiet` and temporary values. The pinned images
were unavailable locally. Caddy 2.10.2 Alpine in a disconnected Docker
container (`--network none`) validated both Caddyfiles unchanged.

For a separate smoke check, both listeners and a test HTTP upstream
ran on loopback in that container. The direct listener used port 8443,
Caddy's internal TLS and a test client that skipped certificate validation.
The tunnel listener matched a loopback connector. A forged
`X-Forwarded-For: 192.0.2.90` reached neither upstream. The direct listener
sent `127.0.0.1`, while the private one sent the simulated
`CF-Connecting-IP` value `198.51.100.91` and returned 403 when that header
was absent or contained a comma-separated pair. The separate application
fixture varied forged headers over 50 events and checked both the visitor
count and the warning state. No public traffic, full Compose networking,
actual tunnel connection or public certificate was involved.

### Recheck upstream failures

Run `node scripts/proxy-privacy.mjs caddy:2.10.2-alpine` with that
image cached locally, or pass a reviewed versioned Caddy Alpine tag.
This manual check starts two disposable containers in turn with no
network beyond loopback. It adapts the examples as above, leaves the
upstream port closed, requires a 502 and checks Caddy's own output before
Docker logging controls. A missing image or an unverified 502 fails the
check. No real visitor data or connector is used.

On 2026-12-12 both original configurations logged the synthetic URI,
user agent, custom header and both supplied addresses on that failure.
Both checks passed with the global discard block. Both successful
forwarding checks and the two private-listener refusals still passed.
The check covers these Caddy failures only. It cannot verify other error
paths, log collectors on the host, connector output or provider storage.
Repeat it after changing images or proxy configuration.

## Backup, restore and upgrade

The examples use the repository's base Compose file, its default database
and PostgreSQL 19. Check the project name and database before starting.
Keep a working copy of the exact old image, Compose files and configuration.
Protect the private environment separately, including the original
`METRICS_ENCRYPTION_KEY`. Generating another key locks you out of sealed
values. Save a backup off the machine in encrypted storage with restricted
access. The archive contains visitor data, account state and credentials.
Apply a retention policy to copies too. Never upload an archive to an issue.

### Make a backup

Choose a maintenance window. Pause incoming traffic, scheduled writers
and all other instances, allow writes to drain and note the Overview
numbers for a fixed range of completed days. Record pending deliveries
to reconcile afterward. On versions with a `migrate` service, check
`docker compose ps -a migrate`. Let any migration finish before taking
the backup. Stop the application and leave Postgres up.
From the original Compose directory, in a shell that stops on failure,
use a new private directory on a filesystem with room for the archive.

```sh
set -eu
umask 077
backup=$(mktemp -d "$HOME/metrics-backup.XXXXXXXX")
docker compose stop dashboard server
docker compose exec -T postgres pg_dump -U metrics -d metrics -Fc --no-acl > "$backup/metrics.partial"
docker compose exec -T postgres pg_restore --list < "$backup/metrics.partial" > /dev/null
mv "$backup/metrics.partial" "$backup/metrics.dump"
```

Check each exit status before resuming. After a backup alone, bring the
unchanged stack back with `docker compose up -d --wait` and check its
health before reopening traffic. The list check can detect a bad
archive header. Only a restore and comparison test recovery. The dump covers one database. Compose provisions the
`metrics` role. Save any custom roles or cluster settings separately.

### Restore to an empty volume

Use only an archive from a trusted source. Restore in an isolated
environment without outbound access to providers or a public proxy.
Keep the original volume intact. Prepare a separate copy of the matching
Compose configuration with the saved encryption key, a private, unused
loopback port, jobs off (`METRICS_JOBS=off`) and the intended image.
Check for external volumes or absolute bind mounts in overrides. A new
project name alone cannot separate those. Use a fresh project name and
verify the destination has **no previous data** before restoring. In
that directory, with `backup` pointing to the private directory above,
run the following in a fresh shell. Use a different name for every trial.
**Start only Postgres until the restore succeeds.** Starting the full
stack first would create application tables in the empty database.

```sh
set -eu
export COMPOSE_PROJECT_NAME="metrics-restore-$(date -u +%Y%m%d%H%M%S)"
docker compose up -d --wait postgres
docker compose exec -T postgres pg_restore -U metrics -d metrics --no-owner --no-acl --exit-on-error --single-transaction < "$backup/metrics.dump"
docker compose up -d --wait
```

The example restores into the empty database Compose created. It does
not clean or overwrite a database. Stop on any error. Keep failed
restores isolated. If a retry is necessary, use a fresh volume.
Sign in privately with the original owner. Verify the migration level,
`doctor` results including sealed credentials, Overview totals for the
same range, and independent revenue totals. An unclaimed restore can
reopen the claim. Check for reinstated sessions, keys, pending jobs and
deletions or objections made after the snapshot. Resolve those before
reopening access. Never run two copies of the same job queue.

### Upgrade and rollback

Use a fresh checkout for the standalone build (`#631`). Old build folders
can retain obsolete modules. Keep migration 0067 and the existing owner
and site IDs. Removing other editions from the build changes no installed
schema. Stop if a database belongs to another workspace or mode.

Read the release notes including changes for existing installs. Compare
the running version with a trusted stable release number using the
[offline release check](doctor.md#release-comparison). Rehearse on an
isolated restore first. Keep PostgreSQL on the same major version for
this procedure. A database major upgrade needs its own plan.

Keep the old servers and writers stopped after the verified backup.
Use the reviewed Compose file and matching image for `migrate`, `server`
and `dashboard`. Allow time and free disk for index builds such as
[migration 0036](agent-reference.md#database-upgrades). Migration 0065
validates two event constraints and builds a partial index. Allow two
passes over the partitions under an exclusive lock. It preserves
the effective default for any unsupported old `keep` value. No site
starts retaining declared crawler events automatically. Review the
new privacy template after upgrading.

Migration 0066 adds a nullable purpose to saved funnels and locks the
funnels table while checking the new constraint. Existing definitions
keep their revisions and stay generic. Rebuild the server, dashboard
and CLI together. For a local checkout, build the reviewed revision with
`METRICS_COMMIT=$(git rev-parse HEAD) docker compose build`. Once release
images are available, set `METRICS_IMAGE` to the approved image reference
and use `docker compose pull migrate server dashboard` instead.

Migration 0067 adds one workspace identity per database. Stop writers
before migrating. Allow for locks on `owner` and `sites` while the
references are validated. Site IDs, keys and the existing owner stay
in place. An unclaimed database stays unclaimed. No hosted account,
configuration change or network access to Folkstats Cloud is required
for the standard Compose setup.

Use the configured database and login directly. The effective role
must match the login and the current schema must be `public`.
For a fresh install use an empty database with no additional schemas
or extensions beyond the default `plpgsql`. Keep unrelated objects
in a separate database. A local owner or demo reset now requires the
current migrations. Complete the upgrade before running either command.

After restoring an upgraded backup, privately compare the workspace
UUID and mode with the source, then verify the original owner, site
and scoped keys. A restored pre-0067 backup gets a new identity on
its first upgrade. If a target is rejected, check the selected database,
the migration ledger and the matching build. Do not edit the workspace
or claim a replacement owner. To roll back, restore the pre-upgrade
backup with the previous image in a fresh volume using the procedure
above. Do not run self-hosted commands against hosted databases.

Allow for database downtime when adopting `shared_buffers=384MB`.
Keep the same project name and run `docker compose up -d --no-build --wait`.
Compose recreates the Postgres container with the new setting and
reuses its `postgres-data` volume. A restart alone keeps the old
command. The buffer change needs no schema migration.

After Postgres is healthy, the one-off `migrate` service applies the
pending files in one transaction under a database lock. The server
waits for exit code 0, verifies the migration ledger, then starts
listening. Expect three running services and a completed `migrate`
container in the base stack. Check the version on `/health`, then
repeat the restore checks before reopening writes and resuming jobs.

If the command times out or fails, check `docker compose ps -a migrate`
and review `docker compose logs migrate` privately. Leave a running
migration alone. The server health check starts only after migration
success. A failed migration blocks server startup. Resolve the cause,
allow any interrupted transaction to release its locks and rerun the
same Compose command. A server restart alone cannot apply pending files.
If the database is newer, use the matching code. If the migration
history has gaps or names differ, verify the release and the backup
before attempting recovery. Startup checks the ledger but cannot detect
a manual schema change that left it intact.

To roll back, restore the pre-upgrade backup to a fresh volume with
the matching previous image and settings.
Reconcile writes received since the backup separately. Never edit the
migration ledger or point the old app at an upgraded volume.

**Rehearsal on 2026-12-13.** Local Docker Desktop on Apple silicon,
PostgreSQL 19.0, synthetic data and separate volumes. A claimed build
at migration 0056 wrote three pageviews. After a custom archive restore
into a new project with no public tables, the target image advanced
0056 to 0057. The restored owner could sign in. The seven-day Overview
query returned three pageviews, one visitor and one session both times.
This small test did not measure recovery time at production volume or
exercise external providers.

Checked 2026-12-13 against the PostgreSQL 19 guides for
[SQL dumps](https://www.postgresql.org/docs/19/backup-dump.html),
[custom archives](https://www.postgresql.org/docs/19/app-pgdump.html)
and [restores](https://www.postgresql.org/docs/19/app-pgrestore.html),
and the [Compose exec reference](https://docs.docker.com/reference/cli/docker/compose/exec/).

## Native retention (`#102`)

**New sites** store a window of 24 UTC calendar months unless you choose
another value at creation. Both Privacy and Extended sites support
1 to 120 whole months.

**Sites upgraded from before migration 0063** keep their native history
until the owner approves a window for each site. This includes archived
sites. An upgrade, an unrelated edit or a passing job check does not
activate retention. Other cleanup jobs keep their own schedules.

1. Run `folkstats sites show shop --json`, replacing `shop` with
   the intended site. A pending window reads as `settings.retention_months`
   set to `null`. Pull omits that field. Leave it out to keep the current
   state. You cannot write `null` to suspend an existing window.
2. Before setting or shortening a window, confirm the owner’s choice,
   check the database clock and verify recovery from a backup. A new
   job may run on its first tick. To prevent a scheduled pass during
   review, keep `METRICS_JOBS=off` on all servers. This pauses all jobs.
3. Save the approved value. For example, `folkstats sites update
   shop --retention-months 24` explicitly activates two years of retention
   on a pending site. The API accepts `settings.retention_months` on
   creation or PATCH, including a PATCH while archived. A manager with
   write access to that site can activate it. There is no separate
   confirmation prompt after submitting the number.
4. For config, review `site.settings.retention_months` with the owner in
   the plan and the notice preview before applying. Even a plan with no
   resource deletions can schedule permanent removal. Read back the live
   setting and review the updated notice. The next successful purge can
   remove old history. Lengthening the window later cannot recover it.

With a runner enabled, `purge` is due every 24 hours after success.
Use `folkstats jobs --json` or `GET /v1/jobs` with install-wide
read access. Check the heartbeat and `purge` state, last success, failure,
attempts and next run. [Doctor](doctor.md) is blind with a site-only key.
A missed or failed pass extends actual retention. Resolve stopped
runners, invalid settings, resource limits or lock contention and verify
the next successful run. A pass records completion only. Check synthetic
survivors and accounting in a disposable copy for a data-level check.

[Storage](architecture.md#native-retention-102) describes the exact
cutoff and what stays. A purge with work can stall writes across sites
while it runs. Monitor ingest and job failures on a representative
development copy. Migration 0063 records intentional unlinking. It
does not remove accounting rows. Provider references and attribution
labels can still identify people. Review them separately, along with
daily sales, imports, bot counts, logs, database backups and exports.
Purge changes the current database only. Restoring an older backup can
bring data and old schedules back. Restrict access, review the restored
policy and verify a fresh purge before using a restored installation.

## Individual requests (`#104`)

Individual requests still work while the site awaits a retention decision.
The scheduled purge skips that site until an operator chooses a window.

For an **Extended** site, verify the person's request and the exact site
and account privately. A visitor ID can cover several people. Seeing it
on a page, including a timeline someone sent you, proves no ownership.
Do not act on an unverified ID. Keep targets and journey data out of
source control, shared links, tickets and logs. A Privacy site has no
individual journey or target operation.

1. Pause the relevant collection at its source, including backend
   sends. For a strict cutoff drain every collector, queue and provider
   retry first. Use the signed-in owner's Visitors page to open the
   timeline or see [the private commands](agent-reference.md#individual-requests-104).
   Review what is held with the journey read. Check the right account,
   site, dates, test money and other systems separately.
2. **Exclude user** stops events and identifies for that account ID and
   blocks further writes to its existing linked sessions. Unidentified
   visits can continue. On a persistent site, **Exclude visitor** applies
   to one active browser credential, including anyone sharing it.
   It ends with expiry, policy change or loss of the cookie. A new
   credential, a different browser and cookieless traffic can still
   count. Daily visitor IDs change, so use account exclusion in the
   default mode. Confirm each decision separately. There is no undo.
3. **Delete history** removes the account's proven sessions, events
   and traits, or only the visitor's unlinked sessions. It includes all
   dates and both money modes. Accounting records stay, unlinked as
   described under [storage](architecture.md#native-retention-102).
   Deletion alone allows new collection. For both requests, exclude
   first while the credential is still active, then delete.
4. Check for an empty journey on a fresh read without an old cursor.
   The journey is paged, can lag writes and is no full export. Check
   `actor_excluded` under site drops for aggregate refusals. Public
   events and server batches still answer 202. A timeout can hide a
   commit. Verify state before retrying. Each successful request writes
   an audit entry including repeats.

Upgrade all replicas together. Older writers do not check objections.
These changes cover the current database. Freshness clocks, totals,
provider references, imports, backups and exports can outlive a request.
Check other copies and restore exclusions and deletions before allowing
traffic or reads on a restored installation. Back up
`METRICS_ENCRYPTION_KEY` securely and separately. A replacement key
cannot match prior user objections. Stop writes and restore the original
key if it changes. There is no automatic conversion or key rotation here.
Treat the audit and the negative matches as restricted operational data.
