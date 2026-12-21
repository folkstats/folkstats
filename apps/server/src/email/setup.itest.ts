import { randomUUID } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { run } from "@folkstats/cli";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { noticeSchema } from "../sites/privacy-notice.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgFunnelStore } from "../store/pg-funnel-store.js";
import { PgKeyStore } from "../store/pg-key-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { PgTrackingPlanStore } from "../store/pg-tracking-plan-store.js";
import {
	captureLogger,
	serveApp,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { dumpDatabase } from "../testing/dump-database.js";
import { fakeMolted } from "../testing/fake-molted.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { createDigestRunner } from "./digest.js";
import { PgEmailSetup } from "./setup.js";

const scratch = useScratchDatabase();
const key = testEncryptionKey();
let site: string, globalKey: string, limited: string, manage: string;
let home: string, origin: string;
let close: () => Promise<void>;
let email: PgEmailSetup;
let fake: Awaited<ReturnType<typeof fakeMolted>>;
const address = `owner-${randomUUID()}@mail.example.edu`;
const logs = captureLogger();
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	site = (
		await sites.create({
			name: "Sample",
			slug: "sample",
			settings: {},
			timeZone: "UTC",
			baseCurrency: "USD",
			hostnames: ["sample.test"],
		})
	).id;
	const keys = new PgKeyStore(pool);
	globalKey = (await testKey(keys, { scopes: ["read", "manage"] })).key;
	manage = (await testKey(keys, { scopes: ["manage"] })).key;
	limited = (await testKey(keys, { scopes: ["read", "manage"], siteId: site }))
		.key;
});
beforeEach(async () => {
	const { pool } = scratch();
	await pool.query("truncate email_outbox");
	await pool.query("truncate email_sender");
	await pool.query("update sites set settings=settings-'email'");
	home = mkdtempSync(join(tmpdir(), "email-cli-"));
	fake = await fakeMolted();
	email = new PgEmailSetup(pool, createSecretBox(key), fake.baseUrl);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			email,
			sites: new PgSiteStore(pool),
			keys: new PgKeyStore(pool),
			digest: createDigestRunner({
				email,
				pool,
				sites: new PgSiteStore(pool),
				store: new PgEventStore(pool),
				funnels: new PgFunnelStore(pool),
				plans: new PgTrackingPlanStore(pool),
			}),

			logger: logs.logger,
		}),
	);
	const server = await serveApp(app, logs.logger);
	origin = `http://127.0.0.1:${server.port}`;
	close = server.close;
});
afterEach(async () => {
	await close();
	await fake.close();
	rmSync(home, { recursive: true, force: true });
});
async function cli(to = address, signup = false) {
	const output: string[] = [];
	const code = await run(["email", "setup", "--to", to, "--json"], {
		env: {
			HOME: home,
			METRICS_URL: origin,
			METRICS_API_KEY: globalKey,
			...(signup ? {} : { MOLTED_API_KEY: fake.apiKey }),
		},
		out: (t) => output.push(t),
		err: (t) => output.push(t),
	});
	const text = output.join("\n");
	for (const value of [globalKey, fake.apiKey, address])
		expect(text.includes(value)).toBe(false);
	return { code, text };
}
const states = () =>
	readdirSync(home, { recursive: true, encoding: "utf8" })
		.map((path) => join(home, path))
		.filter((path) => statSync(path).isFile());
const request = (path: string, key: string, method = "GET", body?: unknown) =>
	fetch(origin + path, {
		method,
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
		redirect: "error",
	});

it("resumes a signup after takeover and sends one test per completed run", async () => {
	const pending = await cli(address, true);
	expect(pending.code).toBe(0);
	expect(JSON.parse(pending.text).state).toBe("takeover");
	expect((await cli(address, true)).code).toBe(0);
	expect(fake.sends.length).toBe(0);
	fake.controls.activated = true;
	const sent = await cli(address, true);
	expect(sent.code).toBe(0);
	const again = await cli(address, true);
	expect(again.code).toBe(0);
	expect(JSON.parse(again.text).recipient_id).toBe(
		JSON.parse(sent.text).recipient_id,
	);
	expect(fake.sends.length).toBe(2);
	for (const { payload } of fake.sends) {
		expect(payload.text.split("\n").at(-1)).toBe(
			"Sent by Folkstats through Molted Email.",
		);
		expect(payload.text.match(/Molted Email/g)).toHaveLength(1);
		expect(payload.html).toBeUndefined();
	}
	expect(fake.operations.signups).toBe(1);
	expect(fake.operations.takeovers).toBe(1);
	expect(fake.operations.mints).toBe(1);
	expect(fake.operations.creates).toBe(0);
	expect(states()).toHaveLength(1);
	for (const value of [address, fake.apiKey, globalKey]) {
		expect(logs.lines.join(" ").includes(value)).toBe(false);
		expect((await dumpDatabase(scratch())).includes(value)).toBe(false);
	}
});
it("creates a single missing mailbox and private resume file and refuses broad file mode", async () => {
	fake.controls.noMailbox = true;
	const result = await cli();
	expect(result.code).toBe(0);
	expect((await cli()).code).toBe(0);
	expect(fake.operations.creates).toBe(1);
	expect(fake.sends.length).toBe(2);
	const files = states();
	expect(files).toHaveLength(1);
	const file = files[0] as string;
	expect(statSync(file).mode & 0o777).toBe(0o600);
	const state = readFileSync(file, "utf8");
	for (const value of [fake.apiKey, address, globalKey])
		expect(state.includes(value)).toBe(false);
	chmodSync(file, 0o644);
	expect((await cli()).code).not.toBe(0);
	expect(fake.sends.length).toBe(2);
});
it("never edits a foreign mailbox and refuses a change of workspace", async () => {
	expect((await cli()).code).toBe(0);
	expect(fake.sends.length).toBe(1);
	expect(fake.operations.changes).toBe(0);
	expect(fake.operations.creates).toBe(0);
	fake.controls.tenantId = randomUUID();
	expect((await cli()).code).not.toBe(0);
	expect(fake.sends.length).toBe(1);
	expect(fake.operations.changes).toBe(0);
});
it("rejects a nonreceiving address before creating state or touching the provider", async () => {
	for (const bad of [
		"bad",
		"made@example.com",
		"nobody@invalid.test",
		"support@agent.molted.email",
	]) {
		const result = await cli(bad, true);
		expect(result.code).not.toBe(0);
		expect(result.text).toContain("inbox");
	}
	expect(states()).toHaveLength(0);
	expect(fake.operations.signups).toBe(0);
});
it("keeps sender status blind during an outage", async () => {
	expect((await cli()).code).toBe(0);
	const health = async () =>
		await (await request("/v1/email/status", globalKey)).json();
	expect(await health()).toMatchObject({
		state: "ready",
		configured: true,
		last_send_at: expect.any(String),
		last_failure_at: null,
	});
	fake.controls.refuseBudget = true;
	expect(await health()).toMatchObject({ state: "blocked" });
	await fake.close();
	expect(await health()).toMatchObject({
		state: "unavailable",
		configured: true,
	});
	expect((await cli()).code).not.toBe(0);
});
it("enforces global setup and grant rights and rechecks recipient revocation", async () => {
	const path = `/v1/sites/${site}`;
	const grant = (recipients: string[], sales = "off") => ({
		settings: { email: { recipients, digest: true, sales } },
	});
	const patch = (key: string, body: unknown) =>
		request(path, key, "PATCH", body);
	expect(
		(
			await request("/v1/email/setup", limited, "POST", {
				to: address,
				site_id: site,
				run_id: randomUUID(),
			})
		).status,
	).toBe(403);
	expect((await request("/v1/email/status", limited)).status).toBe(403);
	const result = await cli();
	expect(result.code).toBe(0);
	const id = JSON.parse(result.text).recipient_id;
	expect(await email.recipients(site, "digest")).toEqual([]);
	expect((await patch(limited, grant([id]))).status).toBe(403);
	expect((await patch(manage, grant([id]))).status).toBe(403);
	expect((await patch(globalKey, grant([id], "first"))).status).toBe(400);
	expect((await patch(globalKey, grant([id]))).status).toBe(200);
	const draft = noticeSchema.parse(
		await (
			await request(`${path}/privacy-notice`, limited, "POST", {
				preview: { slug: "sample", settings: { email_delivery: false } },
			})
		).json(),
	);
	expect(draft.live?.capabilities.delivery).toBe(true);
	expect(draft.live.long).toContain("[email provider and report recipients]");
	expect(JSON.stringify(draft)).not.toContain("Molted Email");
	expect(draft.proposal?.changed).toContain("email_delivery");
	expect(draft.proposal?.draft.capabilities.delivery).toBe(false);
	expect(JSON.stringify(draft).includes(id)).toBe(false);
	const preview = async (recipient: string) => {
		const file = join(home, "policy.json");
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				site: { slug: "sample" },
				privacy: { require_consent: true },
				email: { digest: true, recipients: [recipient] },
			}),
		);
		const output: string[] = [];
		const code = await run(
			["privacy", "notice", site, "--preview", file, "--json"],
			{
				env: { HOME: home, METRICS_URL: origin, METRICS_API_KEY: limited },
				out: (t) => output.push(t),
				err: () => {},
			},
		);
		expect(code).toBe(0);
		const value = output.join("\n");
		for (const hidden of [id, recipient, address])
			expect(value.includes(hidden)).toBe(false);
		return noticeSchema.parse(JSON.parse(value)).proposal?.changes;
	};
	expect(await preview(id)).not.toContain("Report recipients");
	expect(await preview(randomUUID())).toContain("Report recipients");
	expect((await email.recipients(site, "digest")).map((r) => r.id)).toEqual([
		id,
	]);
	const queued = await email.outbox.enqueue({
		siteId: site,
		kind: "digest",
		logicalKey: "weekly",
		subject: "Digest",
		text: "Summary",
		to: address,
	});
	expect((await patch(globalKey, { settings: { email: null } })).status).toBe(
		200,
	);
	await email.outbox.run();
	expect(await email.outbox.status(site, queued)).toBe("cancelled");
	expect(fake.sends.length).toBe(1);
});
it("refuses an inactive foreign mailbox without replacing or editing it", async () => {
	fake.controls.inactive = true;
	expect((await cli()).code).toBe(1);
	expect(fake.sends).toHaveLength(0);
	expect(fake.operations.creates).toBe(0);
	expect(fake.operations.changes).toBe(0);
});
it("replays the same setup receipt once and reports a failed attempt", async () => {
	const input = {
		site_id: site,
		run_id: randomUUID(),
		to: address,
		api_key: fake.apiKey,
	};
	const result = await email.setup(input);
	expect(result.state).toBe("accepted");
	expect(await email.setup(input)).toEqual(result);
	expect(fake.sends).toHaveLength(1);
	fake.controls.outcome = "blocked";
	expect((await email.setup({ ...input, run_id: randomUUID() })).state).toBe(
		"failed",
	);
	expect((await email.status()).last_failure_at).toBeTruthy();
});
it("keeps a second recipient separate and never switches the pinned mailbox", async () => {
	const first = await cli();
	const second = await cli("another@mail.example.edu");
	expect(second.code).toBe(0);
	expect(JSON.parse(second.text).recipient_id).not.toBe(
		JSON.parse(first.text).recipient_id,
	);
	fake.controls.noMailbox = true;
	expect((await cli()).code).toBe(1);
	expect(fake.operations.creates).toBe(0);
	expect(fake.sends).toHaveLength(2);
});
it("keeps the recipient local part intact, normalizes only the domain and reuses the receipt", async () => {
	const upper = await cli("Owner@MAIL.example.edu");
	expect(upper.code).toBe(0);
	expect(fake.sends[0]?.recipientEmail === "Owner@mail.example.edu").toBe(true);
	const lower = await cli("Owner@mail.example.edu");
	expect(JSON.parse(upper.text).recipient_id).toBe(
		JSON.parse(lower.text).recipient_id,
	);
	expect(states()).toHaveLength(1);
});
it("never repeats a mailbox creation after a lost response and stale list", async () => {
	fake.controls.noMailbox = true;
	fake.controls.loseCreation = true;
	expect((await cli()).code).toBe(1);
	fake.controls.noMailbox = true;
	expect((await cli()).code).toBe(1);
	expect(fake.operations.creates).toBe(1);
	fake.controls.noMailbox = false;
	expect((await cli()).code).toBe(0);
	expect(fake.operations.creates).toBe(1);
	expect(fake.sends).toHaveLength(1);
});
it("refuses a manage-only key and malformed or unauthorized provider credentials before sending", async () => {
	const input = {
		site_id: site,
		run_id: randomUUID(),
		to: address,
		api_key: fake.apiKey,
	};
	const setup = async (key: string, data: unknown) =>
		request("/v1/email/setup", key, "POST", data);
	expect((await setup(manage, input)).status).toBe(403);
	expect((await setup(globalKey, { ...input, api_key: "" })).status).toBe(400);
	expect(
		(await setup(globalKey, { ...input, to: "bad@example.com" })).status,
	).toBe(400);
	expect(
		await (await setup(globalKey, { ...input, api_key: randomUUID() })).json(),
	).toEqual({ state: "review", recipient_id: null });
	expect(fake.operations.signups).toBe(0);
	expect(fake.sends).toHaveLength(0);
	expect((await email.status()).state).toBe("unconfigured");
});
it("will not fall back to an account signup after the active key loses access", async () => {
	expect((await cli()).code).toBe(0);
	fake.controls.reply = { status: 403, body: { message: address } };
	expect((await cli(address, true)).code).toBe(1);
	expect(fake.operations.signups).toBe(0);
	expect(fake.sends).toHaveLength(1);
});

it("restricts preview and queue to all-site read and manage and requires explicit confirmation (#26)", async () => {
	const read = (
		await testKey(new PgKeyStore(scratch().pool), { scopes: ["read"] })
	).key;
	const submit = (key: string, body: unknown) =>
		request("/v1/email/digest", key, "POST", body);
	for (const key of [limited, manage, read]) {
		for (const body of [
			{ action: "preview" },
			{ action: "queue", confirm: true },
		]) {
			expect.soft((await submit(key, body)).status).toBe(403);
		}
	}
	for (const body of [
		{ action: "preview", confirm: true },
		{ action: "queue" },
		{ action: "queue", confirm: false },
	]) {
		expect.soft((await submit(globalKey, body)).status).toBe(400);
	}
	expect((await submit(globalKey, { action: "preview" })).status).toBe(200);
	expect(fake.sends).toHaveLength(0);
});

it("prints the exact approved digest and queues only on confirmation (#26)", async () => {
	const digest = async (...args: string[]) => {
		const output: string[] = [];
		const code = await run(["email", "digest", ...args], {
			env: { HOME: home, METRICS_URL: origin, METRICS_API_KEY: globalKey },
			out: (t) => output.push(t),
			err: (t) => output.push(t),
		});
		const text = output.join("\n");
		for (const value of [globalKey, fake.apiKey, address])
			expect(text.includes(value)).toBe(false);
		return { code, text };
	};
	const { recipient_id: id } = JSON.parse((await cli()).text);
	expect((await digest("--preview")).code).toBe(0);
	const grant = {
		recipients: [id],
		digest: true,
		digest_weekday: 3,
		digest_mode: "per_site",
	};
	expect(
		(
			await request(`/v1/sites/${site}`, globalKey, "PATCH", {
				settings: { email: grant },
			})
		).status,
	).toBe(200);
	expect((await digest()).code).toBe(2);
	expect((await digest("--preview", "--confirm")).code).toBe(2);
	const preview = await digest("--preview");
	expect(preview.code).toBe(0);
	expect(preview.text).toContain("quiet week");
	const result = JSON.parse((await digest("--preview", "--json")).text);
	expect(result.messages).toHaveLength(1);
	const [message] = result.messages;
	expect(message).toMatchObject({
		recipient_id: id,
		mode: "per_site",
		weekday: 3,
	});
	expect(preview.text).toContain(message.text);
	await email.outbox.run();
	expect(fake.sends).toHaveLength(1);
	expect((await digest("--confirm")).code).toBe(0);
	expect(fake.sends).toHaveLength(1);
	expect(JSON.parse((await digest("--confirm", "--json")).text)).toEqual({
		submitted: 0,
		existing: 1,
		messages: [],
	});
	await email.outbox.run();
	expect(fake.sends).toHaveLength(2);
	expect(fake.sends.at(-1)?.payload).toMatchObject({
		subject: message.subject,
		text: message.text,
		html: message.html,
	});
});
