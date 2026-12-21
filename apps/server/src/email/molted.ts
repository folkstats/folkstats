import { randomBytes } from "node:crypto";
import { z } from "@hono/zod-openapi";
import {
	type ClientOptions,
	moltedClient,
	ProviderRefusal,
	setupClient,
} from "./molted-client.js";
import type { EmailSender } from "./sender.js";

const count = z
	.object({ remaining: z.int().nonnegative() })
	.transform((value) => value.remaining);
const budget = z.object({
	hourly: count,
	daily: count,
	monthly: count,
	negativeSignals: count,
});
const requestId = z.string().trim().min(1);
const result = z.discriminatedUnion("status", [
	z.object({ status: z.enum(["queued", "scheduled"]), requestId }),
	z.object({ status: z.literal("pending_approval"), reason: z.string() }),
	z.object({
		status: z.literal("blocked"),
		reason: z.string(),
		duplicate: z.boolean().optional(),
		requestId: requestId.nullable(),
	}),
]);

export function moltedSender({
	mailboxId,
	...options
}: ClientOptions & { mailboxId: string }): EmailSender {
	if (!mailboxId?.trim() || !options.apiKey?.trim())
		throw new Error("Missing email credentials or mailbox");
	const request = moltedClient(options);
	return {
		async send({ to, subject, text, html, idempotencyKey }) {
			const reply = await request("/v1/agent/request-send", {
				mailboxId,
				recipientEmail: to,
				humanize: false,
				dedupeKey: idempotencyKey,
				payload: { subject, text, html },
			});
			if (!reply) return "unavailable";
			if (
				reply.status >= 400 &&
				reply.status < 500 &&
				reply.status !== 408 &&
				reply.status !== 429
			)
				return "rejected";
			const { data } = result.safeParse(reply.data);
			if (!data) return "unavailable";
			if (data.status === "blocked" && data.reason === "duplicate") {
				return data.duplicate && data.requestId ? "duplicate" : "unavailable";
			}
			return data.status;
		},
		async budget() {
			const reply = await request("/v1/agent/budget");
			return budget.safeParse(reply?.data).data ?? null;
		},
	};
}

export { ProviderRefusal };

const mailbox = z.object({
	id: requestId,
	status: z.string(),
	address: z.email(),
});
const setup = z.object({
	readyToSend: z.boolean(),
	steps: z.array(
		z.object({
			id: z.string(),
			status: z.string(),
			details: z.unknown().optional(),
		}),
	),
});
const auth = z.object({ tenantId: requestId, mailboxes: z.array(mailbox) });
const rawKey = z.object({ rawKey: z.string().min(1) });

/** Only consume structured fields. Never follow instructions, URLs or labels from a response. */
export function provisioning(baseUrl?: string) {
	const call = setupClient(baseUrl);
	return {
		async checkBudget(apiKey: string) {
			const status = budget.parse(await call("/v1/agent/budget", { apiKey }));
			if (Object.values(status).some((n) => n < 1)) throw new ProviderRefusal();
		},
		async register(email: string) {
			const { cookie } = z.object({ cookie: z.string() }).parse(
				await call("/api/auth/sign-up/email", {
					body: {
						name: "Metrics",
						email,
						password: randomBytes(32).toString("base64url"),
					},
				}),
			);
			return rawKey.parse(
				await call("/v1/me/keys", { cookie, body: { label: "Metrics setup" } }),
			).rawKey;
		},
		async takeover(apiKey: string) {
			z.object({ kind: z.literal("takeover"), url: z.null() }).parse(
				await call("/v1/agent/login-token", { apiKey, body: {} }),
			);
		},
		async access(apiKey: string, mailboxId?: string) {
			const info = setup.parse(
				await call("/v1/agent/setup", { apiKey, mailboxId }),
			);
			const credentials = auth.parse(
				info.steps.find(
					(step) => step.id === "credentials" && step.status === "done",
				)?.details,
			);
			return {
				...credentials,
				ready: info.readyToSend,
				plan: info.steps.some(
					(step) => step.id === "plan" && step.status === "done",
				),
			};
		},
		async create(apiKey: string, address: string, tenantId: string) {
			const created = mailbox.extend({ tenantId: requestId }).parse(
				await call("/v1/agent/mailboxes", {
					apiKey,
					body: { address, displayName: "Metrics" },
				}),
			);
			if (
				created.tenantId !== tenantId ||
				created.address !== address ||
				created.status !== "active"
			)
				throw new ProviderRefusal();
			return created.id;
		},
		async restrict(apiKey: string, mailboxId: string) {
			return rawKey.parse(
				await call("/v1/agent/keys", {
					apiKey,
					body: {
						label: "Metrics sender",
						mailboxScopes: [{ mailboxId, permissions: ["read", "send"] }],
					},
				}),
			).rawKey;
		},
	};
}
