import { randomUUID } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { fakeMolted } from "../testing/fake-molted.js";
import { moltedSender } from "./molted.js";

it("refuses the default host and non-loopback origins under test", () => {
	const credentials = { apiKey: randomUUID(), mailboxId: randomUUID() };
	for (const baseUrl of [
		undefined,
		"https://example.invalid",
		"http://127.0.0.1.invalid",
		"http://127.0.0.1@example.invalid",
		"http://localhost",
		"http://[::2]",
		"file:///tmp",
		"http://user@127.0.0.1",
		"http://127.0.0.1/path",
	]) {
		expect(() => moltedSender({ ...credentials, baseUrl })).toThrow(
			"Invalid email origin",
		);
	}
	expect(() =>
		moltedSender({ ...credentials, baseUrl: "http://[::1]:8000" }),
	).not.toThrow();
});

it("only the Molted implementation names the HTTP client module", () => {
	const cwd = resolve(import.meta.dirname, "../../../..");
	const files = globSync("**/*.{ts,mts,cts,tsx,js,mjs,cjs,jsx}", {
		cwd,
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			"**/.next/**",
			"**/.git/**",
			"**/.turbo/**",
			"**/test-results/**",
			"**/playwright-report/**",
		],
	});
	const specifier = /["'`][^"'\n`]*\bmolted-client\b/i;
	expect(
		files.filter((file) =>
			specifier.test(readFileSync(resolve(cwd, file), "utf8")),
		),
	).toEqual(["apps/server/src/email/molted.ts"]);
});

const message = {
	to: "owner@example.test",
	subject: "Report",
	text: "A plain report",
	idempotencyKey: randomUUID(),
};

it("queues one plain message from the chosen mailbox and distinguishes a replay", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	const sender = moltedSender(fake);
	expect(await sender.send(message)).toBe("queued");
	expect(await sender.send(message)).toBe("duplicate");
	expect(fake.sends).toEqual([
		{
			humanize: false,
			recipientEmail: message.to,
			mailboxId: fake.mailboxId,
			dedupeKey: message.idempotencyKey,
			payload: { subject: message.subject, text: message.text },
		},
	]);
	expect(await sender.budget()).toEqual({
		hourly: 39,
		daily: 99,
		monthly: 2999,
		negativeSignals: 50,
	});
});

it("reports policy, approval and scheduling outcomes independently of HTTP 200", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	const sender = moltedSender(fake);
	for (const outcome of ["blocked", "pending_approval", "scheduled"] as const) {
		fake.controls.outcome = outcome;
		expect(
			await sender.send({ ...message, idempotencyKey: randomUUID() }),
		).toBe(outcome);
	}
	expect(fake.sends).toHaveLength(1);
});

it("rejects authentication and input errors without returning the provider body", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	const wrong = moltedSender({ ...fake, apiKey: randomUUID() });
	expect(await wrong.send(message)).toBe("rejected");
	expect(await wrong.budget()).toBeNull();
	const sender = moltedSender(fake);
	for (const idempotencyKey of [" ", "a".repeat(256)]) {
		expect(await sender.send({ ...message, idempotencyKey })).toBe("rejected");
	}
	fake.controls.refuseBudget = true;
	expect(await sender.budget()).toBeNull();
	expect(fake.sends).toHaveLength(0);
});

it("reports an unreachable server without leaking a transport error", async () => {
	const fake = await fakeMolted();
	await fake.close();
	const sender = moltedSender(fake);
	expect(await sender.send(message)).toBe("unavailable");
	expect(await sender.budget()).toBeNull();
});

it("times out without retrying when the accepted reply is lost", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	fake.controls.loseNextReply = true;
	const sender = moltedSender({ ...fake, timeoutMs: 500 });
	expect(await sender.send(message)).toBe("unavailable");
	expect(fake.sends).toHaveLength(1);
	expect(await sender.send(message)).toBe("duplicate");
});

it("reads all four remaining counts and refuses incomplete or uncertain budgets", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	const sender = moltedSender(fake);
	fake.controls.remaining = 0;
	expect(await sender.budget()).toEqual({
		hourly: 0,
		daily: 100,
		monthly: 3000,
		negativeSignals: 50,
	});
	for (const remaining of [null, -1, 0.5, "40", undefined]) {
		fake.controls.reply = {
			status: 200,
			body: {
				hourly: { remaining },
				daily: { remaining: 100 },
				monthly: { remaining: 3000 },
				negativeSignals: { remaining: 50 },
			},
		};
		expect(await sender.budget()).toBeNull();
	}
});

it("does not mistake transient failures or malformed replies for acceptance", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	const sender = moltedSender(fake);
	for (const reply of [
		{ status: 429, body: { error: "rate_limited", retryAfterSeconds: 1 } },
		{ status: 503, body: { error: "suppression_check_unavailable" } },
		{ status: 200, body: { status: "queued" } },
		{ status: 200, body: { status: "unknown", requestId: randomUUID() } },
		{ status: 200, body: null },
		{
			status: 200,
			body: { status: "blocked", reason: "duplicate", requestId: randomUUID() },
		},
		{
			status: 200,
			body: {
				status: "blocked",
				reason: "duplicate",
				duplicate: true,
				requestId: null,
			},
		},
	]) {
		fake.controls.reply = reply;
		expect(await sender.send(message)).toBe("unavailable");
	}
});

it("never follows a redirect with mail or credentials", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	fake.controls.reply = {
		status: 307,
		location: `${fake.baseUrl}/v1/agent/request-send`,
		body: {},
	};
	expect(await moltedSender(fake).send(message)).toBe("unavailable");
	expect(fake.sends).toHaveLength(0);
});

it("the fake returns the original request id and documented error shapes", async ({
	onTestFinished,
}) => {
	const fake = await fakeMolted();
	onTestFinished(fake.close);
	async function send(dedupeKey: string) {
		const res = await fetch(`${fake.baseUrl}/v1/agent/request-send`, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${fake.apiKey}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				dedupeKey,
				recipientEmail: message.to,
				mailboxId: fake.mailboxId,
				payload: { text: message.text, subject: message.subject },
			}),
		});
		return { status: res.status, body: await res.json() };
	}
	expect(await send(" ")).toEqual({
		status: 400,
		body: { error: "dedupe_key_required" },
	});
	const first = await send(message.idempotencyKey);
	expect(first).toMatchObject({
		status: 200,
		body: { status: "queued", requestId: expect.any(String) },
	});
	expect(await send(message.idempotencyKey)).toEqual({
		status: 200,
		body: {
			status: "blocked",
			reason: "duplicate",
			duplicate: true,
			requestId: (first.body as { requestId: string }).requestId,
		},
	});
	fake.controls.refuseBudget = true;
	const budget = await fetch(`${fake.baseUrl}/v1/agent/budget`, {
		redirect: "error",
		headers: { authorization: `Bearer ${fake.apiKey}` },
	});
	expect(budget.status).toBe(403);
	expect(await budget.json()).toMatchObject({
		error: "role_required",
		message: expect.any(String),
		how_to_fix: expect.any(String),
	});
});

it("requires a key and an explicit mailbox before making requests", () => {
	const baseUrl = "http://127.0.0.1";
	expect(() =>
		moltedSender({ baseUrl, mailboxId: " ", apiKey: randomUUID() }),
	).toThrow("Missing email credentials or mailbox");
	expect(() =>
		moltedSender({ baseUrl, mailboxId: randomUUID(), apiKey: "" }),
	).toThrow("Missing email credentials or mailbox");
});
