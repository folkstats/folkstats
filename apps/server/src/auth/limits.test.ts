import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTrustedProxies } from "../client-address.js";
import {
	captureLogger,
	fakeOwnerStore,
	requestFromPeer,
	testOptions,
} from "../test-helpers.js";

/**
 * The attempt limits through the app (#164). Each request comes from an
 * address the test plants, as the socket's peer or, behind a trusted proxy,
 * in X-Forwarded-For. A flood from one client must not keep another out,
 * and the install's cap still holds across clients.
 */

const password = () => `pw-${randomBytes(12).toString("hex")}`;
const token = () => randomBytes(24).toString("base64url");

async function boot(
	options: {
		trusted?: string[];
		install?: number;
		installDay?: number;
		perClientDay?: number;
		owners?: ReturnType<typeof fakeOwnerStore>;
	} = {},
) {
	const owners = options.owners ?? fakeOwnerStore();
	const { logger, lines } = captureLogger();
	const bootstrapToken = token();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners,
			logger,
			bootstrapToken,
			trustedProxies: createTrustedProxies(options.trusted ?? []),
			authLimits: {
				perClient: 3,
				install: options.install ?? 60,
				windowMs: 60_000,
				perClientDay: options.perClientDay ?? 240,
				installDay: options.installDay ?? 1_440,
				dayMs: 86_400_000,
				maxClients: 100,
			},
		}),
	);
	const post = (
		peer: string,
		path: string,
		body: unknown,
		headers: Record<string, string> = {},
	) =>
		requestFromPeer(app, peer, path, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	return { app, owners, lines, bootstrapToken, post };
}

describe("the attempt limit for each client", () => {
	it("keeps a flooding client out of the sign-in and lets the owner in from another address", async () => {
		const s = await boot();
		const owner = { email: "owner@example.test", password: password() };
		expect(
			(
				await s.post("198.51.100.9", "/v1/claim", {
					token: s.bootstrapToken,
					...owner,
				})
			).status,
		).toBe(204);
		const statuses: number[] = [];
		for (let i = 0; i < 6; i++) {
			const res = await s.post("203.0.113.66", "/v1/auth/sign-in", {
				email: owner.email,
				password: password(),
			});
			statuses.push(res.status);
		}
		expect(statuses).toEqual([401, 401, 401, 429, 429, 429]);
		// The flooding client is refused even with the right password.
		expect(
			(await s.post("203.0.113.66", "/v1/auth/sign-in", owner)).status,
		).toBe(429);
		// The owner, from another address, signs in.
		expect(
			(await s.post("198.51.100.10", "/v1/auth/sign-in", owner)).status,
		).toBe(200);
	});

	it("keeps a flooding client out of the claim and lets the owner claim from another address", async () => {
		const s = await boot();
		for (let i = 0; i < 3; i++) {
			const res = await s.post("203.0.113.66", "/v1/claim", {
				token: token(),
				email: "a@example.test",
				password: password(),
			});
			expect(res.status).toBe(401);
		}
		const body = {
			token: s.bootstrapToken,
			email: "owner@example.test",
			password: password(),
		};
		expect((await s.post("203.0.113.66", "/v1/claim", body)).status).toBe(429);
		expect((await s.post("198.51.100.10", "/v1/claim", body)).status).toBe(204);
	});

	it("holds the install to its cap across many addresses", async () => {
		const s = await boot({ install: 5 });
		const statuses: number[] = [];
		for (let i = 0; i < 8; i++) {
			const res = await s.post(`198.51.100.${i + 20}`, "/v1/auth/sign-in", {
				email: "a@example.test",
				password: password(),
			});
			statuses.push(res.status);
		}
		expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
	});

	it("knows a client behind a trusted proxy by the forwarded address, and an untrusted peer by its own", async () => {
		const s = await boot({ trusted: ["10.0.0.1"] });
		const sign = (peer: string, forwarded: string) =>
			s.post(
				peer,
				"/v1/auth/sign-in",
				{ email: "a@example.test", password: password() },
				{ "x-forwarded-for": forwarded },
			);
		for (let i = 0; i < 3; i++) await sign("10.0.0.1", "203.0.113.66");
		expect((await sign("10.0.0.1", "203.0.113.66")).status).toBe(429);
		expect((await sign("10.0.0.1", "203.0.113.67")).status).toBe(401);
		// An untrusted peer cannot pick another client's slot with the header.
		for (let i = 0; i < 3; i++) await sign("192.0.2.5", `198.51.100.${i}`);
		expect((await sign("192.0.2.5", "198.51.100.200")).status).toBe(429);
	});

	it("never writes the address or its hash into a log line or an answer", async () => {
		const s = await boot();
		const address = "203.0.113.177";
		let all = "";
		for (let i = 0; i < 5; i++) {
			const res = await s.post(address, "/v1/auth/sign-in", {
				email: "a@example.test",
				password: password(),
			});
			all += `${JSON.stringify([...res.headers])}${await res.text()}`;
		}
		all += s.lines.join("\n");
		expect(all).not.toContain(address);
		expect(all).not.toMatch(/[0-9a-f]{64}/);
	});
});

describe("the owner's way in while a stranger holds the day (#341)", () => {
	const owner = { email: "owner@example.test", password: password() };
	it("gives a successful sign-in back to both days, but keeps wrong attempts (#367)", async () => {
		const s = await boot({ perClientDay: 1, installDay: 2 });
		const peer = "192.0.2.1";
		await s.post(peer, "/v1/claim", { token: s.bootstrapToken, ...owner });
		const sign = async (address: string, correct: boolean) =>
			(
				await s.post(
					address,
					"/v1/auth/sign-in",
					correct ? owner : { ...owner, password: password() },
				)
			).status;
		expect(await sign(peer, true)).toBe(200);
		expect(await sign(peer, false)).toBe(401);
		expect(await sign(peer, true)).toBe(429);
		expect(await sign("192.0.2.2", true)).toBe(200);
		expect(await sign("192.0.2.3", false)).toBe(401);
		expect(await sign("192.0.2.4", true)).toBe(429);
	});

	it("keeps the day count if session creation fails (#367)", async () => {
		const s = await boot({ installDay: 1 });
		const peer = "192.0.2.1";
		await s.post(peer, "/v1/claim", { token: s.bootstrapToken, ...owner });
		s.owners.createSession = async () => {
			throw new Error("session store unavailable");
		};
		expect((await s.post(peer, "/v1/auth/sign-in", owner)).status).toBe(500);
		expect((await s.post(peer, "/v1/auth/sign-in", owner)).status).toBe(429);
	});

	/** A stranger from many addresses uses up the install's day cap. */
	async function lockOut(s: Awaited<ReturnType<typeof boot>>) {
		let refused = 0;
		for (let i = 0; i < 20 && refused === 0; i++) {
			const res = await s.post(`198.51.100.${i + 100}`, "/v1/auth/sign-in", {
				email: owner.email,
				password: password(),
			});
			if (res.status === 429) refused++;
		}
		expect(refused).toBe(1);
		// The owner is refused too, from a fresh address, with the right password.
		expect((await s.post("192.0.2.44", "/v1/auth/sign-in", owner)).status).toBe(
			429,
		);
	}

	it("keeps the owner's session working", async () => {
		const s = await boot({ installDay: 5 });
		await s.post("192.0.2.1", "/v1/claim", {
			token: s.bootstrapToken,
			...owner,
		});
		const signedIn = await s.post("192.0.2.1", "/v1/auth/sign-in", owner);
		expect(signedIn.status).toBe(200);
		const cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0];
		await lockOut(s);
		const session = await requestFromPeer(
			s.app,
			"192.0.2.1",
			"/v1/auth/session",
			{
				headers: { cookie: cookie as string },
			},
		);
		expect(session.status).toBe(200);
	});

	it("is lifted by a restart of the server, which forgets every count", async () => {
		const owners = fakeOwnerStore();
		const before = await boot({ installDay: 5, owners });
		await before.post("192.0.2.1", "/v1/claim", {
			token: before.bootstrapToken,
			...owner,
		});
		await lockOut(before);
		// The same database, a new process.
		const after = await boot({ installDay: 5, owners });
		expect(
			(await after.post("192.0.2.44", "/v1/auth/sign-in", owner)).status,
		).toBe(200);
	});
});

describe("one answer for every window (#341)", () => {
	it("answers a refusal of the day exactly as a refusal of the minute, in JSON and to a form", async () => {
		const answer = async (res: Response) => {
			const text = await res.text();
			return {
				status: res.status,
				location: res.headers.get("location"),
				body: text.replace(/"request_id":"[^"]*"/, ""),
			};
		};
		const attempt = { email: "a@example.test", password: password() };
		const form = new URLSearchParams(attempt).toString();
		const refused = async (
			s: Awaited<ReturnType<typeof boot>>,
			peer: string,
		) => [
			await answer(await s.post(peer, "/v1/auth/sign-in", attempt)),
			await answer(
				await requestFromPeer(s.app, peer, "/v1/auth/sign-in", {
					method: "POST",
					headers: {
						"content-type": "application/x-www-form-urlencoded",
						"sec-fetch-site": "same-origin",
					},
					body: form,
				}),
			),
		];
		// The minute. One client uses its 3.
		const minute = await boot();
		for (let i = 0; i < 3; i++)
			await minute.post("203.0.113.5", "/v1/auth/sign-in", attempt);
		// The day. Three clients use the install's 3.
		const day = await boot({ installDay: 3 });
		for (let i = 0; i < 3; i++)
			await day.post(`203.0.113.${i + 10}`, "/v1/auth/sign-in", attempt);
		const a = await refused(minute, "203.0.113.5");
		const b = await refused(day, "203.0.113.99");
		expect(a[0]?.status).toBe(429);
		expect(a[1]?.location).toBe("/sign-in?error=busy");
		expect(b).toEqual(a);
		expect(a[0]?.body).toContain("Too many attempts. Try again later.");
	});
});
