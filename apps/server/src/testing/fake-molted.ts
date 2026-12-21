import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

interface Send {
	recipientEmail: string;
	humanize?: boolean;
	dedupeKey: string;
	mailboxId: string;
	payload: { subject: string; text: string; html?: string };
}

interface Controls {
	activated: boolean;
	noMailbox: boolean;
	inactive: boolean;
	loseCreation?: boolean;
	tenantId: string;

	outcome: "queued" | "scheduled" | "pending_approval" | "blocked";
	remaining: number;
	refuseBudget: boolean;
	loseNextReply: boolean;
	/** One transport or protocol fault, independent of policy. */
	reply?: { status: number; location?: string; body: unknown };
}

/** Loopback subset of docs/molted-api-notes.md. Keep its assumptions there. */
export async function fakeMolted(apiKey: string = randomUUID()) {
	const mailboxId = randomUUID();
	const sends: Send[] = [];
	const requests = new Map<string, string>();
	const operations = {
		signups: 0,
		takeovers: 0,
		mints: 0,
		creates: 0,
		changes: 0,
	};
	const cookie = randomUUID();
	const restricted = randomUUID();
	let address = "existing@agent.molted.email";
	let signedUp = false;
	const controls: Controls = {
		activated: true,
		noMailbox: false,
		inactive: false,
		tenantId: randomUUID(),

		remaining: 40,
		refuseBudget: false,
		loseNextReply: false,
		outcome: "queued",
	};
	const server = createServer(async (req, res) => {
		function answer(status: number, body: unknown) {
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		}
		if (req.url === "/api/auth/sign-up/email" && req.method === "POST") {
			operations.signups++;
			signedUp = true;
			controls.activated = false;
			res.setHeader("set-cookie", `session=${cookie}; HttpOnly`);
			return answer(200, {});
		}
		if (
			req.url === "/v1/me/keys" &&
			req.method === "POST" &&
			req.headers.cookie === `session=${cookie}` &&
			signedUp
		)
			return answer(201, { rawKey: apiKey });
		const admin = req.headers.authorization === `Bearer ${apiKey}`;
		if (!admin && req.headers.authorization !== `Bearer ${restricted}`)
			return answer(401, { error: "unauthorized" });
		if (controls.reply) {
			const { status, body, location } = controls.reply;
			delete controls.reply;
			if (location) res.setHeader("location", location);
			if (status === 429) res.setHeader("retry-after", "1");
			return answer(status, body);
		}
		if (req.url?.startsWith("/v1/agent/setup") && req.method === "GET") {
			const only = new URL(req.url, "http://127.0.0.1").searchParams.get(
				"mailboxId",
			);
			if (only && only !== mailboxId)
				return answer(403, { error: "mailbox_scope_denied" });
			return answer(200, {
				readyToSend: controls.activated && !controls.noMailbox,
				steps: [
					{
						id: "credentials",
						status: "done",
						details: {
							tenantId: controls.tenantId,
							mailboxes: controls.noMailbox
								? []
								: [
										{
											id: mailboxId,
											address,
											status: controls.inactive ? "inactive" : "active",
										},
									],
						},
					},
					{ id: "plan", status: controls.activated ? "done" : "blocked" },
				],
			});
		}
		if (
			req.url === "/v1/agent/login-token" &&
			req.method === "POST" &&
			admin &&
			signedUp
		) {
			operations.takeovers++;
			return answer(200, {
				kind: "takeover",
				url: null,
				expiresAt: new Date(Date.now() + 86400000).toISOString(),
				alreadySent: operations.takeovers > 1,
			});
		}
		if (req.url === "/v1/agent/keys" && req.method === "POST" && admin) {
			let raw = "";
			for await (const part of req) raw += part;
			const body = JSON.parse(raw);
			if (
				JSON.stringify(body.mailboxScopes) !==
				JSON.stringify([{ mailboxId, permissions: ["read", "send"] }])
			)
				return answer(403, { error: "insufficient_scope" });
			operations.mints++;
			return answer(201, { rawKey: restricted });
		}
		if (req.url === "/v1/agent/mailboxes" && req.method === "POST" && admin) {
			operations.creates++;
			let raw = "";
			for await (const part of req) raw += part;
			const input = JSON.parse(raw);
			if (!controls.noMailbox) return answer(409, { error: "conflict" });
			controls.noMailbox = false;
			address = input.address;
			if (controls.loseCreation) {
				controls.loseCreation = false;
				res.destroy();
				return;
			}
			return answer(201, {
				id: mailboxId,
				address,
				status: controls.inactive ? "inactive" : "active",
				tenantId: controls.tenantId,
			});
		}
		if (req.url?.startsWith("/v1/agent/mailboxes/") && req.method !== "GET")
			operations.changes++;
		if (req.method === "GET" && req.url === "/v1/agent/budget") {
			if (controls.refuseBudget)
				return answer(403, {
					error: "role_required",
					message: "Insufficient role",
					how_to_fix: "Ask an owner.",
				});
			const quota = (limit: number) => ({
				used: sends.length,
				limit,
				remaining: Math.max(0, limit - sends.length),
			});
			return answer(200, {
				tenantId: "test",
				monthly: quota(3000),
				daily: quota(100),
				hourly: {
					used: 40 - controls.remaining,
					limit: 40,
					remaining: controls.remaining,
				},
				negativeSignals: { count: 0, budget: 50, remaining: 50 },
				inbound: null,
				timestamp: new Date().toISOString(),
			});
		}
		if (req.method !== "POST" || req.url !== "/v1/agent/request-send")
			return answer(404, { error: "not_found" });
		let message: Send;
		try {
			let body = "";
			req.setEncoding("utf8");
			for await (const part of req) body += part;
			message = JSON.parse(body);
		} catch {
			return answer(400, { error: "validation_error" });
		}
		if (typeof message?.dedupeKey !== "string" || !message.dedupeKey.trim())
			return answer(400, { error: "dedupe_key_required" });
		if (
			message.dedupeKey.length > 255 ||
			!message.recipientEmail ||
			!req.headers["content-type"]?.startsWith("application/json")
		)
			return answer(400, { error: "validation_error" });
		if (message.mailboxId !== mailboxId)
			return answer(403, { error: "mailbox_scope_denied" });
		const original = requests.get(message.dedupeKey);
		if (original)
			return answer(200, {
				status: "blocked",
				reason: "duplicate",
				duplicate: true,
				requestId: original,
			});
		const requestId = randomUUID();
		requests.set(message.dedupeKey, requestId);
		const status = controls.outcome;
		if (status === "pending_approval")
			return answer(200, {
				requestId,
				status,
				reason: "autonomy_level",
				message: "Approval needed.",
			});
		if (status === "blocked" || controls.remaining === 0) {
			const reason = controls.remaining === 0 ? "rate_limited" : "cooldown";
			return answer(200, {
				requestId,
				status: "blocked",
				reason,
				policyTrace: { decision: { allow: false, reason }, auditEvents: [] },
			});
		}
		sends.push(message);
		controls.remaining--;
		if (controls.loseNextReply) {
			controls.loseNextReply = false;
			return;
		}
		return answer(200, {
			requestId,
			status,
			scheduledAt:
				status === "scheduled"
					? new Date(Date.now() + 3600000).toISOString()
					: undefined,
			policyTrace: { decision: { allow: true }, auditEvents: [] },
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return {
		apiKey,
		mailboxId,
		baseUrl: `http://127.0.0.1:${port}`,
		sends,
		operations,
		controls,
		async close() {
			if (!server.listening) return;
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
		},
	};
}
