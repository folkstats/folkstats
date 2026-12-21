import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { resolve } from "node:path";
import { format } from "node:util";
import { emailSettingsSchema, normalizeTrackingPlan } from "@folkstats/core";
import { beforeAll, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createKeyUseWriter } from "./auth/key-use.js";
import { createSecretBox } from "./auth/secret-box.js";
import { createTrustedProxies } from "./client-address.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter } from "./drops.js";
import { PgEmailSetup } from "./email/setup.js";
import { checkSilence, inspectSilence } from "./email/silence.js";
import { createEventBuffer } from "./event-buffer.js";
import { googleClient } from "./search-console/oauth-config.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgFunnelStore } from "./store/pg-funnel-store.js";
import { PgHistoryStore } from "./store/pg-history-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgTrackingPlanStore } from "./store/pg-tracking-plan-store.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	get,
	ownerSession,
	requestFromPeer,
	serveApp,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { dumpDatabase } from "./testing/dump-database.js";
import { fakeMolted } from "./testing/fake-molted.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createTrackingPlans } from "./tracking-plans.js";
import { createVisitorResolver } from "./visitors.js";

const scratch = useScratchDatabase();
const token = () => randomBytes(12).toString("hex");
const agentMark = token();
const planted = {
	persistence: randomUUID(),
	address: "203.0.113.181",
	agent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64; ${agentMark}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36`,
	crawlerAgent: token(),
	crawlerSource: token(),
	crawlerProperty: token(),
	query: token(),
	fragment: token(),
	funnel: token(),
	funnelPurpose: token(),
	primaryFunnel: token(),
	workspaceId: randomUUID(),
	workspaceMode: token(),
	workspaceSlot: token(),
	cloudVisits: token(),
	cloudOrigin: token(),
	cloudDatabase: token(),
	cloudRole: token(),
	cloudCredentialRef: token(),
	cloudGeneration: token(),
	cloudEmail: token(),
	cloudState: token(),
	cloudVerified: token(),
	cloudLink: token(),
	cloudExpiry: token(),
	cloudDelivery: token(),
	cloudHost: token(),
	cloudFingerprint: token(),
	operatorActor: randomUUID(),
	operatorRoleId: token(),
	operatorLogin: token(),
	operatorEnabled: token(),
	operatorSerial: token(),
	operatorAt: token(),
	operatorAction: token(),
	operatorReason: token(),
	operatorResult: token(),
	operatorStopped: token(),
	operatorEpoch: token(),
	operatorResource: token(),
	operatorMinute: token(),
	operatorUsed: token(),
	operatorBackend: token(),
	cloudSite: randomUUID(),
	cloudDigest: token(),
	cloudValidUntil: token(),
	cloudSingleton: token(),
	cloudVerifier: token(),
	cloudKeyDigest: token(),
	cloudAccountDigest: token(),
	cloudEndpointDigest: token(),
	cloudProvider: token(),
	cloudMode: token(),
	cloudRevision: token(),
	cloudActive: token(),
	cloudSiteLimit: token(),
	cloudRefused: token(),
	cloudFirstRefusal: token(),
	cloudLastRefusal: token(),
	closureLedgerId: token(),
	closureOriginDigest: token(),
	closureTargetDigest: token(),
	closureSealedAt: token(),
	closureTicketDigest: token(),
	closureSessionDigest: token(),
	closureThroughDay: token(),
	closureAfterSlug: token(),
	closureStep: token(),
	closureChangedAt: token(),
	cloudBillPayloadDigest: token(),
	cloudBillDeliveryDigest: token(),
	cloudBillProjectedVersion: token(),
	cloudBillBillingState: token(),
	cloudBillOrderId: token(),
	cloudBillSubscriptionId: token(),
	cloudBillCheckoutId: token(),
	cloudBillCustomerRef: token(),
	cloudSearchFlow: randomUUID(),
	cloudSearchPhase: token(),
	cloudSearchEnvelope: token(),
	cloudSearchSession: token(),
	cloudSearchState: token(),
	cloudSearchReceipt: token(),

	usageWriteId: randomUUID(),
	usage_write_id: token(),
	usage_period_id: token(),
	usage_kind: token(),
	usage_starts_at: token(),
	usage_anchor_at: token(),
	usage_ends_at: token(),
	usage_allowance: token(),
	usage_used: token(),
	usage_last_write_at: token(),
	usage_generation: token(),
	usage_version: token(),
	usage_enabled: token(),
	usage_valid_until: token(),
	usage_projected_at: token(),
	usage_admission_xid: token(),
	usage_seq: token(),
	usage_units: token(),
	usage_operator_id: token(),
	usage_reason: token(),
	usage_recorded_at: token(),
	usage_number: token(),
	usage_name: token(),
	property: `${token()}@example.test`,
	trait: `${token()}@example.test`,
	recipient: `${token()}@mail.example.edu`,
	mailProviderKey: token(),
	mailSubject: token(),
	mailText: token(),
	mailKey: token(),
	mailHtml: token(),
	mailGuard: token(),
	mailBaseText: token(),
	mailBaseHtml: token(),
};
function contains(text: string, value: string) {
	return [
		value,
		encodeURIComponent(value),
		Buffer.from(value).toString("hex"),
	].some((form) => text.includes(form));
}

function captureOutput() {
	// Also watch output that bypasses the shared logger.
	const output: string[] = [];
	const capture = (chunk: string | Uint8Array) => {
		output.push(Buffer.from(chunk).toString());
		return true;
	};
	// Vitest can route console calls around the process streams.
	const consoleWrites = (
		["log", "info", "warn", "error", "debug"] as const
	).map((method) =>
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			output.push(format(...args));
		}),
	);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(capture);
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(capture);
	return {
		output,
		restore() {
			for (const write of consoleWrites) write.mockRestore();
			stdout.mockRestore();
			stderr.mockRestore();
		},
	};
}

let historySite = "";
let credential = "";
let dump: string;
let logs: string;
let answers: string;
let identify: unknown;
beforeAll(async () => {
	const db = scratch();
	const { pool } = db;
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	const site = await sites.create({
		name: "Privacy",
		slug: "privacy",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["privacy.test"],
		settings: {
			analytics_mode: "extended",
			identity_mode: "persistent",
			declared_bots: "keep",
			require_consent: false,
			strict: true,
			trait_keys: ["plan", "contact"],
			traits_allow_email: false,
		},
	});
	historySite = site.id;
	const planStore = new PgTrackingPlanStore(pool);
	const plan = { type: "string", description: "Plan name" } as const;
	await planStore.replace(
		site.id,
		normalizeTrackingPlan({
			page_properties: { plan, page_id: plan },
			events: {
				signup: { description: "Joined", properties: { plan } },
				outbound_click: {
					description: "Clicked",
					properties: { page_id: plan, link_id: plan },
				},
			},
		}),
	);
	const { logger, lines } = captureLogger();
	const plans = createTrackingPlans({ store: planStore, logger });
	await plans.reload();
	const keys = new PgKeyStore(pool);
	const keyUses = createKeyUseWriter({ keys, logger });
	const key = await testKey(keys, { scopes: ["ingest"], siteId: site.id });
	const owners = new PgOwnerStore(pool);
	const owner = await ownerSession(owners);
	const store = new PgEventStore(pool);
	const sink = createEventBuffer({ store, logger });
	const dropStore = new PgDropStore(pool);
	const drops = createDropCounter({ store: dropStore, logger });
	let advance = 0;
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			now: () => new Date(Date.now() + advance),
			store,
			sink,
			sites,
			owners,
			keys,
			keyUses,
			plans,
			planStore,
			funnels: new PgFunnelStore(pool),
			logger,
			drops,
			dropStore,
			visitors: createVisitorResolver({
				store,
				trusted: createTrustedProxies(["127.0.0.1"]),
			}),
		}),
	);
	const server = await serveApp(app, logger);
	const replies: string[] = [];
	async function post(
		path: string,
		input: unknown,
		headers: Record<string, string>,
		status: number,
	) {
		const body = JSON.stringify(input);
		const res = await get(server.port, path, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
				...headers,
			},
			body,
		});
		expect(res.status, path).toBe(status);
		const text = res.body.toString();
		replies.push(text);
		return text ? JSON.parse(text) : null;
	}
	const url = `https://privacy.test/start?utm_source=publicSource&private=${planted.query}#${planted.fragment}`;
	// Strict mode removes contact because the plan omits that key. The
	// email setting only applies to traits, where contact is allowlisted.
	const properties = { plan: "starter", contact: planted.property };
	const { output, restore } = captureOutput();
	try {
		const fake = await fakeMolted(planted.mailProviderKey);
		const email = new PgEmailSetup(
			pool,
			createSecretBox(randomBytes(32).toString("hex")),
			fake.baseUrl,
		);
		try {
			const receipt = await email.setup({
				site_id: site.id,
				to: planted.recipient,
				run_id: randomUUID(),
				api_key: fake.apiKey,
			});
			expect(receipt.state).toBe("accepted");
			const monitored = await sites.create({
				name: "Signal",
				slug: "signal",
				hostnames: ["signal.test"],
				timeZone: "UTC",
				baseCurrency: "USD",
				settings: {
					email: emailSettingsSchema.parse({
						recipients: [receipt.recipient_id],
						silence: true,
						silence_threshold: 1,
					}),
				},
			});
			const observed = new Date();
			await pool.query(
				`insert into events(received_at,site_id,type,name,origin)
 select $1::timestamptz-make_interval(hours=>h),$2,'event','page','server' from (values(169),(337),(505)) as offsets(h)`,
				[observed, monitored.id],
			);
			await pool.query(
				"insert into site_latest_events(site_id,origin,at)values($1,'server',$2::timestamptz-interval '169 hours')",
				[monitored.id, observed],
			);
			await checkSilence(pool, email, observed);
			const entry = (
				await pool.query("select * from silence_alerts where site_id=$1", [
					monitored.id,
				])
			).rows[0];
			expect(entry?.recipient_hashes).toHaveLength(1);
			expect(JSON.stringify(entry).includes(receipt.recipient_id ?? "")).toBe(
				false,
			);
			replies.push(
				JSON.stringify(await inspectSilence(pool, monitored.id, observed)),
			);

			replies.push(
				JSON.stringify(receipt),
				JSON.stringify(await email.status()),
			);
		} finally {
			await fake.close();
		}
		const queue = email.outbox;
		const queued = await queue.enqueue({
			siteId: site.id,
			to: planted.recipient,
			kind: "digest",
			logicalKey: planted.mailKey,
			subject: planted.mailSubject,
			text: planted.mailText,
			html: planted.mailHtml,
			guards: { [site.id]: planted.mailGuard },
			baseDigest: { text: planted.mailBaseText, html: planted.mailBaseHtml },
		});
		expect(await queue.status(site.id, queued)).toBe("pending");
		replies.push(JSON.stringify(await queue.health()));
		// A refused definition leaves no part of its input behind, including
		// names, filter values and the unrecognized field itself.
		await post(
			`/v1/sites/${site.id}/funnels`,
			{
				slug: planted.funnel,
				name: planted.funnel,
				purpose: planted.funnelPurpose,
				window_days: 7,
				managed_by: "config",
				steps: [
					{ path: `/${planted.funnel}` },
					{
						event: planted.funnel,
						filters: [{ key: planted.funnel, value: planted.funnel }],
					},
				],
				[planted.funnel]: true,
			},
			owner.headers,
			400,
		);
		await post(
			"/v1/sites",
			{
				name: "Invalid primary",
				slug: "invalid-primary",
				hostnames: ["invalid-primary.test"],
				settings: { primary_funnel: `/${planted.primaryFunnel}` },
			},
			owner.headers,
			400,
		);
		await post(
			"/v1/sites",
			{
				name: "Invalid workspace",
				slug: "invalid-workspace",
				hostnames: ["invalid-workspace.test"],
				cloud_usage: {
					write_id: planted.usage_write_id,
					period_id: planted.usage_period_id,
					kind: planted.usage_kind,
					starts_at: planted.usage_starts_at,
					anchor_at: planted.usage_anchor_at,
					ends_at: planted.usage_ends_at,
					allowance: planted.usage_allowance,
					used: planted.usage_used,
					last_write_at: planted.usage_last_write_at,
					generation: planted.usage_generation,
					version: planted.usage_version,
					enabled: planted.usage_enabled,
					valid_until: planted.usage_valid_until,
					projected_at: planted.usage_projected_at,
					admission_xid: planted.usage_admission_xid,
					seq: planted.usage_seq,
					units: planted.usage_units,
					operator_id: planted.usage_operator_id,
					reason: planted.usage_reason,
					recorded_at: planted.usage_recorded_at,
					number: planted.usage_number,
					name: planted.usage_name,
				},
				workspace_id: planted.workspaceId,
				workspace_mode: planted.workspaceMode,
				workspace_slot: planted.workspaceSlot,
				settings: { cloud_visits_v1: planted.cloudVisits },
				origin: planted.cloudOrigin,
				db_name: planted.cloudDatabase,
				runtime_role: planted.cloudRole,
				credential_ref: planted.cloudCredentialRef,
				generation: planted.cloudGeneration,
				owner_email: planted.cloudEmail,
				state: planted.cloudState,
				verified_at: planted.cloudVerified,
				link_hash: planted.cloudLink,
				expires_at: planted.cloudExpiry,
				delivered: planted.cloudDelivery,
				hostname: planted.cloudHost,
				fingerprint: planted.cloudFingerprint,
				actor: planted.operatorActor,
				role_id: planted.operatorRoleId,
				login: planted.operatorLogin,
				enabled: planted.operatorEnabled,
				serial: planted.operatorSerial,
				at: planted.operatorAt,
				action: planted.operatorAction,
				reason: planted.operatorReason,
				result: planted.operatorResult,
				stopped: planted.operatorStopped,
				epoch: planted.operatorEpoch,
				resource: planted.operatorResource,
				minute: planted.operatorMinute,
				used: planted.operatorUsed,
				backend: planted.operatorBackend,
				site_id: planted.cloudSite,
				digest: planted.cloudDigest,
				valid_until: planted.cloudValidUntil,
				singleton: planted.cloudSingleton,
				verifier: planted.cloudVerifier,
				key_digest: planted.cloudKeyDigest,
				account_digest: planted.cloudAccountDigest,
				endpoint_digest: planted.cloudEndpointDigest,
				provider: planted.cloudProvider,
				livemode: planted.cloudMode,
				revision: planted.cloudRevision,
				active: planted.cloudActive,
				site_limit: planted.cloudSiteLimit,
				refused: planted.cloudRefused,
				first_refusal: planted.cloudFirstRefusal,
				last_refusal: planted.cloudLastRefusal,
				cloud_closure: {
					ledger_id: planted.closureLedgerId,
					origin_digest: planted.closureOriginDigest,
					target_digest: planted.closureTargetDigest,
					sealed_at: planted.closureSealedAt,
					ticket_digest: planted.closureTicketDigest,
					session_digest: planted.closureSessionDigest,
					through_day: planted.closureThroughDay,
					after_slug: planted.closureAfterSlug,
					step: planted.closureStep,
					changed_at: planted.closureChangedAt,
				},
				payload_digest: planted.cloudBillPayloadDigest,
				delivery_digest: planted.cloudBillDeliveryDigest,
				projected_version: planted.cloudBillProjectedVersion,
				billing_state: planted.cloudBillBillingState,
				order_id: planted.cloudBillOrderId,
				subscription_id: planted.cloudBillSubscriptionId,
				checkout_id: planted.cloudBillCheckoutId,
				customer_ref: planted.cloudBillCustomerRef,
				flow_id: planted.cloudSearchFlow,
				phase: planted.cloudSearchPhase,
				envelope: planted.cloudSearchEnvelope,
				session_digest: planted.cloudSearchSession,
				state_digest: planted.cloudSearchState,
				receipt_digest: planted.cloudSearchReceipt,
			},
			owner.headers,
			400,
		);
		await post(
			`/api/event?private=${planted.query}`,
			{
				site: site.siteKey,
				type: "pageview",
				url,
				properties,
				usageWriteId: planted.usageWriteId,
			},
			{
				"content-type": "text/plain",
				"user-agent": planted.agent,
				"x-forwarded-for": planted.address,
			},
			202,
		);
		// Send the same declared crawler through both collection paths. The
		// source and plan property would normally be kept for a visitor.
		const crawlerAgent = `Googlebot/2.1 (${planted.crawlerAgent})`;
		const crawlerPage = {
			site: site.siteKey,
			url: `https://privacy.test/crawl?utm_source=${planted.crawlerSource}`,
		};
		await post(
			"/api/event",
			{
				...crawlerPage,
				type: "pageview",
				properties: { plan: planted.crawlerProperty },
			},
			{ "content-type": "text/plain", "user-agent": crawlerAgent },
			202,
		);
		await post(
			"/v1/page-requests",
			{ ...crawlerPage, address: planted.address, user_agent: crawlerAgent },
			key.headers,
			202,
		);
		await sink.flush();
		identify = await post(
			"/v1/identify",
			{
				site: site.siteKey,
				user_id: "reader",
				address: planted.address,
				user_agent: planted.agent,
				traits: { plan: "premium", contact: planted.trait },
			},
			key.headers,
			200,
		);
		await post(
			"/v1/events",
			{
				events: [
					{
						site: site.siteKey,
						user_id: "reader",
						type: "event",
						name: "signup",
						url,
						properties,
						idempotency_key: "signup-one",
					},
				],
			},
			key.headers,
			202,
		);
		const issued = await requestFromPeer(app, "127.0.0.1", "/api/event", {
			method: "POST",
			headers: {
				host: "127.0.0.1",
				"user-agent": "Test/1",
				origin: "https://privacy.test",
				"sec-fetch-site": "same-origin",
				"content-type": "text/plain",
			},
			body: JSON.stringify({
				type: "pageview",
				site: site.siteKey,
				url,
				persistence: planted.persistence,
			}),
		});
		credential =
			issued.headers.get("set-cookie")?.split(";")[0]?.split("=")[1] ?? "";
		replies.push(await issued.text());
		await drops.flush();
		// A journey cuts its snapshot five seconds before the query clock.
		advance = 6000;
		const journey = await post(
			`/v1/sites/${site.id}/query/journey`,
			{ type: "user", actor: "reader" },
			owner.headers,
			200,
		);
		const result = JSON.stringify(journey);
		for (const value of ["/start", "starter", "premium", "signup"])
			expect(result.includes(value), value).toBe(true);
	} finally {
		try {
			await server.close();
			await sink.drain();
			await keyUses.drain();
			await drops.drain();
		} finally {
			restore();
		}
	}
	dump = await dumpDatabase(db);
	answers = replies.join("\n");
	logs = `${lines.join("\n")}\n${output.join("")}`;
	expect(dump.includes("publicSource")).toBe(true);
	const routes = lines.map((line) => JSON.parse(line).route);
	expect(routes).toEqual(
		expect.arrayContaining([
			"/api/event",
			"/v1/page-requests",
			"/v1/identify",
			"/v1/events",
			"/v1/sites/:id/query/journey",
			"/v1/sites/:id/funnels",
		]),
	);
});
it("stores only a digest of a visitor credential, never the cookie", async () => {
	expect(credential.length).toBe(43);
	for (const text of [dump, logs, answers])
		expect(contains(text, credential)).toBe(false);
	const { rows } = await scratch().pool.query<{
		generation: string;
		visitor_id: Buffer;
		credential_hash: Buffer;
		expires_at: Date;
	}>(
		"select generation,visitor_id,credential_hash,expires_at from persistent_visitors where site_id=$1",
		[historySite],
	);
	expect(rows.length).toBe(1);
	const record = rows[0];
	if (!record) throw new Error("Missing visitor");
	expect(
		record.credential_hash.equals(
			createHash("sha256").update(credential).digest(),
		),
	).toBe(true);
	expect(record.visitor_id.length).toBe(16);
	for (const value of [
		record.generation,
		record.credential_hash.toString("hex"),
		record.visitor_id.toString("hex"),
		record.expires_at.toISOString(),
	])
		expect(contains(logs, value)).toBe(false);
	for (const value of [
		record.generation,
		record.credential_hash.toString("hex"),
	])
		expect(contains(answers, value)).toBe(false);
});
it.each(Object.entries(planted))(
	"keeps the planted %s out of every table, log and answer",
	(name, value) => {
		for (const [sink, text] of Object.entries({ dump, logs, answers })) {
			expect(contains(text, value), `${name} in ${sink}`).toBe(false);
			if (name === "agent") expect(contains(text, agentMark), sink).toBe(false);
		}
	},
);
it("stores the rule label for both retained crawler events (#213)", async () => {
	const { rows } = await scratch().pool.query(
		`select origin, declared_bot from events
		 where site_id=$1 and kind='crawler' order by origin`,
		[historySite],
	);
	expect(rows).toEqual([
		{ origin: "browser", declared_bot: "Googlebot" },
		{ origin: "request", declared_bot: "Googlebot" },
	]);
});
it("keeps the workspace identity internal and binds sites to the local workspace", async () => {
	const { pool } = scratch();
	const columns = await pool.query(
		"select column_name from information_schema.columns where table_schema='public' and table_name='workspace'",
	);
	expect(columns.rows.map((r) => r.column_name)).toEqual(
		expect.arrayContaining(["slot", "id", "mode"]),
	);
	const { rows } = await pool.query(
		"select w.id,w.mode,w.slot from workspace w join sites s on s.workspace_slot=w.slot where s.id=$1",
		[historySite],
	);
	expect(rows).toEqual([
		{ id: expect.any(String), mode: "self_hosted", slot: 1 },
	]);
	expect(contains(dump, rows[0].id)).toBe(true);
	for (const text of [logs, answers])
		expect(contains(text, rows[0].id)).toBe(false);
});
it("stores the selected mode on the site and never copies it into logs", async () => {
	const { rows } = await scratch().pool.query(
		"select analytics_mode from sites where id=$1",
		[historySite],
	);
	expect(rows[0].analytics_mode).toBe("extended");
	expect(logs.includes("extended")).toBe(false);
});
it("distinguishes removing undeclared properties from refusing email in an allowed trait", async () => {
	expect(identify).toMatchObject({
		outcome: "linked",
		traits: { stored: 1, dropped: { trait_email: 1, trait_not_allowed: 0 } },
	});
	const { rows } = await scratch().pool.query<{ n: number }>(
		"select sum(count)::int as n from ingest_drops where reason='undeclared_property'",
	);
	expect(rows[0]?.n).toBe(2);
});
it("finds a marker added in a new column after the first scan", async () => {
	const db = scratch();
	const probe = token();
	await db.pool.query(
		"create schema extra; create table extra.future(id integer); insert into extra.future values(1)",
	);
	expect(contains(await dumpDatabase(db), probe)).toBe(false);
	await db.pool.query("alter table extra.future add column later text");
	await db.pool.query("update extra.future set later=$1", [probe]);
	expect(contains(await dumpDatabase(db), probe)).toBe(true);
});

it("keeps historical provider payloads, private URLs, contact and visitor markers out of storage and errors", async () => {
	const visitor = token();
	const provider = token();
	const labels = ["/news", "shop.example/cart"];
	const day = "2026-03-01";
	const report = "page_destination";
	const manifest = {
		source: "archive.test",
		api: "v2",
		zone: "UTC",
		from: day,
		to: day,
		cutoff: "2026-03-02",
		plan: token().padEnd(64, "0"),
		slices: [
			{ report, day, coverage: "complete", rows: 1, imports: "excluded" },
		],
	};
	const archive = new PgHistoryStore(scratch().pool);
	const error = async (promise: Promise<unknown>) => {
		const message = await promise.then(
			() => "accepted",
			(e: unknown) => String(e),
		);
		expect(message === "Error: History invalid").toBe(true);
	};
	const { output, restore } = captureOutput();
	try {
		await error(archive.begin(historySite, { ...manifest, secret: provider }));
		await error(
			archive.begin(historySite, {
				...manifest,
				source: `shop.test?ref=${provider}`,
			}),
		);
		const withProof = {
			...manifest,
			target: "privacy",
			slices: manifest.slices.map((s) => ({ ...s, digests: ["a".repeat(64)] })),
		};
		await error(
			archive.begin(historySite, {
				...withProof,
				target: `privacy-${provider}@example.test`,
			}),
		);
		await error(
			archive.begin(historySite, {
				...withProof,
				slices: [{ ...withProof.slices[0], digests: [provider] }],
			}),
		);
		// Exercise persisted public receipt fields too. The provider key
		// and raw payload are never inputs to the manifest digest.
		await archive.begin(historySite, withProof);
		const revision = await archive.begin(historySite, manifest);
		const row = {
			labels,
			visitors: 1,
			events: 2,
			page_id: "p_PublicA",
			link_id: "l_PublicB",
		};
		const chunk = { day, report, index: 0, rows: [row] };

		for (const bad of [
			{ visitor_id: visitor },
			{ owner: visitor },
			{ page_id: visitor },
			{ link_id: planted.property },
			{ page_id: undefined },
			{ payload: provider },
			{ labels: ["/news", `${labels[1]}?code=${planted.query}`] },
			{ labels: [`/news#${planted.fragment}`, labels[1]] },
			{ labels: [`/${visitor}`, labels[1]] },
			{ labels: ["/news", `shop.test/${planted.property}`] },
			{ labels: [`/${planted.address}`, labels[1]] },
		]) {
			await error(
				archive.stage(historySite, revision, {
					...chunk,
					rows: [{ ...row, ...bad }],
				}),
			);
		}
		await expect(archive.stage(historySite, revision, chunk)).resolves.toBe(
			"stored",
		);
		await archive.activate(historySite, revision, manifest.plan);
	} finally {
		restore();
	}
	const tables = await dumpDatabase(scratch());
	expect(tables.includes("shop.example/cart")).toBe(true);
	for (const code of ["p_PublicA", "l_PublicB"]) {
		expect(tables.includes(code)).toBe(true);
		expect(output.join("").includes(code)).toBe(false);
	}
	for (const marker of [
		visitor,
		provider,
		planted.query,
		planted.fragment,
		planted.property,
		planted.address,
	]) {
		expect(contains(tables, marker)).toBe(false);
		expect(contains(output.join(""), marker)).toBe(false);
	}
});

it("keeps Privacy campaign signals out of storage and maps only organic Google landings (#447, #96)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool),
		keys = new PgKeyStore(pool),
		store = new PgEventStore(pool);
	const host = "organic.test",
		path = "/book",
		start = Date.now();
	const site = await sites.create({
		name: "Organic",
		slug: "organic",
		timeZone: "UTC",
		baseCurrency: "EUR",
		hostnames: [host],
		settings: { require_consent: true },
	});
	const { headers } = await testKey(keys, {
		scopes: ["ingest"],
		siteId: site.id,
	});
	const { logger, lines } = captureLogger();
	const sink = createEventBuffer({ store, logger });
	const app = createApp(
		testOptions({
			sites,
			keys,
			logger,
			sink,
			store,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const marker = token(),
		params = `utm_source=${marker}&utm_campaign=${marker}`;
	const referrer = `https://www.google.com/?q=${marker}`;
	const calls = [
		// A tracker strips click values, while a server reports the URL.
		["tracker", "", true, "paid"],
		["tracker", "utm_medium=cpc", false, "paid"],
		["server", `gclid=${marker}`, false, "paid"],
		["server", "utm_medium=CPC", false, "paid"],
		["tracker", "googsrc=ai-uk", false, "ai_assistant"],
		["server", "googsrc=ai-uk", false, "ai_assistant"],
		["tracker", "", false, "search"],
		["server", "", false, "search"],
	] as const;
	const { output, restore } = captureOutput();
	const responses: string[] = [];
	try {
		for (const [index, [sender, query, click]] of calls.entries()) {
			const tracker = sender === "tracker";
			const address = `203.0.113.${101 + index}`;
			const payload = {
				site: site.siteKey,
				consent: true,
				url: `https://${host}${path}?${params}&${query}`,
				referrer,
			};
			const res = await requestFromPeer(
				app,
				address,
				tracker ? "/api/event" : "/v1/page-requests",
				{
					method: "POST",
					headers: tracker
						? { "content-type": "text/plain", "user-agent": BROWSER_USER_AGENT }
						: { "content-type": "application/json", ...headers },
					body: JSON.stringify(
						tracker
							? {
									...payload,
									type: "pageview",
									...(click ? { click_id: true } : {}),
								}
							: { ...payload, address, user_agent: BROWSER_USER_AGENT },
					),
				},
			);
			responses.push(await res.text());
			expect(res.status).toBe(202);
		}
	} finally {
		try {
			await sink.drain();
		} finally {
			restore();
		}
	}
	for (const text of [
		await dumpDatabase(scratch()),
		lines.join(""),
		output.join(""),
		responses.join(""),
	])
		expect(contains(text, marker)).toBe(false);
	const { rows } = await pool.query(
		`select s.channel, s.source='Google' as fixed,
 s.utm_source is null and s.utm_campaign is null and s.utm_medium is null
 and s.referrer_host is null and e.params='{}' and not e.has_click_id as clean
 from sessions s join events e on e.session_id=s.id and e.site_id=s.site_id where s.site_id=$1`,
		[site.id],
	);
	expect(rows).toHaveLength(calls.length);
	expect(rows.every((r) => r.clean && r.fixed)).toBe(true);
	expect
		.soft(rows.map((r) => r.channel).sort())
		.toEqual(calls.map((c) => c[3]).sort());
	const measured = await store.searchEvidence({
		id: site.id,
		labels: [{ host, path }],
		current: {
			from: new Date(start - 86400000).toISOString().slice(0, 10),
			to: new Date().toISOString().slice(0, 10),
		},
		previous: null,
		touch: "first",
		now: new Date(),
	});
	expect(measured?.current.outcomes[0]?.landings).toBe(2);
});

it("keeps daily totals out of logs and extra fields out of daily sales (#406)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool);
	const site = await sites.create({
		name: "Books",
		slug: "books",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["books.test"],
		settings: {},
	});
	const keys = new PgKeyStore(pool);
	const { headers } = await testKey(keys, {
		siteId: site.id,
		scopes: ["revenue"],
	});
	const { logger, lines } = captureLogger();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			logger,
			dailySales: { read: pool, write: pool },
		}),
	);
	const data = {
		day: "2025-11-07",
		time_zone: "UTC",
		currency: "USD",
		sales: 132751,
		refunds: 70192,
		gross_minor: 1817161514,
		refunded_minor: 812345678,
		revision: 1,
	};
	const canary = token();
	const { output, restore } = captureOutput();
	try {
		for (const [input, status] of [
			[data, 200],
			[{ ...data, extra: canary }, 400],
			[
				{
					...data,
					day: canary,
					time_zone: canary,
					currency: canary,
					sales: canary,
					refunds: canary,
					gross_minor: canary,
					refunded_minor: canary,
					revision: canary,
				},
				400,
			],
		] as const) {
			const answer = await requestFromPeer(
				app,
				"127.0.0.1",
				`/v1/sites/${site.id}/daily-sales`,
				{
					method: "PUT",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify(input),
				},
			);
			expect(answer.status).toBe(status);
			expect(await answer.text()).not.toContain(canary);
		}
	} finally {
		restore();
	}
	const text = [...lines, ...output].join(" ");
	for (const value of [
		canary,
		data.day,
		data.gross_minor,
		data.refunded_minor,
		data.currency,
	])
		expect(text).not.toContain(String(value));
	expect(await dumpDatabase(scratch())).not.toContain(canary);
	expect(
		(
			await pool.query(
				"select day::text, time_zone,currency,sales,refunds,gross_minor::float8,refunded_minor::float8,revision from daily_sales where site_id=$1",
				[site.id],
			)
		).rows,
	).toEqual([data]);
});

it("keeps Google credentials, OAuth grants, bearer tokens and property metadata and search terms out of diagnostics (#445, #446)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool),
		owners = new PgOwnerStore(pool);
	const { headers } = await ownerSession(owners);
	const property = `https://search.test/${token()}/`;
	const secret = token();
	const site = await sites.create({
		name: "Search",
		slug: "search",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["search.test"],
		settings: {
			analytics_mode: "extended",
			search_console: { property, coverage: "url_prefix" },
		},
	});
	const { logger, lines } = captureLogger();
	const app = createApp(
		testOptions({
			sites,
			owners,
			logger,
			dashboardOrigin: "http://127.0.0.1:9",
			searchConsole: {
				pool,
				send: async (request) =>
					request.url.endsWith("/searchAnalytics/query")
						? Response.json({
								responseAggregationType: "byProperty",
								rows: [
									{ keys: ["fern keepsake"], clicks: 2, impressions: 4 },
									{
										keys: [`${secret}@example.test`],
										clicks: 1,
										impressions: 1,
									},
								],
							})
						: Response.json(
								new URL(request.url).hostname === "oauth2.googleapis.com"
									? {
											access_token: secret,
											token_type: "Bearer",
											expires_in: 3600,
										}
									: {
											siteUrl: property,
											permissionLevel: "siteRestrictedUser",
											message: secret,
										},
							),
			},
		}),
	);
	const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const key = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
	const credential = {
		type: "service_account",
		client_email: `${secret}@project.iam.gserviceaccount.com`,
		private_key: key,
	};
	const { output, restore } = captureOutput();
	const replies: string[] = [];
	try {
		for (const extra of [true, false]) {
			const answer = await requestFromPeer(
				app,
				"127.0.0.1",
				`/v1/sites/${site.id}/search-console`,
				{
					method: "PUT",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({
						property,
						hosts: site.hostnames,
						revision: null,
						credential,
						...(extra ? { [secret]: secret } : {}),
					}),
				},
			);
			expect(answer.status).toBe(extra ? 400 : 200);
			replies.push(await answer.text());
		}
		const revision = JSON.parse(replies[1] ?? "{}").revision;
		const date = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
		const reply = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/search-console/terms`,
			{
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ from: date, to: date, revision, confirm: true }),
			},
		);
		expect(reply.status).toBe(200);
		const data = await reply.text();
		expect(data.includes("fern keepsake")).toBe(true);
		replies.push(data);
	} finally {
		restore();
	}
	const logs = [...lines, ...output].join(" ");
	expect(logs.includes(property)).toBe(false);
	const db = await dumpDatabase(scratch());
	expect((logs + db).includes("fern keepsake")).toBe(false);
	for (const needle of [secret, key.slice(50, 90)])
		expect([db, logs, ...replies].some((value) => value.includes(needle))).toBe(
			false,
		);
});

it("stores only the public marker and a hashed receipt, keeping marker input out of logs (#449)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool);
	const site = await sites.create({
		name: "Releases",
		slug: "releases",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["releases.test"],
		settings: { marker_automation: true },
	});
	const keys = new PgKeyStore(pool);
	const { headers } = await testKey(keys, {
		siteId: site.id,
		scopes: ["markers"],
	});
	const { logger, lines } = captureLogger();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			logger,
			markers: { read: pool, write: pool },
		}),
	);
	const reference = token(),
		bad = token(),
		label = `Published ${token().slice(0, 12)}`;
	const data = {
		label,
		occurred_at: "2025-08-03T03:12:07Z",
		category: "deployment",
		source: "cloudflare",
		reference,
		status: "success",
		environment: "production",
	};
	const send = (input: unknown) =>
		requestFromPeer(app, "127.0.0.1", `/v1/sites/${site.id}/markers/deliver`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(input),
		});
	const { output, restore } = captureOutput();
	try {
		const rejected = await send({
			...data,
			label: `${bad}@invalid.example`,
			payload: bad,
		});
		expect(rejected.status).toBe(400);
		expect(await rejected.text()).not.toContain(bad);
		const accepted = await send(data);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toEqual({ result: "created" });
	} finally {
		restore();
	}
	const row = (
		await pool.query(
			"select label,source,category,automatic,revision,occurred_at,reference_hash from site_markers where site_id=$1",
			[site.id],
		)
	).rows[0];
	const hash = createHash("sha256").update(reference).digest();
	expect(row).toMatchObject({
		label,
		category: data.category,
		source: data.source,
		automatic: true,
		revision: 1,
		occurred_at: new Date(data.occurred_at),
		reference_hash: hash,
	});
	const log = [...lines, ...output].join(" ");
	for (const value of [
		label,
		bad,
		reference,
		hash.toString("hex"),
		data.occurred_at,
		data.source,
	])
		expect(log).not.toContain(value);
	const db = await dumpDatabase(scratch());
	for (const value of [reference, bad]) expect(contains(db, value)).toBe(false);
});
it("keeps notice review facts, review time and rejected input out of logs (#411)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool),
		owners = new PgOwnerStore(pool);
	const site = await sites.create({
		name: token(),
		slug: "notice",
		hostnames: ["notice.test"],
		baseCurrency: "USD",
		timeZone: "UTC",
		settings: {},
	});
	const keys = new PgKeyStore(pool),
		{ headers } = await testKey(keys, {
			siteId: site.id,
			scopes: ["manage", "read"],
		});
	const { logger, lines } = captureLogger();
	const logTime = "2001-01-01T00:00:00.000Z";
	const app = createApp(
		testOptions({
			owners,
			sites,
			store: new PgEventStore(pool),
			keys,
			// PostgreSQL records the review with clock_timestamp(). Give only
			// the log line a distinct time, even on a sub-millisecond request.
			logger: {
				log(entry) {
					vi.useFakeTimers({ toFake: ["Date"], now: new Date(logTime) });
					try {
						logger.log(entry);
					} finally {
						vi.useRealTimers();
					}
				},
			},
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const send = (path: string, data: unknown) =>
		requestFromPeer(app, "127.0.0.1", `/v1/sites/${site.id}/privacy-${path}`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify(data),
		});
	const bad = token();
	const read = (await (await send("notice", {})).json()) as {
		review: { revision: string };
	};
	expect(read.review?.revision).toBeTruthy();
	const { revision } = read.review;
	expect((await send("review", { revision, text: bad })).status).toBe(400);
	expect((await send("review", { revision })).status).toBe(200);
	const row = (
		await pool.query(
			"select facts,reviewed_at from privacy_reviews where site_id=$1",
			[site.id],
		)
	).rows[0];
	expect(Object.values(row.facts)).toEqual(
		expect.arrayContaining([expect.stringMatching(/^[0-9a-f]{64}$/)]),
	);
	for (const digest of Object.values(row.facts))
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
	expect(lines.length).toBeGreaterThan(0);
	expect(lines.every((line) => JSON.parse(line).time === logTime)).toBe(true);
	expect(row.reviewed_at.toISOString() === logTime).toBe(false);
	for (const value of [
		revision,
		bad,
		site.name,
		row.reviewed_at.toISOString(),
		...Object.values(row.facts),
	])
		expect(lines.join(" ").includes(String(value))).toBe(false);
	expect(contains(await dumpDatabase(scratch()), bad)).toBe(false);
});

it("keeps sale grants, staging receipts and buyer data out of preview responses and logs (#30)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool);
	const recipient = randomUUID(),
		payment = randomUUID(),
		reference = randomUUID(),
		product = token(),
		person = `${token()}@mail.example.edu`;
	const site = await sites.create({
		name: "Sale privacy",
		slug: "sale-privacy",
		hostnames: ["sale-privacy.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
	});
	await pool.query(
		"update sites set settings=jsonb_set(settings,'{email}',$2::jsonb) where id=$1",
		[site.id, JSON.stringify({ sales: "every", recipients: [recipient] })],
	);
	const { sale_grant: grant, sale_order: sequence } = (
		await pool.query(
			`
 insert into revenue_events(site_id,provider,provider_object_id,user_id,type,amount_minor,currency,occurred_at,received_at,livemode,sale_grant,sale_order,sale_staged,sale_token)
 select id,'manual',$2,$3,'payment',12,'USD',now(),now(),true,sale_grant,825761327,true,$4 from sites where id=$1 returning sale_grant,sale_order`,
			[site.id, payment, person, reference],
		)
	).rows[0];
	await pool.query(
		"insert into sale_overflow values($1,$2,'2026-03-08',$3,1739728249,5241812178)",
		[site.id, grant, recipient],
	);
	await pool.query(
		"update revenue_events set product_ref=$1 where site_id=$2",
		[product, site.id],
	);
	const { logger, lines } = captureLogger();
	const owners = new PgOwnerStore(pool);
	const { headers } = await ownerSession(owners);
	const store = new PgEventStore(pool);
	const email = new PgEmailSetup(
		pool,
		createSecretBox(randomBytes(32).toString("hex")),
		undefined,
		{ store },
	);
	const app = createApp(
		testOptions({
			sites,
			store,
			owners,
			email,
			logger,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const { output, restore } = captureOutput();
	let body = "";
	try {
		const result = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/email/preview-sale`,
			{ headers },
		);
		expect(result.status).toBe(200);
		body = await result.text();
		expect(body.includes(product)).toBe(true);
		const destination = await requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/email/sales/${reference}`,
			{ headers },
		);
		expect(destination.status).toBe(303);
	} finally {
		restore();
	}
	const logs = [...lines, ...output].join(" ");
	for (const value of [
		grant,
		reference,
		payment,
		recipient,
		person,
		sequence,
		"1739728249",
		"5241812178",
		"2026-03-08",
	])
		expect(contains(logs + body, value)).toBe(false);
	expect(contains(logs, product)).toBe(false);
});

it("purges a planted account without copying its value into accounting or logs (#102)", async () => {
	const { pool } = scratch();
	const canary = token();
	const site = await new PgSiteStore(pool).create({
		name: "Retention",
		slug: "retention",
		timeZone: "UTC",
		baseCurrency: "EUR",
		hostnames: ["retention.test"],
		settings: { analytics_mode: "extended", retention_months: 11 },
	});
	const { output, restore } = captureOutput();
	try {
		await pool.query(
			"insert into events(site_id,received_at,type,name,origin,user_id) values($1,'2020-01-01','event','signup','server',$2)",
			[site.id, canary],
		);
		await pool.query(
			`insert into revenue_events(site_id,provider,provider_object_id,type,occurred_at,received_at,amount_minor,currency,livemode,user_id)
 values($1,'manual','one','payment','2020-01-01','2020-01-01',120,'EUR',false,$2)`,
			[site.id, canary],
		);
		expect(contains(await dumpDatabase(scratch()), canary)).toBe(true);
		await new PgEventStore(pool).purge(new Date("2021-01-01"));
	} finally {
		restore();
	}
	expect(
		(
			await pool.query(
				`select settings->'retention_months' as months,r.actor_unlinked,r.user_id from sites s join revenue_events r on r.site_id=s.id where s.id=$1`,
				[site.id],
			)
		).rows,
	).toEqual([{ months: 11, actor_unlinked: true, user_id: null }]);
	expect(contains(await dumpDatabase(scratch()), canary)).toBe(false);
	expect(contains(output.join(""), canary)).toBe(false);
});
it("stores only negative matches and target-free audit metadata after exclusion and deletion (#104)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool),
		store = new PgEventStore(pool),
		owners = new PgOwnerStore(pool);
	const { headers } = await ownerSession(owners);
	const site = await sites.create({
		name: "Rights",
		slug: "rights",
		timeZone: "UTC",
		baseCurrency: "EUR",
		hostnames: ["rights.test"],
		settings: { analytics_mode: "extended" },
	});
	const logger = captureLogger();
	const app = createApp(
		testOptions({
			sites,
			store,
			owners,
			logger: logger.logger,
			dashboardOrigin: "http://127.0.0.1:9",
		}),
	);
	const target = token(),
		{ output, restore } = captureOutput();
	try {
		for (const action of ["exclude", "delete"]) {
			const res = await requestFromPeer(
				app,
				"203.0.113.8",
				`/v1/sites/${site.id}/actors/${action}`,
				{
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({ actor: target, type: "user", confirm: true }),
				},
			);
			expect(res.status).toBe(200);
			expect(contains(await res.text(), target)).toBe(false);
		}
	} finally {
		restore();
	}
	expect(
		(
			await pool.query(
				"select count(*)::int as n from actor_audit where site_id=$1",
				[site.id],
			)
		).rows[0].n,
	).toBe(2);
	expect(contains(await dumpDatabase(scratch()), target)).toBe(false);
	expect(contains(output.join(""), target)).toBe(false);
	expect(contains(JSON.stringify(logger), target)).toBe(false);
});

it("keeps the OAuth grant sealed and the callback and unrelated properties out of diagnostics (#508)", async () => {
	const { pool } = scratch();
	const sites = new PgSiteStore(pool);
	const owners = new PgOwnerStore(pool);
	const { headers } = await ownerSession(owners);
	const site = await sites.create({
		name: "OAuth",
		slug: "oauth",
		timeZone: "UTC",
		baseCurrency: "USD",
		hostnames: ["choice.test"],
		settings: {},
	});
	const { logger, lines } = captureLogger();
	const callback = "/v1/search-console/oauth/callback";
	const property = "https://choice.test/";
	const other = `https://${token()}.test/`;
	const clientId = `${token()}.apps.googleusercontent.com`;
	const clientSecret = token(),
		code = token(),
		refresh = token(),
		access = token();
	let verifier = "";
	const app = createApp(
		testOptions({
			sites,
			owners,
			logger,
			dashboardOrigin: "http://127.0.0.1:9",
			publicUrl: "https://metrics.test",
			searchConsole: {
				pool,
				oauth: googleClient({
					METRICS_GOOGLE_CLIENT_ID: clientId,
					METRICS_GOOGLE_CLIENT_SECRET: clientSecret,
					METRICS_PUBLIC_URL: "https://metrics.test",
				}),
				send: async (request) => {
					if (new URL(request.url).hostname === "oauth2.googleapis.com") {
						verifier =
							new URLSearchParams(await request.text()).get("code_verifier") ??
							verifier;
						return Response.json({
							access_token: access,
							refresh_token: refresh,
							scope: "https://www.googleapis.com/auth/webmasters.readonly",
							token_type: "Bearer",
							expires_in: 3600,
						});
					}
					const selected = { siteUrl: property, permissionLevel: "siteOwner" };
					return Response.json(
						request.url.endsWith("/sites")
							? { siteEntry: [selected, { ...selected, siteUrl: other }] }
							: selected,
					);
				},
			},
		}),
	);
	const path = `/v1/sites/${site.id}/search-console/oauth`;
	const call = (url: string, body?: object) =>
		requestFromPeer(app, "127.0.0.1", url, {
			headers: {
				host: "metrics.test",
				"content-type": "application/json",
				...headers,
			},
			...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
		});
	const { output, restore } = captureOutput();
	const replies: string[] = [];
	let state = "";
	try {
		const start = await (await call(`${path}/start`, {})).text();
		replies.push(start);
		const { url, flow_id } = JSON.parse(start);
		const params = new URL(url).searchParams;
		expect(params.get("redirect_uri")).toBe(`https://metrics.test${callback}`);
		state = params.get("state") ?? "";
		expect(state).toHaveLength(43);
		const redirected = await call(`${callback}?code=${code}&state=${state}`);
		expect(redirected.status).toBe(303);
		replies.push(
			redirected.headers.get("location") ?? "",
			await redirected.text(),
			await (await call(path)).text(),
		);
		const confirmed = await call(`${path}/confirm`, {
			flow_id,
			property,
			schedule: "manual",
			refresh_days: 5,
		});
		const result = await confirmed.text();
		expect(JSON.parse(result).state).toBe("connected");
		replies.push(result);
	} finally {
		restore();
	}
	expect(verifier).toHaveLength(43);
	const db = await dumpDatabase(scratch());
	const logs = [...lines, ...output].join(" ");
	const privateData = [db, logs, ...replies];
	for (const secret of [clientSecret, access, refresh, code, verifier, other])
		expect(privateData.some((value) => value.includes(secret))).toBe(false);
	for (const value of [clientId, state])
		expect(
			[db, logs, ...replies.slice(1)].some((text) => text.includes(value)),
		).toBe(false);
});
