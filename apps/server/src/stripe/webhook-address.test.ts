import type { DropReason } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import { createTrustedProxies } from "../client-address.js";
import type { DropSink } from "../drops.js";
import { sealStripeSecret } from "../store/stripe-secret-store.js";
import {
	fakeSiteStore,
	fakeStripeSecretStore,
	testEncryptionKey,
	testOptions,
} from "../test-helpers.js";
import {
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "../testing/fake-stripe.js";
import { type BodySlots, createBodySlots } from "./body-slots.js";
import {
	STRIPE_KEPT_BODIES,
	STRIPE_MAX_BODIES_IN_FLIGHT,
	STRIPE_MAX_BODIES_PER_ADDRESS,
} from "./webhook.js";
import { STRIPE_WEBHOOK_ADDRESSES } from "./webhook-addresses.js";

/**
 * The share of one client address in the bodies the Stripe webhook holds
 * (#29, review). Sixteen stalled requests from one address used to fill
 * every slot, without even naming a site, and a real delivery then got 429.
 * Now one address holds at most its share, decided before anything is read
 * or looked up. The address comes through the trusted-proxy code. Nothing
 * here waits on the wall clock for an answer it compares.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");
const A = "203.0.113.7";
const B = "198.51.100.9";
const PROXY = "10.0.0.1";
/**
 * Two of the addresses Stripe publishes for its webhook (#318), taken from
 * the list so a change to the list changes no test here.
 */
const [STRIPE = "", STRIPE_TOO = ""] = STRIPE_WEBHOOK_ADDRESSES;

async function setup(
	options: { bodyTimeLimitMs?: number; failSites?: boolean } = {},
) {
	const sites = fakeSiteStore("extended");
	const secrets = fakeStripeSecretStore();
	const encryptionKey = testEncryptionKey();
	const box = createSecretBox(encryptionKey);
	const noted: { siteId: string | null; reason: DropReason }[] = [];
	const drops: DropSink = {
		note: (siteId, reason) => noted.push({ siteId, reason }),
	};
	const site = await sites.create({
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
		slug: "a",
		name: "A",
		hostnames: ["a.test"],
	});
	const secret = newSigningSecret();
	await secrets.put(
		site.id,
		false,
		sealStripeSecret(box, site.id, false, secret),
		NOW,
	);
	if (options.failSites === true) {
		sites.get = () => Promise.reject(new Error("down"));
	}
	const slots: BodySlots = createBodySlots();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			encryptionKey,
			drops,
			stripeSecrets: secrets,
			stripeBodySlots: slots,
			trustedProxies: createTrustedProxies([PROXY]),
			now: () => NOW,
			...(options.bodyTimeLimitMs === undefined
				? {}
				: { bodyTimeLimitMs: options.bodyTimeLimitMs }),
		}),
	);
	const request = (
		peer: string,
		body: string | ReadableStream<Uint8Array>,
		headers: Record<string, string> = {},
		path = `/v1/integrations/stripe/${site.id}`,
	) =>
		Promise.resolve(
			app.request(
				path,
				{
					method: "POST",
					headers: {
						host: "127.0.0.1",
						"content-type": "application/json",
						...headers,
					},
					body,
					duplex: "half",
				} as RequestInit,
				{
					incoming: { url: path, socket: { remoteAddress: peer } },
					outgoing: {},
				},
			),
		);
	/** A correctly signed delivery from `peer`. */
	const deliver = (peer: string, headers: Record<string, string> = {}) => {
		const body = serializeEvent(
			fakeEvent({ type: "customer.created", object: { id: "cus_1" } }),
		);
		return request(peer, body, {
			"stripe-signature": signatureHeader(body, [secret], { at: NOW }),
			...headers,
		});
	};
	const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
	/** A request whose body never ends until the test ends it. */
	const stall = (
		peer: string,
		headers: Record<string, string> = {},
		path?: string,
	) => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controllers.push(controller);
				controller.enqueue(new TextEncoder().encode("{"));
			},
		});
		return request(peer, body, { "stripe-signature": "t=1", ...headers }, path);
	};
	/** Lets the route take its slots for the requests already sent. */
	const settle = async (count: number) => {
		for (let i = 0; i < 50 && slots.held() < count; i++) {
			await new Promise((done) => setImmediate(done));
		}
	};
	/** A delivery from `peer` signed with a secret the site does not have. */
	const forge = (peer: string, headers: Record<string, string> = {}) => {
		const body = serializeEvent(
			fakeEvent({ type: "customer.created", object: { id: "cus_1" } }),
		);
		return request(peer, body, {
			"stripe-signature": signatureHeader(body, [newSigningSecret()], {
				at: NOW,
			}),
			...headers,
		});
	};
	/**
	 * Strangers' stalled bodies in every shared slot, four from each of four
	 * IPv4 addresses, through the trusted proxy.
	 */
	const fillShared = async () => {
		const sent = Array.from({ length: STRIPE_MAX_BODIES_IN_FLIGHT }, (_, i) =>
			stall(PROXY, {
				"x-forwarded-for": `203.0.113.${Math.floor(i / STRIPE_MAX_BODIES_PER_ADDRESS) + 1}`,
			}),
		);
		await settle(STRIPE_MAX_BODIES_IN_FLIGHT);
		expect(slots.held()).toBe(STRIPE_MAX_BODIES_IN_FLIGHT);
		return sent;
	};
	return {
		app,
		slots,
		noted,
		deliver,
		forge,
		stall,
		request,
		controllers,
		settle,
		fillShared,
		site,
	};
}

describe("the share of one address in the Stripe webhook's bodies (#29)", () => {
	it("refuses an address past its share with 429, before anything is read, and still takes another address", async () => {
		const t = await setup();
		const held = Array.from({ length: STRIPE_MAX_BODIES_PER_ADDRESS }, (_, i) =>
			// Not even a site id is needed to hold a slot.
			t.stall(A, {}, `/v1/integrations/stripe/junk-${i}`),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.held()).toBe(STRIPE_MAX_BODIES_PER_ADDRESS);
		const refused = await t.deliver(A);
		expect(refused.status).toBe(429);
		expect(
			((await refused.json()) as { error: { code: string } }).error.code,
		).toBe("rate_limited");
		expect(t.noted).toEqual([{ siteId: null, reason: "stripe_address_busy" }]);
		const other = await t.deliver(B);
		expect(other.status).toBe(200);
		for (const controller of t.controllers) controller.close();
		await Promise.all(held);
		expect(t.slots.held()).toBe(0);
		expect((await t.deliver(A)).status).toBe(200);
	});

	it("reads the address of a request through a trusted proxy from X-Forwarded-For", async () => {
		const t = await setup();
		const held = Array.from({ length: STRIPE_MAX_BODIES_PER_ADDRESS }, () =>
			t.stall(PROXY, { "x-forwarded-for": A }),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect((await t.deliver(PROXY, { "x-forwarded-for": A })).status).toBe(429);
		expect((await t.deliver(PROXY, { "x-forwarded-for": B })).status).toBe(200);
		for (const controller of t.controllers) controller.close();
		await Promise.all(held);
	});

	it("gives one IPv6 /48 one share through a trusted proxy, and still takes Stripe's delivery (#243)", async () => {
		const t = await setup();
		// Twenty stalled bodies from twenty /64s of one /48, as one free tunnel
		// with a routed /48 can send them.
		const sent = Array.from({ length: 20 }, (_, i) =>
			t.stall(PROXY, { "x-forwarded-for": `2001:db8:7:${i.toString(16)}::1` }),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.held()).toBe(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.addresses()).toBe(1);
		// One of the addresses Stripe publishes for its webhook deliveries
		// (https://docs.stripe.com/ips, checked 2026-12-11), all of them IPv4.
		const stripe = await t.deliver(PROXY, { "x-forwarded-for": STRIPE });
		expect(stripe.status).toBe(200);
		// An address in another /48 is not held back by this one.
		expect(
			(await t.deliver(PROXY, { "x-forwarded-for": "2001:db8:8::1" })).status,
		).toBe(200);
		for (const controller of t.controllers) controller.close();
		const answers = await Promise.all(sent);
		expect(answers.filter((answer) => answer.status === 429)).toHaveLength(
			20 - STRIPE_MAX_BODIES_PER_ADDRESS,
		);
		expect(
			t.noted.filter((note) => note.reason === "stripe_address_busy"),
		).toHaveLength(20 - STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.held()).toBe(0);
		expect(t.slots.addresses()).toBe(0);
	});

	it("never reads X-Forwarded-For from a peer that is not a trusted proxy", async () => {
		const t = await setup();
		// Each request names another allocation in the header, and the peer is
		// what counts.
		const sent = Array.from({ length: 8 }, (_, i) =>
			t.stall("2001:db8:9::1", {
				"x-forwarded-for": `2001:db8:${(i + 10).toString(16)}::1`,
			}),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.held()).toBe(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.addresses()).toBe(1);
		for (const controller of t.controllers) controller.close();
		await Promise.all(sent);
	});

	it("gives an address that is not globally routable no share of its own", async () => {
		const t = await setup();
		const held = Array.from({ length: STRIPE_MAX_BODIES_PER_ADDRESS }, () =>
			t.stall("10.0.0.5"),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		// The same private address gets past its would-be share.
		expect((await t.deliver("10.0.0.5")).status).toBe(200);
		for (const controller of t.controllers) controller.close();
		await Promise.all(held);
	});

	it("frees the slot when the body is aborted, too large, too slow, or the route throws", async () => {
		const aborted = await setup();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("{"));
				setImmediate(() => controller.error(new Error("gone")));
			},
		});
		expect(
			(await aborted.request(A, body, { "stripe-signature": "t=1" })).status,
		).toBe(400);
		expect(aborted.slots.held()).toBe(0);
		expect(aborted.slots.addresses()).toBe(0);

		const large = await setup();
		const huge = "x".repeat(2 * 1024 * 1024);
		expect(
			(await large.request(A, huge, { "stripe-signature": "t=1" })).status,
		).toBe(400);
		expect(large.slots.held()).toBe(0);

		const slow = await setup({ bodyTimeLimitMs: 20 });
		expect((await slow.stall(A)).status).toBe(400);
		expect(slow.slots.held()).toBe(0);

		const failing = await setup({ failSites: true });
		expect((await failing.deliver(A)).status).toBe(500);
		expect(failing.slots.held()).toBe(0);
		expect(failing.slots.addresses()).toBe(0);
	});
});

describe("the kept slots of the Stripe webhook (#318)", () => {
	it("still answers a signed delivery from Stripe's address 200 when strangers hold every shared slot", async () => {
		const t = await setup();
		const sent = await t.fillShared();
		// A fifth stranger is refused, as before.
		const stranger = await t.deliver(PROXY, {
			"x-forwarded-for": "203.0.113.9",
		});
		expect(stranger.status).toBe(429);
		const stripe = await t.deliver(PROXY, { "x-forwarded-for": STRIPE });
		expect(stripe.status).toBe(200);
		expect(t.noted).toEqual([
			{ siteId: null, reason: "stripe_busy" },
			{ siteId: t.site.id, reason: "stripe_ignored" },
		]);
		for (const controller of t.controllers) controller.close();
		await Promise.all(sent);
		expect(t.slots.held()).toBe(0);
		expect(t.slots.heldKept()).toBe(0);
	});

	it("never gives a kept slot to a forged X-Forwarded-For", async () => {
		const t = await setup();
		const sent = await t.fillShared();
		// From a peer that is not a trusted proxy, the header is never read.
		const untrusted = await t.deliver("198.51.100.200", {
			"x-forwarded-for": STRIPE,
		});
		expect(untrusted.status).toBe(429);
		// Through the trusted proxy, an entry the client wrote to the left of
		// the one the proxy appended is never chosen.
		const chained = await t.deliver(PROXY, {
			"x-forwarded-for": `${STRIPE}, 198.51.100.201`,
		});
		expect(chained.status).toBe(429);
		// A proxy that is not trusted hides the client, so every delivery looks
		// like the proxy and the kept slots do nothing for it.
		const hidden = await t.deliver("10.0.0.9", { "x-forwarded-for": STRIPE });
		expect(hidden.status).toBe(429);
		expect(t.slots.heldKept()).toBe(0);
		expect(t.noted.map((note) => note.reason)).toEqual([
			"stripe_busy",
			"stripe_busy",
			"stripe_busy",
		]);
		for (const controller of t.controllers) controller.close();
		await Promise.all(sent);
	});

	it("refuses a wrong signature from Stripe's address with 400 and counts it, as before", async () => {
		const t = await setup();
		const sent = await t.fillShared();
		const forged = await t.forge(PROXY, { "x-forwarded-for": STRIPE });
		expect(forged.status).toBe(400);
		expect(t.noted).toEqual([
			{ siteId: t.site.id, reason: "stripe_bad_signature" },
		]);
		expect(t.slots.heldKept()).toBe(0);
		for (const controller of t.controllers) controller.close();
		await Promise.all(sent);
	});

	it("gives Stripe's address at most its share, kept slots and shared together", async () => {
		const t = await setup();
		const held = Array.from({ length: STRIPE_MAX_BODIES_PER_ADDRESS }, () =>
			t.stall(PROXY, { "x-forwarded-for": STRIPE }),
		);
		await t.settle(STRIPE_MAX_BODIES_PER_ADDRESS);
		expect(t.slots.heldKept()).toBe(
			Math.min(STRIPE_KEPT_BODIES, STRIPE_MAX_BODIES_PER_ADDRESS),
		);
		const past = await t.deliver(PROXY, { "x-forwarded-for": STRIPE });
		expect(past.status).toBe(429);
		expect(t.noted).toEqual([{ siteId: null, reason: "stripe_address_busy" }]);
		// Another of Stripe's addresses is still read.
		expect(
			(await t.deliver(PROXY, { "x-forwarded-for": STRIPE_TOO })).status,
		).toBe(200);
		for (const controller of t.controllers) controller.close();
		await Promise.all(held);
		expect(t.slots.held()).toBe(0);
	});

	it("frees a kept slot when the body is aborted, too large, too slow, or the route throws", async () => {
		const stalled = await setup();
		const pending = stalled.stall(STRIPE);
		await stalled.settle(1);
		expect(stalled.slots.heldKept()).toBe(1);
		for (const controller of stalled.controllers) controller.close();
		await pending;
		expect(stalled.slots.heldKept()).toBe(0);

		const aborted = await setup();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("{"));
				setImmediate(() => controller.error(new Error("gone")));
			},
		});
		expect(
			(await aborted.request(STRIPE, body, { "stripe-signature": "t=1" }))
				.status,
		).toBe(400);
		expect(aborted.slots.held()).toBe(0);
		expect(aborted.slots.heldKept()).toBe(0);
		expect(aborted.slots.addresses()).toBe(0);

		const large = await setup();
		const huge = "x".repeat(2 * 1024 * 1024);
		expect(
			(await large.request(STRIPE, huge, { "stripe-signature": "t=1" })).status,
		).toBe(400);
		expect(large.slots.heldKept()).toBe(0);

		const slow = await setup({ bodyTimeLimitMs: 20 });
		expect((await slow.stall(STRIPE)).status).toBe(400);
		expect(slow.slots.held()).toBe(0);
		expect(slow.slots.heldKept()).toBe(0);

		const failing = await setup({ failSites: true });
		expect((await failing.deliver(STRIPE)).status).toBe(500);
		expect(failing.slots.held()).toBe(0);
		expect(failing.slots.heldKept()).toBe(0);
		expect(failing.slots.addresses()).toBe(0);
	});
});
