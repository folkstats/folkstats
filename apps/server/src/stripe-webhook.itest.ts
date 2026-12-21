import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { createDropCounter, type DropCounter } from "./drops.js";
import { PgDropStore } from "./store/pg-drop-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import type { Site } from "./store/site-store.js";
import {
	openStripeSecret,
	sealStripeSecret,
} from "./store/stripe-secret-store.js";
import type { StripeHandlers } from "./stripe/handlers.js";
import {
	captureLogger,
	serveApp,
	testEncryptionKey,
	testOptions,
} from "./test-helpers.js";
import {
	deliver,
	type FakeEventInput,
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";

/**
 * The Stripe webhook (#29) from the fake Stripe, over HTTP on loopback, to
 * the stored rows and counts on a real database. A handler table that exists
 * only in this test maps two made-up event types to a payment and a refund,
 * because the real mapping is #36. What is proven here is the path every
 * handler of #36 will use. A replay and an event that arrives out of order
 * leave the stored state correct, and a refusal writes nothing but a count.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../db/migrations");
const NOW = new Date("2026-12-10T12:00:00.000Z");

let port = 0;
let close: () => Promise<void> = async () => {};
let revenue: PgRevenueStore;
let secrets: PgStripeSecretStore;
let drops: DropCounter;
let dropStore: PgDropStore;
let sites: PgSiteStore;
let a: Site;
let b: Site;
const encryptionKey = testEncryptionKey();
const box = createSecretBox(encryptionKey);
const aSecret = newSigningSecret();
const bSecret = newSigningSecret();

const handlers: StripeHandlers = {
	"fake.payment": (event) => {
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
					customerRef: "cus_1",
					subscriptionRef: null,
					productRef: null,
					userId: null,
				},
			],
		};
	},
	"fake.refund": (event) => {
		const object = event.object as {
			id: string;
			amount: number;
			payment: string;
		};
		return {
			kind: "rows",
			rows: [
				{
					providerObjectId: object.id,
					type: "refund",
					paymentObjectId: object.payment,
					occurredAt: new Date(event.created * 1000),
					amountMinor: object.amount,
					currency: "USD",
					settledAmountMinor: null,
					settledCurrency: null,
					customerRef: "cus_1",
					subscriptionRef: null,
					productRef: null,
					userId: null,
				},
			],
		};
	},
};

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	sites = new PgSiteStore(scratch().pool);
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" as const },
	};
	a = await sites.create({
		...base,
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	b = await sites.create({
		...base,
		slug: "b",
		name: "B",
		hostnames: ["b.test"],
	});
	revenue = new PgRevenueStore(scratch().pool);
	secrets = new PgStripeSecretStore(scratch().pool);
	dropStore = new PgDropStore(scratch().pool);
	drops = createDropCounter({
		store: dropStore,
		logger: captureLogger().logger,
		now: () => NOW,
	});
	await secrets.put(
		a.id,
		false,
		sealStripeSecret(box, a.id, false, aSecret),
		NOW,
	);
	await secrets.put(
		b.id,
		false,
		sealStripeSecret(box, b.id, false, bSecret),
		NOW,
	);
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			encryptionKey,
			revenue,
			drops,
			stripeSecrets: secrets,
			stripeHandlers: handlers,
			now: () => NOW,
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});

const url = (siteId: string) =>
	`http://127.0.0.1:${port}/v1/integrations/stripe/${siteId}`;

/** Sends an event as Stripe does, signed now. */
async function send(siteId: string, event: object, secret: string) {
	const body = serializeEvent(event);
	const res = await deliver(
		url(siteId),
		body,
		signatureHeader(body, [secret], { at: NOW }),
	);
	return { status: res.status, body: (await res.json()) as unknown };
}

const event = (input: FakeEventInput) => fakeEvent(input);

async function dropsOf(siteId: string) {
	await drops.flush();
	return await dropStore.listDrops({
		siteId,
		from: "2026-12-10",
		to: "2026-12-10",
	});
}

describe("the Stripe webhook on Postgres (#29)", () => {
	it("stores the secret sealed, opens it for its own site and mode only, and drops it with the site", async () => {
		const [stored] = await secrets.list(a.id);
		if (stored === undefined) throw new Error("No secret was stored.");
		expect(stored.livemode).toBe(false);
		expect(stored.sealed.ciphertext.toString("utf8")).not.toContain(
			aSecret.slice(6),
		);
		expect(openStripeSecret(box, a.id, stored)).toBe(aSecret);
		expect(openStripeSecret(box, b.id, stored)).toBeNull();
		expect(
			openStripeSecret(box, a.id, { ...stored, livemode: true }),
		).toBeNull();
		// A second put for the same mode replaces the first.
		const one = newSigningSecret();
		const two = newSigningSecret();
		const live = newSigningSecret();
		const c = await sites.create({
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
			slug: "c",
			name: "C",
			hostnames: ["c.test"],
		});
		await secrets.put(
			c.id,
			false,
			sealStripeSecret(box, c.id, false, one),
			NOW,
		);
		await secrets.put(
			c.id,
			false,
			sealStripeSecret(box, c.id, false, two),
			NOW,
		);
		await secrets.put(c.id, true, sealStripeSecret(box, c.id, true, live), NOW);
		const held = await secrets.list(c.id);
		expect(
			held.map((s) => [s.livemode, openStripeSecret(box, c.id, s)]),
		).toEqual([
			[false, two],
			[true, live],
		]);
		await scratch().pool.query("delete from sites where id = $1", [c.id]);
		expect(await secrets.list(c.id)).toEqual([]);
	});

	it("refuses even a signed delivery to Privacy before processing or retry", async () => {
		const site = await sites.create({
			name: "Private",
			slug: "private",
			baseCurrency: "USD",
			timeZone: "UTC",
			settings: {},
			hostnames: ["private.test"],
		});
		const secret = newSigningSecret();
		await secrets.put(
			site.id,
			false,
			sealStripeSecret(box, site.id, false, secret),
			NOW,
		);
		const paid = event({
			type: "fake.payment",
			object: { id: "in_privacy", amount: 1234 },
		});
		for (let i = 0; i < 2; ++i)
			expect((await send(site.id, paid, secret)).status).toBe(400);
		expect(await revenue.list(site.id, { livemode: false })).toEqual([]);
	});
	it("writes a replayed event once", async () => {
		const paid = event({
			type: "fake.payment",
			object: { id: "in_replay", amount: 1500 },
		});
		for (let i = 0; i < 3; i++) {
			expect(await send(a.id, paid, aSecret)).toEqual({
				status: 200,
				body: { result: "recorded" },
			});
		}
		// Stripe sometimes makes a second event object for one change.
		const twin = event({
			type: "fake.payment",
			object: { id: "in_replay", amount: 1500 },
		});
		expect(twin.id).not.toBe(paid.id);
		expect((await send(a.id, twin, aSecret)).status).toBe(200);
		const rows = (await revenue.list(a.id, { livemode: false })).filter(
			(row) => row.providerObjectId === "in_replay",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.amountMinor).toBe(1500);
	});

	it("keeps a refund that arrives before its payment, and knows its payment once it arrives", async () => {
		const refund = event({
			type: "fake.refund",
			object: { id: "re_early", amount: 300, payment: "in_late" },
			created: NOW.getTime() / 1000 + 60,
		});
		const paid = event({
			type: "fake.payment",
			object: { id: "in_late", amount: 900 },
		});
		expect((await send(a.id, refund, aSecret)).status).toBe(200);
		const before = (await revenue.list(a.id, { livemode: false })).find(
			(row) => row.providerObjectId === "re_early",
		);
		expect(before?.paymentKnown).toBe(false);
		expect((await send(a.id, paid, aSecret)).status).toBe(200);
		// The refund again, late, after its payment. Still one row.
		expect((await send(a.id, refund, aSecret)).status).toBe(200);
		const rows = (await revenue.list(a.id, { livemode: false })).filter((row) =>
			["re_early", "in_late"].includes(row.providerObjectId),
		);
		expect(
			rows.map((row) => [
				row.providerObjectId,
				row.type,
				row.amountMinor,
				row.paymentKnown,
			]),
		).toEqual([
			["in_late", "payment", 900, null],
			["re_early", "refund", 300, true],
		]);
	});

	it("answers a contradicting repeat 200, keeps the stored row and counts it", async () => {
		const first = event({
			type: "fake.payment",
			object: { id: "in_twice", amount: 700 },
		});
		const other = event({
			type: "fake.payment",
			object: { id: "in_twice", amount: 701 },
		});
		expect((await send(a.id, first, aSecret)).status).toBe(200);
		expect(await send(a.id, other, aSecret)).toEqual({
			status: 200,
			body: { result: "conflict" },
		});
		const row = (await revenue.list(a.id, { livemode: false })).find(
			(r) => r.providerObjectId === "in_twice",
		);
		expect(row?.amountMinor).toBe(700);
		expect(await dropsOf(a.id)).toContainEqual({
			day: "2026-12-10",
			reason: "stripe_conflict",
			count: 1,
		});
	});

	it("writes nothing but a count for a delivery signed with another site's secret", async () => {
		const paid = event({
			type: "fake.payment",
			object: { id: "in_wall", amount: 100 },
		});
		const res = await send(b.id, paid, aSecret);
		expect(res.status).toBe(400);
		expect(await revenue.list(b.id, { livemode: false })).toEqual([]);
		expect(
			(await revenue.list(a.id, { livemode: false })).some(
				(row) => row.providerObjectId === "in_wall",
			),
		).toBe(false);
		expect(await dropsOf(b.id)).toEqual([
			{ day: "2026-12-10", reason: "stripe_bad_signature", count: 1 },
		]);
	});
});
