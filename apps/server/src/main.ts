import { readFileSync } from "node:fs";
import { EnvError, parseEnv } from "@folkstats/core";
import { scriptFile } from "@folkstats/web";
import { createExcludedCounter } from "./address.js";
import { createAddressWatch } from "./address-watch.js";
import { createApp } from "./app.js";
import { createKeyUseWriter } from "./auth/key-use.js";
import { createSecretBox } from "./auth/secret-box.js";
import { createBotCounter } from "./bots/counter.js";
import { createTrustedProxies } from "./client-address.js";
import { loadCountries } from "./country.js";
import {
	logMigrationFailure,
	resolveMigrationsDirectory,
} from "./db/migrate.js";
import { createMigrationStatusSource } from "./db/migration-status.js";
import { createPool, createQueryPool } from "./db/pool.js";
import { createDropCounter } from "./drops.js";
import { createDigestRunner } from "./email/digest.js";
import { PgEmailSetup } from "./email/setup.js";
import { createEventBuffer } from "./event-buffer.js";
import { installFatalHandlers } from "./fatal.js";
import { createIdentifier } from "./identify.js";
import { createIdentityLinker } from "./identity-links.js";
import { PgJobStore } from "./jobs/pg-job-store.js";
import { createJobRunner } from "./jobs/runner.js";
import {
	digestJob,
	emailJob,
	lateResolutionJob,
	maintenanceJobs,
	saleNotificationsJob,
	searchJob,
	silenceJob,
	stripeLinkJobs,
} from "./jobs/schedules.js";
import { createLateResolution } from "./late-resolution.js";
import { createHttpServer } from "./listener.js";
import { createLogger } from "./log.js";
import { reportPartitions } from "./partition-check.js";
import { createProbes } from "./probes.js";
import { googleClient } from "./search-console/oauth-config.js";
import { createShutdown } from "./shutdown.js";
import { registerShutdown } from "./shutdown-plan.js";
import { PgBotCountStore } from "./store/pg-bot-count-store.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgFunnelStore } from "./store/pg-funnel-store.js";
import { PgHistoryStore } from "./store/pg-history-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeLinkStore } from "./store/pg-stripe-link-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import { PgTrafficCountStore } from "./store/pg-traffic-count-store.js";
import { createStripeFailureWriter } from "./stripe/failure-writer.js";
import { createTestEventMarks } from "./test-event-marks.js";
import { createTrackingPlans } from "./tracking-plans.js";
import { createTrafficCounter } from "./traffic/counter.js";
import { createVisitorResolver } from "./visitors.js";

function readVersion(): string {
	const file = new URL("../package.json", import.meta.url);
	const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: string };
	return parsed.version ?? "0.0.0";
}

/** Time allowed for the listener and every shutdown handler together. */
const SHUTDOWN_LIMIT_MS = 8_000;

const logger = createLogger();
installFatalHandlers({
	logger,
	target: process,
	exit: (code) => process.exit(code),
});

async function boot() {
	let env: ReturnType<typeof parseEnv>;
	let countries: ReturnType<typeof loadCountries>;
	try {
		env = parseEnv(process.env);
		countries = loadCountries(env.METRICS_COUNTRY_FILE, new Date());
	} catch (error) {
		if (error instanceof EnvError) {
			// The message names variables and never shows a value.
			logger.log({
				level: "error",
				event: "env_invalid",
				message: error.message,
			});
			process.exit(1);
		}
		throw error;
	}

	const pool = createPool(env.METRICS_DATABASE_URL);
	let migrations: ReturnType<typeof createMigrationStatusSource>;
	try {
		migrations = createMigrationStatusSource(
			pool,
			resolveMigrationsDirectory(),
		);
		await migrations.requireCurrent();
	} catch (error) {
		logMigrationFailure(logger, error);
		process.exit(1);
	}

	const store = new PgEventStore(pool);
	// The query routes read through a pool of their own, so a slow or heavy
	// query can never take a connection from ingest, the site routes or health.
	const queryPool = createQueryPool(env.METRICS_DATABASE_URL);
	const queryStore = new PgEventStore(queryPool);
	// Never stops the boot. A missing month or a stray row is a warning.
	await reportPartitions(store, logger, new Date());

	// Every drop of ingest is counted by site, day and reason (#66), and the
	// counts are written in batches, like events.
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	const buffer = createEventBuffer({ store, logger, drops });
	// The events of declared bots on a site set to `count` (#57) are counted by
	// day, bot and path, and written in batches the same way.
	const botCountStore = new PgBotCountStore(pool);
	const botCounts = createBotCounter({ store: botCountStore, logger });
	const trafficCountStore = new PgTrafficCountStore(pool);
	const trafficCounts = createTrafficCounter({
		store: trafficCountStore,
		logger,
	});
	const siteStore = new PgSiteStore(pool);
	// The time of a synthetic test event is written in batches, like events.
	const testMarks = createTestEventMarks({ sites: siteStore, logger });
	// Who sent an event. The list of trusted proxies is empty unless the
	// operator names them, so no forwarded header is read by default.
	const trustedProxies = createTrustedProxies(
		env.METRICS_TRUSTED_PROXIES,
		env.METRICS_TRANSLATION_PREFIXES,
	);
	const visitors = createVisitorResolver({
		...(countries && { country: countries.lookup }),
		store,
		trusted: trustedProxies,
		watch: createAddressWatch({ logger }),
	});
	// The tracking plans of the sites in strict mode (#192), held in memory for
	// ingest. Read once before the server listens, then every 30 seconds, and
	// at once for a site whose plan or strict setting a route changed. A first
	// read that fails is logged, and until one works no event is held to a plan.
	const planStore = new PgTrackingPlanStore(pool);
	const plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	plans.start();
	const probes = createProbes(pool, env.METRICS_DASHBOARD_URL);
	const keys = new PgKeyStore(pool);
	// A key's last-used time is written beside the request and drained at shutdown.
	const keyUses = createKeyUseWriter({ keys, logger });
	// The signing secrets of the Stripe webhook, and the time of a failed
	// signature, written beside the answer and drained at shutdown (#42).
	const stripeSecrets = new PgStripeSecretStore(pool);
	const stripeFailures = createStripeFailureWriter({
		secrets: stripeSecrets,
		logger,
	});
	// The two proven ways to identify (#83), on the identity links of #79. A
	// link is written in its own transaction before the answer, after the
	// buffer has written the session when it is not stored yet, so nothing
	// about links waits in memory for the shutdown drain. Its counters are in
	// memory, for #66 to report.
	// Revenue events (#14) and their late resolution (#24), on the ingest pool.
	const revenue = new PgRevenueStore(pool);
	const lateResolution = createLateResolution({
		sites: siteStore,
		store: revenue,
		logger,
	});
	const identifier = createIdentifier({
		keys,
		box: createSecretBox(env.METRICS_ENCRYPTION_KEY),
		visitors,
		linker: createIdentityLinker({
			store,
			visitors,
			buffer,
			// A link resolves again the money that came before it (#24).
			onLinked: lateResolution.afterLink,
		}),
	});
	// The background jobs (#63), on the jobs table. Every server declares the
	// same schedules and its health route reads the table, and only a server
	// with METRICS_JOBS on runs them.
	const jobStore = new PgJobStore(pool);
	const stripeLinks = new PgStripeLinkStore(pool);
	const email = new PgEmailSetup(
		pool,
		createSecretBox(env.METRICS_ENCRYPTION_KEY),
		undefined,
		{ store, publicUrl: env.METRICS_PUBLIC_URL },
	);
	const outbox = email.outbox;
	const funnels = new PgFunnelStore(pool);
	const digest = createDigestRunner({
		pool: queryPool,
		store: queryStore,
		sites: siteStore,
		plans: planStore,
		funnels,
		email,
	});
	const oauth = googleClient(env);
	const searchConsole = { pool, ...(oauth ? { oauth } : {}) };
	const jobDefinitions = [
		...maintenanceJobs({ store }),
		...stripeLinkJobs({ links: stripeLinks }),
		lateResolutionJob(lateResolution),
		searchJob({
			...searchConsole,
			now: () => new Date(),
			box: createSecretBox(env.METRICS_ENCRYPTION_KEY),
		}),
		emailJob(outbox),
		digestJob(digest),
		saleNotificationsJob(email.sales),
		silenceJob(pool, email),
	];
	const runsJobs = env.METRICS_JOBS === "on";
	const jobRunner = runsJobs
		? createJobRunner({ store: jobStore, jobs: jobDefinitions, logger })
		: null;
	const app = createApp({
		...(countries && { countryMonth: countries.month }),
		dashboardOrigin: env.METRICS_DASHBOARD_URL,
		probes,
		version: readVersion(),
		commit: env.METRICS_COMMIT,
		startedAt: new Date(),
		logger,
		store,
		queryStore,
		sink: buffer,
		excluded: createExcludedCounter(logger),
		drops,
		dropStore,
		botCounts,
		botCountStore,
		trafficCounts,
		trafficCountStore,
		plans,
		planStore,
		funnels,
		digest,
		history: new PgHistoryStore(pool),
		polar: pool,
		searchConsole,
		dailySales: { read: queryPool, write: pool },
		markers: { read: queryPool, write: pool },
		revenue,
		lateResolution: revenue,
		// Health is judged by the database's clock, which the runner writes with.
		email,
		silence: queryPool,
		jobs: {
			definitions: jobDefinitions,
			email: () => outbox.health(),
			store: jobStore,
			runsHere: runsJobs,
			databaseClock: true,
		},
		// The signing secrets of the Stripe webhook (#29), sealed with the
		// encryption key. `PUT /v1/sites/{id}/stripe/{mode}` stores them (#42),
		// and a site that holds none has every delivery refused.
		stripeSecrets,
		stripeFailures,
		stripeLinks,
		sites: siteStore,
		testMarks,
		visitors,
		identifier,
		// The owner, the sessions and the token that claims the install once (#47).
		owners: new PgOwnerStore(pool),
		bootstrapToken: env.METRICS_BOOTSTRAP_TOKEN,
		// API keys and the identify secrets, sealed with the encryption key (#55).
		keys,
		migrations,
		keyUses,
		encryptionKey: env.METRICS_ENCRYPTION_KEY,
		// The attempt limits know a client by the same rules as ingest.
		trustedProxies,
		// With the loopback names, the only Host /v1 and the dashboard answer.
		publicUrl: env.METRICS_PUBLIC_URL,
		script: readFileSync(scriptFile, "utf8"),
	});

	const server = createHttpServer(app, logger);
	server.listen(env.METRICS_LISTEN_PORT, env.METRICS_LISTEN_HOST, () => {
		const address = server.address();
		logger.log({
			level: "info",
			event: "listening",
			port:
				address !== null && typeof address === "object"
					? address.port
					: env.METRICS_LISTEN_PORT,
		});
	});

	const shutdown = createShutdown({
		logger,
		timeoutMs: SHUTDOWN_LIMIT_MS,
		exit: (code) => process.exit(code),
		stopAccepting: () =>
			new Promise<void>((resolve) => {
				// A connection that was busy when the signal came goes idle after its
				// answer and would stay open until its keep-alive timeout. Closing
				// idle ones as they appear lets the listener finish as soon as the
				// last request has been answered, so the buffer drains early.
				const sweep = setInterval(() => server.closeIdleConnections(), 50);
				sweep.unref();
				server.close(() => {
					clearInterval(sweep);
					resolve();
				});
				server.closeIdleConnections();
			}),
	});
	// The order of the handlers, and why, is in shutdown-plan.ts. Code added
	// later registers its handler there.
	registerShutdown(shutdown, {
		pool,
		queryPool,
		drops,
		botCounts,
		trafficCounts,
		buffer,
		testMarks,
		keyUses,
		stripeFailures,
		plans,
		jobs: jobRunner,
	});
	jobRunner?.start();
	shutdown.listen(process);
}

void boot();
