import { randomBytes, randomUUID } from "node:crypto";
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type Server,
} from "node:http";
import type { Socket } from "node:net";
import {
	REVENUE_TYPES as CORE_TYPES,
	revenueEventSchema,
} from "@folkstats/core";
import { afterEach, describe, expect, it } from "vitest";
import {
	createClient,
	REVENUE_TYPES,
	type RevenueEventInput,
} from "./index.js";
import { toRevenueWire } from "./revenue.js";

/**
 * Revenue events in the Node SDK (#14). The server is a fake on a loopback
 * port. Nothing here leaves 127.0.0.1, and every key and site key is made at
 * run time. The mapping is held against the schema of the route in
 * `packages/core`, so the SDK and the route take the same shape.
 */

const apiKey = () =>
	[
		"mmk",
		randomBytes(6).toString("hex"),
		randomBytes(32).toString("base64url"),
	].join("_");
const SITE = `mm_${randomBytes(16).toString("hex")}`;

const servers: { close: () => void }[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) server.close();
});

interface Received {
	path: string | undefined;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

type Reply = { status: number; body?: string } | "hang";

async function fake(
	answer: (n: number) => Reply,
): Promise<{ url: string; received: Received[] }> {
	const received: Received[] = [];
	const sockets = new Set<Socket>();
	const server: Server = createHttpServer((req, res) => {
		const parts: Buffer[] = [];
		req.on("data", (part: Buffer) => parts.push(part));
		req.on("end", () => {
			received.push({
				path: req.url,
				headers: req.headers,
				body: JSON.parse(Buffer.concat(parts).toString()),
			});
			const reply = answer(received.length);
			if (reply === "hang") return;
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(reply.body ?? "");
		});
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	servers.push({
		close: () => {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	return { url: `http://127.0.0.1:${port}`, received };
}

const payment: RevenueEventInput = {
	provider: "stripe",
	providerObjectId: "in_1",
	type: "payment",
	occurredAt: new Date("2026-12-01T10:00:00.000Z"),
	amountMinor: 4900,
	currency: "USD",
	livemode: true,
};

const every: RevenueEventInput = {
	provider: "own_billing",
	providerObjectId: "re_1",
	type: "refund",
	paymentObjectId: "in_1",
	occurredAt: "2026-12-02T10:00:00+01:00",
	amountMinor: 100,
	amountWithTaxMinor: 119,
	currency: "EUR",
	settledAmountMinor: 92,
	settledCurrency: "USD",
	livemode: false,
	customerRef: "cus_1",
	subscriptionRef: "sub_1",
	productRef: "price_1",
	userId: "acct_1",
	visitorId: randomBytes(16).toString("hex"),
	sessionId: randomUUID(),
	site: `mm_${randomBytes(16).toString("hex")}`,
};

const ok = (body: unknown): Reply => ({
	status: 200,
	body: JSON.stringify(body),
});

describe("the revenue shape", () => {
	it("has the types of the route", () => {
		expect([...REVENUE_TYPES]).toEqual([...CORE_TYPES]);
	});

	it("maps every field of the route's schema, and nothing more", () => {
		const wire = toRevenueWire(every, SITE);
		expect(Object.keys(wire ?? {}).sort()).toEqual(
			Object.keys(revenueEventSchema.shape).sort(),
		);
		expect(revenueEventSchema.safeParse(wire).success).toBe(true);
	});

	it("sends what the route takes, for each type and the fewest fields", () => {
		for (const type of REVENUE_TYPES) {
			const event: RevenueEventInput = {
				...payment,
				type,
				...(type === "payment" || type === "renewal"
					? {}
					: { paymentObjectId: "in_0" }),
			};
			const parsed = revenueEventSchema.safeParse(toRevenueWire(event, SITE));
			expect(parsed.success, type).toBe(true);
		}
	});

	it("leaves a negative amount for the server to refuse, as the route would", () => {
		const wire = toRevenueWire({ ...payment, amountMinor: -1 }, SITE);
		expect(wire?.amount_minor).toBe(-1);
		expect(revenueEventSchema.safeParse(wire).success).toBe(false);
	});

	it("sends nothing for an amount that is not a whole number, which no retry could fix", () => {
		const bad: unknown[] = [
			49.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			BigInt(4900),
			"4900",
		];
		for (const value of bad) {
			const amount = toRevenueWire(
				{ ...payment, amountMinor: value as number },
				SITE,
			);
			expect(amount, String(value)).toBeNull();
			const settled = toRevenueWire(
				{
					...payment,
					settledAmountMinor: value as number,
					settledCurrency: "EUR",
				},
				SITE,
			);
			expect(settled, String(value)).toBeNull();
			const withTax = toRevenueWire(
				{ ...payment, amountWithTaxMinor: value as number },
				SITE,
			);
			expect(withTax, `with tax ${value}`).toBeNull();
		}
	});
});

describe("client.revenue", () => {
	it("posts one event to /v1/revenue with the key, and resolves with the outcome", async () => {
		const server = await fake(() => ok({ outcome: "stored" }));
		const key = apiKey();
		const client = createClient({ url: server.url, apiKey: key, site: SITE });
		expect(await client.revenue(payment)).toEqual({ outcome: "stored" });
		expect(server.received).toHaveLength(1);
		const [sent] = server.received;
		expect(sent?.path).toBe("/v1/revenue");
		expect(sent?.headers.authorization).toBe(`Bearer ${key}`);
		expect(sent?.body).toEqual({
			site: SITE,
			provider: "stripe",
			provider_object_id: "in_1",
			type: "payment",
			occurred_at: "2026-12-01T10:00:00.000Z",
			amount_minor: 4900,
			currency: "USD",
			livemode: true,
		});
		await client.shutdown();
	});

	it("passes on the attribution the server answered (#18)", async () => {
		const attribution = { state: "attributed", basis: "user" };
		const server = await fake((n) =>
			n === 1
				? ok({ outcome: "stored", attribution })
				: ok({ outcome: "duplicate", attribution: null }),
		);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.revenue(payment)).toEqual({
			outcome: "stored",
			attribution,
		});
		expect(await client.revenue(payment)).toEqual({
			outcome: "duplicate",
			attribution: null,
		});
		await client.shutdown();
	});

	it("passes on whether a refund's payment is known, and a duplicate", async () => {
		const server = await fake((n) =>
			n === 1
				? ok({ outcome: "stored", payment_known: false })
				: ok({ outcome: "duplicate", payment_known: true }),
		);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.revenue(every)).toEqual({
			outcome: "stored",
			paymentKnown: false,
		});
		expect(await client.revenue(every)).toEqual({
			outcome: "duplicate",
			paymentKnown: true,
		});
		expect(server.received[0]?.body.site).toBe(every.site);
		await client.revenue({ ...every, type: "refund_reversed" });
		expect(server.received[2]?.body.type).toBe("refund_reversed");
		await client.shutdown();
	});

	it("names a conflict, a refusal, a server error and an answer it cannot read", async () => {
		const replies: Reply[] = [
			{ status: 409, body: "{}" },
			{ status: 400, body: "{}" },
			{ status: 403, body: "{}" },
			{ status: 503, body: "{}" },
			ok({ outcome: "kept" }),
			{ status: 200, body: "not json" },
		];
		const server = await fake((n) => replies[n - 1] as Reply);
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		const results = [];
		for (let i = 0; i < replies.length; i++) {
			results.push(await client.revenue(payment));
		}
		expect(results).toEqual([
			{ outcome: "conflict", status: 409 },
			{ outcome: "refused", status: 400 },
			{ outcome: "refused", status: 403 },
			{ outcome: "server_error", status: 503 },
			{ outcome: "bad_answer" },
			{ outcome: "bad_answer" },
		]);
	});

	it("reports invalid_event for a BigInt amount or a body that cannot be written, and sends nothing", async () => {
		const server = await fake(() => ok({ outcome: "stored" }));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(
			await client.revenue({
				...payment,
				amountMinor: BigInt(4900) as unknown as number,
			}),
		).toEqual({ outcome: "invalid_event" });
		expect(
			await client.revenue({
				...payment,
				userId: { toJSON: () => BigInt(1) } as unknown as string,
			}),
		).toEqual({ outcome: "invalid_event" });
		expect(server.received).toEqual([]);
	});

	it("passes on updated, for a repeat that filled what the row lacked", async () => {
		const server = await fake(() => ok({ outcome: "updated" }));
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.revenue(payment)).toEqual({ outcome: "updated" });
	});

	it("times out, and never throws or rejects", async () => {
		const server = await fake(() => "hang");
		const client = createClient({
			url: server.url,
			apiKey: apiKey(),
			site: SITE,
			timeoutMs: 50,
		});
		expect(await client.revenue(payment)).toEqual({ outcome: "timeout" });
		expect(await client.revenue(null as unknown as RevenueEventInput)).toEqual({
			outcome: "invalid_event",
		});
		expect(
			await client.revenue({ ...payment, occurredAt: new Date(Number.NaN) }),
		).toEqual({ outcome: "invalid_event" });
	});

	it("sends nothing with options that are not usable", async () => {
		const client = createClient({
			url: "ftp://x",
			apiKey: apiKey(),
			site: SITE,
		});
		expect(await client.revenue(payment)).toEqual({
			outcome: "invalid_options",
		});
	});
});

describe("an answer that is not 2xx and whose body never ends", () => {
	/** Sends the status line and headers of `status`, then nothing more. */
	async function stall(status: number): Promise<string> {
		const sockets = new Set<Socket>();
		const server = createHttpServer((req, res) => {
			req.resume();
			req.on("end", () => {
				res.writeHead(status, { "content-type": "application/json" });
				res.write("{");
			});
		});
		server.on("connection", (socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		servers.push({
			close: () => {
				for (const socket of sockets) socket.destroy();
				server.close();
			},
		});
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		return `http://127.0.0.1:${port}`;
	}

	const incoming = {
		socket: { remoteAddress: "203.0.113.9" },
		headers: { "user-agent": "test" },
	} as unknown as IncomingMessage;

	it("is refused at once for an identify, as before the request code was shared, and never a timeout", async () => {
		const url = await stall(403);
		const client = createClient({
			url,
			apiKey: apiKey(),
			site: SITE,
			timeoutMs: 1000,
		});
		expect(await client.identify(incoming, "acct_1")).toEqual({
			outcome: "refused",
			status: 403,
		});
	});

	it("is a conflict at once for a revenue event", async () => {
		const url = await stall(409);
		const client = createClient({
			url,
			apiKey: apiKey(),
			site: SITE,
			timeoutMs: 1000,
		});
		expect(await client.revenue(payment)).toEqual({
			outcome: "conflict",
			status: 409,
		});
	});
});
