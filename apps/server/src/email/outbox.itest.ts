import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { MAIL_KINDS } from "@folkstats/core";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { PgJobStore } from "../jobs/pg-job-store.js";
import { createJobRunner } from "../jobs/runner.js";
import { emailJob } from "../jobs/schedules.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { captureLogger, testEncryptionKey } from "../test-helpers.js";
import { fakeMolted } from "../testing/fake-molted.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { moltedSender } from "./molted.js";
import { PgEmailOutbox } from "./outbox.js";
import type { EmailMessage } from "./sender.js";

const scratch = useScratchDatabase();
const box = createSecretBox(testEncryptionKey());
let first: string;
let second: string;
let fake: Awaited<ReturnType<typeof fakeMolted>>;
let outbox: PgEmailOutbox;
let at: Date;
let connectionId: string;
let allowed: boolean;
const attempts = vi.fn();
const clock = () => at;
const to = `${randomUUID()}@example.test`;
const caps = { sale: 1, digest: 2, silence: 2, test: 1 };
const mail = (
	siteId: string,
	kind: "sale" | "digest" | "silence" | "test",
	subject: string,
) => ({
	siteId,
	kind,
	logicalKey: subject,
	to,
	subject,
	text: "Private report",
});
function worker() {
	const sender = moltedSender({ ...fake, timeoutMs: 500 });
	const counted = {
		...sender,
		send: async (m: Parameters<typeof sender.send>[0]) => {
			attempts(m.idempotencyKey);
			return sender.send(m);
		},
	};
	return new PgEmailOutbox(
		scratch().pool,
		box,
		async (input) =>
			allowed && input.to === to
				? { sender: counted, caps, connectionId }
				: null,
		clock,
	);
}
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	async function make(slug: string) {
		return (
			await sites.create({
				name: slug,
				slug,
				hostnames: [`${slug}.test`],
				settings: {},
				timeZone: "Europe/Stockholm",
				baseCurrency: "USD",
			})
		).id;
	}
	first = await make("first");
	second = await make("second");
});
beforeEach(async () => {
	const { pool } = scratch();
	await pool.query("truncate email_outbox");
	attempts.mockClear();
	fake = await fakeMolted();
	at = new Date("2026-03-28T22:55:00Z");
	allowed = true;
	connectionId = randomUUID();
	outbox = worker();
});
afterEach(async () => fake.close());

it("persists one key before sending and backs off after a lost reply across restarts", async () => {
	fake.controls.loseNextReply = true;
	const message = mail(first, "sale", "sale");
	const key = await outbox.enqueue(message);
	expect(await outbox.status(first, key)).toBe("pending");
	expect(await outbox.status(second, key)).toBeNull();
	expect(await worker().enqueue(message)).toBe(key);
	await outbox.run();
	expect(await outbox.status(first, key)).toBe("retry");
	await worker().run();
	expect(await outbox.status(first, key)).toBe("retry");
	at = new Date(at.getTime() + 30000);
	await worker().run();
	expect(await outbox.status(first, key)).toBe("uncertain");
	expect(fake.sends.map((s) => s.dedupeKey)).toEqual([key]);
	expect(attempts.mock.calls).toEqual([[key], [key]]);
	expect(
		(await scratch().pool.query("select attempts,ciphertext from email_outbox"))
			.rows,
	).toEqual([{ attempts: 2, ciphertext: null }]);
});

it("caps each site and kind across competing workers and releases on the site's next day", async () => {
	await outbox.enqueue(mail(first, "sale", "one"));
	await outbox.enqueue(mail(first, "sale", "two"));
	await outbox.enqueue(mail(second, "sale", "one"));
	await outbox.enqueue(mail(first, "silence", "one"));
	await Promise.all([outbox.run(), worker().run()]);
	expect(fake.sends).toHaveLength(3);
	expect(await outbox.health()).toEqual([
		{ site_id: first, kind: "sale", state: "cap", daily_cap: 1, count: 1 },
	]);
	at = new Date("2026-03-28T23:01:00Z");
	await worker().run();
	expect(fake.sends).toHaveLength(4);
	expect(await outbox.health()).toEqual([]);
});

it("holds for refused and failed budget reads and for the last unit", async () => {
	const key = await outbox.enqueue(mail(first, "test", "test"));
	fake.controls.refuseBudget = true;
	await outbox.run();
	expect(await outbox.status(first, key)).toBe("budget_unavailable");
	fake.controls.refuseBudget = false;
	fake.controls.reply = { status: 503, body: {} };
	at = new Date(at.getTime() + 60000);
	await outbox.run();
	expect(await outbox.status(first, key)).toBe("budget_unavailable");
	fake.controls.remaining = 1;
	at = new Date(at.getTime() + 60000);
	await outbox.run();
	expect(await outbox.status(first, key)).toBe("budget_low");
	expect(fake.sends).toHaveLength(0);
});

it("prioritises alerts and rechecks the budget before the next send", async () => {
	const digest = await outbox.enqueue(mail(first, "digest", "digest"));
	await outbox.enqueue(mail(first, "silence", "alert"));
	fake.controls.remaining = 2;
	await outbox.run();
	expect(fake.sends.map((s) => s.payload.subject)).toEqual(["alert"]);
	expect(await outbox.status(first, digest)).toBe("budget_low");
});

it("runs through the scheduler without logging recipients or provider content", async () => {
	const { logger, lines } = captureLogger();
	await outbox.enqueue(mail(first, "test", "private subject"));
	const runner = createJobRunner({
		store: new PgJobStore(scratch().pool),
		jobs: [emailJob(outbox)],
		logger,
		now: clock,
	});
	expect(await runner.tick()).toBe(1);
	expect(fake.sends).toHaveLength(1);
	expect(lines.join(" ")).toContain("email_outbox");
	for (const value of [to, "private subject", fake.apiKey])
		expect(lines.join(" ").includes(value)).toBe(false);
});

it("cancels revoked recipients and refuses to replay into another account", async () => {
	const key = await outbox.enqueue(mail(first, "test", "test"));
	fake.controls.loseNextReply = true;
	await outbox.run();
	connectionId = randomUUID();
	at = new Date(at.getTime() + 60000);
	await outbox.run();
	expect(await outbox.status(first, key)).toBe("uncertain");
	expect(attempts).toHaveBeenCalledTimes(1);
	const revoked = await outbox.enqueue(mail(second, "test", "another"));
	allowed = false;
	await outbox.run();
	expect(await outbox.status(second, revoked)).toBe("cancelled");
	expect(fake.sends).toHaveLength(1);
});

it("stops retries after a long outage and exposes provider holds", async () => {
	const late = await outbox.enqueue(mail(first, "sale", "late"));
	fake.controls.loseNextReply = true;
	await outbox.run();
	at = new Date(at.getTime() + 86400000);
	fake.controls.outcome = "pending_approval";
	const pending = await outbox.enqueue(mail(first, "digest", "digest"));
	await outbox.run();
	expect(await outbox.status(first, late)).toBe("uncertain");
	expect(attempts).toHaveBeenCalledTimes(2);
	expect(await outbox.status(first, pending)).toBe("approval");
	fake.controls.outcome = "blocked";
	const blocked = await outbox.enqueue(mail(first, "test", "blocked"));
	await outbox.run();
	expect(await outbox.status(first, blocked)).toBe("failed");
});

it("deduplicates a combined digest by recipient and week and sends both parts", async () => {
	const input = {
		...mail(first, "digest", "week"),
		combinedSiteIds: [first, second],
		html: "<p>Report</p>",
	};
	const key = await outbox.enqueue(input);
	expect(
		await outbox.enqueue({
			...input,
			siteId: second,
			combinedSiteIds: [second, first],
		}),
	).toBe(key);
	await outbox.run();
	expect(fake.sends.map((s) => s.payload)).toEqual([
		{
			subject: "week",
			text: `${input.text}\n\nSent by Folkstats through Molted Email.`,
			html: `${input.html}\n<p>Sent by Folkstats through Molted Email.</p>`,
		},
	]);
	expect(await outbox.status(second, key)).toBe("accepted");
	expect(await outbox.enqueue(mail(second, "digest", "week"))).not.toBe(key);
});
it("requires every combined site grant and counts a combined digest in each cap", async () => {
	const sender = moltedSender(fake);
	const queue = new PgEmailOutbox(
		scratch().pool,
		box,
		async (input) =>
			input.siteId === second && !allowed
				? null
				: { sender, caps: { ...caps, digest: 1 }, connectionId },
		clock,
	);
	const input = {
		...mail(first, "digest", "week"),
		combinedSiteIds: [first, second],
	};
	allowed = false;
	const revoked = await queue.enqueue({ ...input, logicalKey: "revoked" });
	await queue.run();
	expect(await queue.status(first, revoked)).toBe("cancelled");
	allowed = true;
	await queue.enqueue(input);
	await queue.run();
	const key = await queue.enqueue(mail(second, "digest", "second"));
	await queue.run();
	expect(await queue.status(second, key)).toBe("cap");
	expect(fake.sends).toHaveLength(1);
});

it("checks recipient grants again after a slow budget read", async () => {
	const sender = moltedSender(fake);
	const queue = new PgEmailOutbox(
		scratch().pool,
		box,
		async () =>
			allowed
				? {
						sender: {
							...sender,
							budget: async () => {
								allowed = false;
								return sender.budget();
							},
						},
						caps,
						connectionId,
					}
				: null,
		clock,
	);
	const key = await queue.enqueue(mail(first, "test", "test"));
	await queue.run();
	expect(await queue.status(first, key)).toBe("cancelled");
	expect(fake.sends).toHaveLength(0);
});

it("stops a retry after the last allowed attempt even across a crash", async () => {
	const key = await outbox.enqueue(mail(first, "sale", "gone"));
	const current = await outbox.status(first, key);
	expect(current).toBe("pending");
	const db = scratch().pool;
	await db.query(
		"update email_outbox set state='sending',attempts=5,first_attempt_at=$1,reserved_at=$1,connection_hash=sha256(convert_to($2,'UTF8'))",
		[at, connectionId],
	);
	await worker().run();
	expect(await outbox.status(first, key)).toBe("uncertain");
	expect(fake.sends).toHaveLength(0);
});

it("refuses archived sites and tampered envelopes", async () => {
	const archived = await outbox.enqueue(mail(first, "test", "archived"));
	const damaged = await outbox.enqueue(mail(second, "test", "damaged"));
	const db = scratch().pool;
	await db.query("update sites set archived_at=now() where id=$1", [first]);
	try {
		await db.query(
			"update email_outbox set ciphertext='x'::bytea where idempotency_key=$1",
			[damaged],
		);
		await outbox.run();
		expect(await outbox.status(first, archived)).toBe("cancelled");
		expect(await outbox.status(second, damaged)).toBe("failed");
		expect(fake.sends).toHaveLength(0);
	} finally {
		await db.query("update sites set archived_at=null where id=$1", [first]);
	}
});

it("does not start two budget reads when the scheduler's lease overlaps", async () => {
	const sender = moltedSender(fake);
	function signal() {
		let resolve!: () => void;
		const promise = new Promise<void>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}
	const block = signal();
	const began = signal();
	const budget = vi.fn(async () => {
		began.resolve();
		await block.promise;
		return sender.budget();
	});
	const queue = new PgEmailOutbox(
		scratch().pool,
		box,
		async () => ({ sender: { ...sender, budget }, caps, connectionId }),
		clock,
	);
	await queue.enqueue(mail(first, "test", "test"));
	const running = queue.run();
	await began.promise;
	try {
		await outbox.run();
		expect(fake.sends).toHaveLength(0);
	} finally {
		block.resolve();
		await running;
	}
	expect(fake.sends).toHaveLength(1);
});

it.each(["before", "during", "after"] as const)(
	"pins the digest across a lost reply when a highlight expires %s the first submission (#452)",
	async (when) => {
		let stale = when === "before";
		const sent: EmailMessage[] = [];
		fake.controls.loseNextReply = true;
		const sender = moltedSender({ ...fake, timeoutMs: 500 });
		const runner = () =>
			new PgEmailOutbox(
				scratch().pool,
				box,
				async ({ siteId, guard }) => {
					return {
						connectionId,
						caps,
						omitHighlights: stale && siteId === second && guard !== undefined,
						sender: {
							budget: async () => {
								if (when === "during" && !sent.length) stale = true;
								return sender.budget();
							},
							send: async (message) => {
								sent.push(message);
								return sender.send(message);
							},
						},
					};
				},
				clock,
			);
		const key = await outbox.enqueue({
			...mail(first, "digest", "Week"),
			combinedSiteIds: [first, second],
			guards: { [second]: "guard" },
			text: "Highlight",
			html: "<p>Highlight</p>",
			baseDigest: { text: "Base", html: "<p>Base</p>" },
		});
		await runner().run();
		expect(await outbox.status(first, key)).toBe("retry");
		expect(sent[0]?.idempotencyKey).toBe(key);
		expect(sent[0]?.text).toContain(when === "after" ? "Highlight" : "Base");
		expect(sent[0]?.html).toContain(when === "after" ? "Highlight" : "Base");
		for (const part of [sent[0]?.text, sent[0]?.html])
			expect(
				part?.match(/Sent by Folkstats through Molted Email\./g),
			).toHaveLength(1);
		expect(JSON.stringify(sent)).not.toMatch(/baseDigest|guards/);
		// A crash or an ambiguous reply freezes what was claimed. A refreshed
		// grant cannot restore highlights to a base-only retry, or vice versa.
		stale = when === "after";
		at = new Date(at.getTime() + 30000);
		await runner().run();
		expect(await outbox.status(first, key)).toBe("uncertain");
		expect(fake.sends.map((s) => s.dedupeKey)).toEqual([key]);
		if (when === "after") {
			expect(sent).toHaveLength(1);
		} else {
			expect(sent).toEqual([sent[0], sent[0]]);
		}
	},
);

it.each(["recipient", "sender"] as const)(
	"never substitutes the base report for a revoked %s (#452)",
	async (what) => {
		let checked = false;
		const worker = new PgEmailOutbox(
			scratch().pool,
			box,
			async ({ siteId }) => {
				if (checked && siteId === second && what === "recipient") return null;
				const sender = moltedSender(fake);
				return {
					connectionId: checked && what === "sender" ? "another" : connectionId,
					caps,
					omitHighlights: true,
					sender: {
						...sender,
						budget: async () => {
							checked = true;
							return sender.budget();
						},
					},
				};
			},
			clock,
		);
		const key = await worker.enqueue({
			...mail(first, "digest", "Week"),
			combinedSiteIds: [first, second],
			guards: { [first]: "guard" },
			baseDigest: { text: "Base" },
		});
		await worker.run();
		expect(await outbox.status(first, key)).toBe("cancelled");
		expect(fake.sends).toHaveLength(0);
	},
);

it.each(MAIL_KINDS)(
	"appends one unlinked footer to each %s alternative (#39)",
	async (kind) => {
		const input = { ...mail(first, kind, "Body"), html: "<p>Report</p>" };
		await outbox.enqueue(input);
		await outbox.run();
		const footer = "Sent by Folkstats through Molted Email.";
		expect(fake.sends.map((s) => s.payload)).toEqual([
			{
				subject: "Body",
				text: `${input.text}\n\n${footer}`,
				html: `${input.html}\n<p>${footer}</p>`,
			},
		]);
	},
);
