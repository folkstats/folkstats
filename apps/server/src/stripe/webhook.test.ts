import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import type { DropSink } from "../drops.js";
import type { RevenueStore } from "../store/revenue-store.js";
import { sealStripeSecret } from "../store/stripe-secret-store.js";
import {
	captureLogger,
	fakeRevenueStore,
	fakeSiteStore,
	fakeStripeSecretStore,
	testEncryptionKey,
	testOptions,
} from "../test-helpers.js";
import {
	type FakeEventInput,
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";
import type { StripeEvent, StripeHandlers } from "./handlers.js";
import { STRIPE_MAX_BODIES_IN_FLIGHT } from "./webhook.js";

/**
 * `POST /v1/integrations/stripe/{site}` (#29) without a database. A request
 * that is not signed with the site's secret, in time, as a snapshot event of
 * the pinned major version and in the secret's mode, gets the same 400, is
 * counted by its reason and reaches no handler. Replays and events out of
 * order on Postgres are in `stripe-webhook.itest.ts`.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const MIB = 1024 * 1024;

/** A handler table that exists only in this test. #36 writes the real one. */
function testHandlers(seen: StripeEvent[]): StripeHandlers {
	return {
		"fake.payment": (event) => {
			seen.push(event);
			const object = event.object as { id: string; amount: number };
			return {
				kind: "rows",
				rows: [
					{
						providerObjectId: object.id,
						type: "payment",
						paymentObjectId: null,
						occurredAt: new Date(event.created * 1000),
						amountMinor: object.amount,
						currency: "USD",
						settledAmountMinor: null,
						settledCurrency: null,
						customerRef: null,
						subscriptionRef: null,
						productRef: null,
						userId: null,
					},
				],
			};
		},
	};
}

async function setup(options: { revenue?: RevenueStore } = {}) {
	const sites = fakeSiteStore("extended");
	const secrets = fakeStripeSecretStore();
	const revenue = fakeRevenueStore();
	const encryptionKey = testEncryptionKey();
	const box = createSecretBox(encryptionKey);
	const noted: { siteId: string | null; reason: DropReason }[] = [];
	const drops: DropSink = {
		note: (siteId, reason) => noted.push({ siteId, reason }),
	};
	const seen: StripeEvent[] = [];
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	const old = await sites.create({
		...base,
		slug: "old",
		name: "Old",
		hostnames: ["old.test"],
	});
	await sites.update(old.id, { archived: true });
	const testSecret = newSigningSecret();
	const liveSecret = newSigningSecret();
	const bSecret = newSigningSecret();
	const oldSecret = newSigningSecret();
	await secrets.put(
		a.id,
		false,
		sealStripeSecret(box, a.id, false, testSecret),
		NOW,
	);
	await secrets.put(
		a.id,
		true,
		sealStripeSecret(box, a.id, true, liveSecret),
		NOW,
	);
	await secrets.put(
		b.id,
		false,
		sealStripeSecret(box, b.id, false, bSecret),
		NOW,
	);
	await secrets.put(
		old.id,
		false,
		sealStripeSecret(box, old.id, false, oldSecret),
		NOW,
	);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			logger,
			encryptionKey,
			revenue: options.revenue ?? revenue,
			drops,
			stripeSecrets: secrets,
			stripeHandlers: testHandlers(seen),
			now: () => NOW,
		}),
	);
	const post = (
		siteId: string,
		body: string | Uint8Array,
		header: string | null,
		headers: Record<string, string> = {},
	) => {
		const path = `/v1/integrations/stripe/${siteId}`;
		return app.request(
			path,
			{
				method: "POST",
				headers: {
					host: "127.0.0.1",
					"content-type": "application/json; charset=utf-8",
					...(header === null ? {} : { "stripe-signature": header }),
					...headers,
				},
				body: typeof body === "string" ? body : Buffer.from(body),
			},
			{
				incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
				outgoing: {},
			},
		);
	};
	/** A signed delivery of an event, as Stripe makes it. */
	const send = (
		siteId: string,
		input: FakeEventInput,
		secret: string,
		at: Date = NOW,
	) => {
		const body = serializeEvent(fakeEvent(input));
		return post(siteId, body, signatureHeader(body, [secret], { at }));
	};
	return {
		app,
		sites,
		secrets,
		revenue,
		noted,
		seen,
		lines,
		a,
		b,
		old,
		testSecret,
		liveSecret,
		bSecret,
		oldSecret,
		post,
		send,
		box,
	};
}

const payment = (id = "in_1", amount = 1200): FakeEventInput => ({
	type: "fake.payment",
	object: { id, amount },
});

async function expectRefused(res: Response) {
	expect(res.status).toBe(400);
	const body = (await res.json()) as {
		error: { code: string; message: string };
	};
	expect(body.error.code).toBe("bad_request");
	expect(body.error.message).toBe("The request could not be read.");
}

describe("the Stripe webhook (#29)", () => {
	it("answers a signed event of a type no handler takes with 200 ignored, and needs no session or key", async () => {
		const t = await setup();
		const res = await t.send(
			t.a.id,
			{ type: "customer.created", object: { id: "cus_1" } },
			t.testSecret,
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: "ignored" });
		// Answered 200, so Stripe never sends it again. Counted, so a person can see it.
		expect(t.noted).toEqual([{ siteId: t.a.id, reason: "stripe_ignored" }]);
		expect(t.revenue.rows).toEqual([]);
	});

	it("hands a signed event to its handler and writes the rows for the site, the provider and the event's mode", async () => {
		const t = await setup();
		const res = await t.send(t.a.id, payment(), t.testSecret);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: "recorded" });
		expect(t.seen).toHaveLength(1);
		expect(t.revenue.rows).toHaveLength(1);
		expect(t.revenue.rows[0]).toMatchObject({
			siteId: t.a.id,
			provider: "stripe",
			providerObjectId: "in_1",
			livemode: false,
			amountMinor: 1200,
			receivedAt: NOW,
		});
	});

	it("refuses a wrong secret, counts it and reaches no handler", async () => {
		const t = await setup();
		await expectRefused(await t.send(t.a.id, payment(), newSigningSecret()));
		expect(t.noted).toEqual([
			{ siteId: t.a.id, reason: "stripe_bad_signature" },
		]);
		expect(t.seen).toEqual([]);
		expect(t.revenue.rows).toEqual([]);
	});

	it("refuses a missing or malformed header", async () => {
		const t = await setup();
		const body = serializeEvent(fakeEvent(payment()));
		await expectRefused(await t.post(t.a.id, body, null));
		await expectRefused(await t.post(t.a.id, body, "t=1"));
		expect(t.noted.map((n) => n.reason)).toEqual([
			"stripe_bad_header",
			"stripe_bad_header",
		]);
		expect(t.seen).toEqual([]);
	});

	it("refuses an old signature, a replay of a captured delivery, and one from the future", async () => {
		const t = await setup();
		await expectRefused(
			await t.send(
				t.a.id,
				payment(),
				t.testSecret,
				new Date(NOW.getTime() - 301_000),
			),
		);
		await expectRefused(
			await t.send(
				t.a.id,
				payment(),
				t.testSecret,
				new Date(NOW.getTime() + 301_000),
			),
		);
		expect(t.noted.map((n) => n.reason)).toEqual([
			"stripe_expired",
			"stripe_expired",
		]);
		expect(t.seen).toEqual([]);
	});

	it("checks the raw body, so the same JSON in other bytes is refused", async () => {
		const t = await setup();
		const body = serializeEvent(fakeEvent(payment()));
		const header = signatureHeader(body, [t.testSecret], { at: NOW });
		await expectRefused(
			await t.post(t.a.id, JSON.stringify(JSON.parse(body)), header),
		);
		const tampered = body.replace("1200", "120000");
		await expectRefused(await t.post(t.a.id, tampered, header));
		expect(t.noted.map((n) => n.reason)).toEqual([
			"stripe_bad_signature",
			"stripe_bad_signature",
		]);
		// The bytes as signed pass.
		expect((await t.post(t.a.id, body, header)).status).toBe(200);
	});

	it("never lets a secret of one site accept an event for another", async () => {
		const t = await setup();
		await expectRefused(await t.send(t.b.id, payment(), t.testSecret));
		expect(t.noted).toEqual([
			{ siteId: t.b.id, reason: "stripe_bad_signature" },
		]);
		expect(await t.revenue.list(t.b.id, { livemode: false })).toEqual([]);
		// A sealed secret copied to another site's row does not open there.
		const [stored] = await t.secrets.list(t.a.id);
		if (stored === undefined) throw new Error("No secret was stored.");
		await t.secrets.put(t.b.id, false, stored.sealed, NOW);
		await expectRefused(await t.send(t.b.id, payment(), t.testSecret));
		expect(t.noted.at(-1)).toEqual({
			siteId: t.b.id,
			reason: "stripe_no_secret",
		});
		expect(t.seen).toEqual([]);
	});

	it("refuses a site with no secret, an unknown site, a path that is not an id and an archived site", async () => {
		const t = await setup();
		const c = await t.sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
			slug: "c",
			name: "C",
			hostnames: ["c.test"],
		});
		await expectRefused(await t.send(c.id, payment(), t.testSecret));
		await expectRefused(
			await t.send(
				"00000000-0000-4000-8000-000000000009",
				payment(),
				t.testSecret,
			),
		);
		await expectRefused(await t.send("not-a-site", payment(), t.testSecret));
		await expectRefused(await t.send(t.old.id, payment(), t.oldSecret));
		expect(t.noted).toEqual([
			{ siteId: c.id, reason: "stripe_no_secret" },
			{ siteId: null, reason: "stripe_unknown_site" },
			{ siteId: null, reason: "stripe_unknown_site" },
			{ siteId: t.old.id, reason: "stripe_archived_site" },
		]);
		expect(t.seen).toEqual([]);
	});

	it("refuses an event whose mode is not the mode of the secret that matched", async () => {
		const t = await setup();
		await expectRefused(
			await t.send(t.a.id, { ...payment(), livemode: true }, t.testSecret),
		);
		await expectRefused(
			await t.send(t.a.id, { ...payment(), livemode: false }, t.liveSecret),
		);
		expect(t.noted.map((n) => n.reason)).toEqual([
			"stripe_mode_mismatch",
			"stripe_mode_mismatch",
		]);
		expect(t.seen).toEqual([]);
		const live = await t.send(
			t.a.id,
			{ ...payment("in_live"), livemode: true },
			t.liveSecret,
		);
		expect(live.status).toBe(200);
		expect(
			t.revenue.rows.map((row) => [row.providerObjectId, row.livemode]),
		).toEqual([["in_live", true]]);
	});

	it("takes any version of the pinned major release and refuses every other", async () => {
		const t = await setup();
		for (const apiVersion of [
			"2025-03-31.basil",
			"2027-04-28.fig",
			"2026-11-18",
			null,
		]) {
			await expectRefused(
				await t.send(t.a.id, { ...payment(), apiVersion }, t.testSecret),
			);
		}
		expect(t.noted.map((n) => n.reason)).toEqual(
			Array(4).fill("stripe_unsupported"),
		);
		expect(t.seen).toEqual([]);
		const later = await t.send(
			t.a.id,
			{ ...payment(), apiVersion: "2027-01-27.endive" },
			t.testSecret,
		);
		expect(later.status).toBe(200);
	});

	it("refuses a thin event", async () => {
		const t = await setup();
		const thin = JSON.stringify({
			id: "evt_thin",
			object: "v2.core.event",
			type: "v1.invoice.paid",
			livemode: false,
			created: "2026-12-10T12:00:00.000Z",
			related_object: { id: "in_1", type: "invoice" },
		});
		await expectRefused(
			await t.post(
				t.a.id,
				thin,
				signatureHeader(thin, [t.testSecret], { at: NOW }),
			),
		);
		expect(t.noted.map((n) => n.reason)).toEqual(["stripe_unsupported"]);
	});

	it("refuses a signed body that is not an event", async () => {
		const t = await setup();
		const event = fakeEvent(payment()) as unknown as Record<string, unknown>;
		const { livemode: _, ...noMode } = event;
		for (const body of [
			"not json",
			"[]",
			"null",
			JSON.stringify(noMode),
			JSON.stringify({ ...event, data: { object: "text" } }),
			JSON.stringify({ ...event, type: "" }),
		]) {
			await expectRefused(
				await t.post(
					t.a.id,
					body,
					signatureHeader(body, [t.testSecret], { at: NOW }),
				),
			);
		}
		const invalid = new Uint8Array([0x7b, 0xff, 0x7d]);
		await expectRefused(
			await t.post(
				t.a.id,
				invalid,
				signatureHeader(invalid, [t.testSecret], { at: NOW }),
			),
		);
		expect(t.noted.map((n) => n.reason)).toEqual(
			Array(7).fill("stripe_not_event"),
		);
		expect(t.seen).toEqual([]);
	});

	it("reads at most 1 MiB, also past the cap of the other /v1 routes, and counts what it refuses", async () => {
		const t = await setup();
		const event = fakeEvent({
			...payment(),
			object: { id: "in_big", amount: 1, pad: "x".repeat(MIB) },
		});
		const body = serializeEvent(event);
		expect(body.length).toBeGreaterThan(MIB);
		await expectRefused(
			await t.post(
				t.a.id,
				body,
				signatureHeader(body, [t.testSecret], { at: NOW }),
			),
		);
		const huge = "x".repeat(3 * MIB);
		await expectRefused(
			await t.post(
				t.a.id,
				huge,
				signatureHeader(huge, [t.testSecret], { at: NOW }),
			),
		);
		// The body is read before the site is looked up, so these are the install's.
		expect(t.noted).toEqual([
			{ siteId: null, reason: "stripe_too_large" },
			{ siteId: null, reason: "stripe_too_large" },
		]);
		// Just under the cap is read.
		const fits = serializeEvent(
			fakeEvent({
				...payment(),
				object: { id: "in_fits", amount: 1, pad: "" },
			}),
		);
		const padded = fits.replace(
			'"pad": ""',
			`"pad": "${"y".repeat(MIB - fits.length - 1)}"`,
		);
		expect(Buffer.byteLength(padded)).toBeLessThanOrEqual(MIB);
		const ok = await t.post(
			t.a.id,
			padded,
			signatureHeader(padded, [t.testSecret], { at: NOW }),
		);
		expect(ok.status).toBe(200);
	});

	it("refuses a content type that is not read", async () => {
		const t = await setup();
		const body = serializeEvent(fakeEvent(payment()));
		await expectRefused(
			await t.post(
				t.a.id,
				body,
				signatureHeader(body, [t.testSecret], { at: NOW }),
				{
					"content-type": "application/x-www-form-urlencoded",
				},
			),
		);
		expect(t.noted).toEqual([{ siteId: null, reason: "stripe_unreadable" }]);
	});

	it("holds at most STRIPE_MAX_BODIES_IN_FLIGHT bodies, answers the next 429 before reading anything, and takes requests again once one is done", async () => {
		const t = await setup();
		const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
		const stalled = (siteId: string) => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					streams.push(controller);
					controller.enqueue(new TextEncoder().encode("{"));
				},
			});
			const path = `/v1/integrations/stripe/${siteId}`;
			return t.app.request(
				path,
				{
					method: "POST",
					headers: {
						host: "127.0.0.1",
						"content-type": "application/json",
						"stripe-signature": "t=1",
					},
					body,
					duplex: "half",
				} as RequestInit,
				{
					incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
					outgoing: {},
				},
			);
		};
		const held = Array.from({ length: STRIPE_MAX_BODIES_IN_FLIGHT }, () =>
			stalled(t.a.id),
		);
		await new Promise((done) => setTimeout(done, 20));
		expect(streams).toHaveLength(STRIPE_MAX_BODIES_IN_FLIGHT);
		const busy = await t.send(t.a.id, payment(), t.testSecret);
		expect(busy.status).toBe(429);
		const answer = (await busy.json()) as { error: { code: string } };
		expect(answer.error.code).toBe("rate_limited");
		// Decided before the site is known, so it is counted for the install.
		expect(t.noted).toEqual([{ siteId: null, reason: "stripe_busy" }]);
		expect(t.seen).toEqual([]);
		// One body ends. Its request is refused, and a slot is free again.
		streams[0]?.close();
		await expectRefused(await (held[0] as Promise<Response>));
		const next = await t.send(t.a.id, payment(), t.testSecret);
		expect(next.status).toBe(200);
		for (const controller of streams.slice(1)) controller.close();
		for (const pending of held.slice(1)) await expectRefused(await pending);
		const after = await t.send(t.a.id, payment("in_after"), t.testSecret);
		expect(after.status).toBe(200);
	});

	it("answers a replay 200 and writes the row once", async () => {
		const t = await setup();
		const event = fakeEvent(payment());
		const body = serializeEvent(event);
		for (const at of [NOW, new Date(NOW.getTime() + 60_000)]) {
			const res = await t.post(
				t.a.id,
				body,
				signatureHeader(body, [t.testSecret], { at }),
			);
			expect(res.status).toBe(200);
		}
		expect(t.revenue.rows).toHaveLength(1);
		expect(t.noted).toEqual([]);
	});

	it("answers a row that contradicts the stored one with 200, counts it and keeps the stored row", async () => {
		const t = await setup();
		expect(
			(await t.send(t.a.id, payment("in_1", 1200), t.testSecret)).status,
		).toBe(200);
		const res = await t.send(t.a.id, payment("in_1", 999), t.testSecret);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ result: "conflict" });
		expect(t.noted).toEqual([{ siteId: t.a.id, reason: "stripe_conflict" }]);
		expect(t.revenue.rows.map((row) => row.amountMinor)).toEqual([1200]);
	});

	it("answers 500 when the row cannot be written, so Stripe retries", async () => {
		const failing: RevenueStore = {
			record: () => Promise.reject(new Error("down")),
			list: async () => [],
			findSubscriptionPayment: async () => null,
			countHeld: async () => [],
			dropHeld: async () => 0,
			paymentTarget: async (key) => key.paymentObjectId,
			linkPayment: async () => 0,
			paymentStored: async () => false,
		};
		const t = await setup({ revenue: failing });
		const res = await t.send(t.a.id, payment(), t.testSecret);
		expect(res.status).toBe(500);
	});

	it("never runs a handler from the table's prototype", async () => {
		const t = await setup();
		for (const type of [
			"constructor",
			"toString",
			"__proto__",
			"hasOwnProperty",
		]) {
			const res = await t.send(
				t.a.id,
				{ type, object: { id: "x" } },
				t.testSecret,
			);
			expect(res.status, type).toBe(200);
			expect(await res.json()).toEqual({ result: "ignored" });
		}
		expect(t.noted.map((n) => n.reason)).toEqual(
			Array(4).fill("stripe_ignored"),
		);
	});

	it("puts nothing from the request in an answer or a log line", async () => {
		const t = await setup();
		const event = fakeEvent({
			...payment("in_planted_6611"),
			id: "evt_planted_6612",
		});
		const body = serializeEvent(event);
		const header = signatureHeader(body, [t.testSecret], { at: NOW });
		const answers = [
			await t.post(t.a.id, body, header),
			await t.post(t.a.id, body, header.replace("v1=", "v1=0")),
			await t.post(t.b.id, body, header),
		];
		const text = (await Promise.all(answers.map((res) => res.text()))).join(
			"\n",
		);
		const logged = t.lines.join("\n");
		const signature = header.split("v1=")[1] as string;
		for (const planted of [
			"in_planted_6611",
			"evt_planted_6612",
			t.testSecret,
			t.testSecret.slice(-12),
			signature,
			t.a.id,
			t.b.id,
		]) {
			expect(text, planted).not.toContain(planted);
			expect(logged, planted).not.toContain(planted);
		}
		expect(logged).toContain("/v1/integrations/stripe/:site");
	});

	it("is the only path under /v1/integrations/stripe, and takes only POST", async () => {
		const t = await setup();
		const res = await t.app.request(
			`/v1/integrations/stripe/${t.a.id}`,
			{ method: "GET", headers: { host: "127.0.0.1" } },
			{
				incoming: {
					url: `/v1/integrations/stripe/${t.a.id}`,
					socket: { remoteAddress: "127.0.0.1" },
				},
				outgoing: {},
			},
		);
		// Not the webhook, so the gate answers.
		expect(res.status).toBe(401);
		const deeper = await t.post(`${t.a.id}/more`, "{}", "t=1");
		expect(deeper.status).toBe(401);
	});
});
