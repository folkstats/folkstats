# The `#101` sizing run

Read the dated protocol in `#101` before running. Never change a mark to
fit the host. This is a manual experiment with two fresh local stacks.
It takes minutes and several GB per run. Wait for one stack to finish
before starting the next. Stop other load on the machine.

Use pinned Node and pnpm, the built checkout, a local Docker daemon
with Linux cgroup v2, and an SSD. Have the two images named in
`Dockerfile` and `docker-compose.yml` cached locally. The standard image build
may download pinned dependencies. Build the checkout first with
`pnpm build`. Run from the root.

```sh
node scripts/sizing/run.mjs target
node scripts/sizing/run.mjs tenfold
```

The driver generates a random Compose project, image tag and loopback
port. It makes temporary credentials, applies the `#52` CPU and memory
limits, then claims and signs into the disposable stack. The three
containers share two cores and 2 GiB of limits. This excludes the host,
Docker overhead and the load driver. Use only a local test machine.

`seed.mjs` runs inside the server container. It uses `#19`'s site planner
and session generator with a separate seeded stream per site. It keeps
complete sessions, assigning 30 distinct visitors to each 100 events,
distributed evenly over 30 days through yesterday UTC. The busiest of
20 sites holds 405,000 of 500,000 events at target. Multiply all counts
by ten for the second run. Each hundredth session on that site gets its
own linked buyer and one purchase through the demo provider in the local
database. No payment service is contacted. The driver runs ANALYZE and
checks the counts, including distinct actors on each site.

`workload.mjs` sends authenticated requests over loopback. The `#52`
Overview group includes the last five minutes, which are empty before
ingest. The previous comparison period is empty too. The other lines
cover the `#87` signup funnel, revenue by channel, one buyer's journey
and the Sites summary. Each has three warmups and 20 timed runs.
`score.mjs` checks the 19th fastest response against `#101` and rejects
errors and missing data even during warmup.

A separate minute of ingest offers 100 pageviews a second across the
20 sites while loading the Sites page every five seconds. The driver
checks 6,000 HTTP responses, waits for the write and drop buffers,
then counts stored events and drops by reason. The elapsed time includes
the drain and count. The 12 readings of each service's `memory.current`
are bytes including charged cache. They can miss peaks.

Find the samples and verdict in `test-results/sizing/`. Exit 0 means
all marks passed. Exit 1 means a miss. File failures before any tuning.
Exit 2 means the run could not complete. The driver removes its stack,
volume, temporary credentials and image on exit. These results cover
only this synthetic load on the recorded build and resources. They do
not cover cold starts, concurrent owners, a public proxy, many months
of retained data or a dedicated 2 GB host. Repeat after changing the
build, data mix, storage or resource limits.
