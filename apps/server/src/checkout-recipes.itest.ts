import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { checkoutMetadata } from "@folkstats/node";
import { scriptFile } from "@folkstats/web";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSecretBox } from "./auth/secret-box.js";
import { runMigrations } from "./db/migrate.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgRevenueStore } from "./store/pg-revenue-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import { PgStripeLinkStore } from "./store/pg-stripe-link-store.js";
import { PgStripeSecretStore } from "./store/pg-stripe-secret-store.js";
import type { Site } from "./store/site-store.js";
import { sealStripeSecret } from "./store/stripe-secret-store.js";
import {
	requestFromPeer,
	testEncryptionKey,
	testOptions,
	writeThrough,
} from "./test-helpers.js";
import {
	fakeCheckoutSession,
	fakeEvent,
	fakeInvoice,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
} from "./testing/fake-stripe.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

const scratch = useScratchDatabase();
const secret = newSigningSecret();
let site: Site;
let app: ReturnType<typeof createApp>;
let sink: ReturnType<typeof writeThrough>;

let received: Date | undefined;
afterEach(() => {
	received = undefined;
});
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	const sites = new PgSiteStore(pool);
	site = await sites.create({
		slug: "shop",
		name: "Shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "EUR",
		settings: {
			analytics_mode: "extended",
			stripe: {
				account_id_from: "subscription_metadata",
				account_id_key: "account",
				require_site_tag: false,
				products: [],
			},
		},
	});
	const store = new PgEventStore(pool);
	sink = writeThrough(store);
	const encryptionKey = testEncryptionKey();
	const stripeSecrets = new PgStripeSecretStore(pool);
	await stripeSecrets.put(
		site.id,
		false,
		sealStripeSecret(createSecretBox(encryptionKey), site.id, false, secret),
		new Date(),
	);
	app = createApp(
		testOptions({
			now: () => received ?? new Date(),
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			store,
			sink,
			visitors: createVisitorResolver({ store }),
			stripeSecrets,
			encryptionKey,
			stripeLinks: new PgStripeLinkStore(pool),
			revenue: new PgRevenueStore(pool),
		}),
	);
});

// Run the served script on a synthetic page, as in script-parity.test.ts.
// The beacon and the ids() fetch both go to the real routes in process.
async function page(path: string) {
	const headers = {
		"user-agent": `Mozilla/5.0 (recipe ${path})`,
		origin: "https://shop.test",
	};
	const peer = "203.0.113.1";
	let sent: Promise<Response> | undefined;
	const noop = () => {};
	const context: Record<string, unknown> = {
		document: {
			currentScript: {
				src: "http://127.0.0.1/script.js",
				getAttribute: (name: string) =>
					name === "data-site" ? site.siteKey : null,
			},
			referrer: "",
			addEventListener: noop,
		},
		location: new URL(path, headers.origin),
		history: { pushState: noop, replaceState: noop },
		navigator: {
			sendBeacon: (_url: string, body: string) => {
				sent = requestFromPeer(app, peer, "/api/event", {
					method: "POST",
					headers: { ...headers, "content-type": "text/plain" },
					body,
				});
				return true;
			},
		},
		fetch: (url: string) => {
			const at = new URL(url);
			return requestFromPeer(app, peer, at.pathname + at.search, {
				method: "GET",
				headers,
			});
		},
		URL,
		URLSearchParams,
		TextEncoder,
		setTimeout,
		addEventListener: noop,
	};
	context.window = context;
	runInNewContext(readFileSync(scriptFile, "utf8"), context);
	expect((await sent)?.status).toBe(202);
	await sink.settled();
	const tracker = context.folkstats as {
		ids(): Promise<{
			ref: string;
			session_id: string;
			visitor_id: string;
		} | null>;
	};
	const ids = await tracker.ids();
	if (!ids) throw new Error("Tracker found no open session");
	const { rows } = await scratch().pool.query(
		"select session_id from events where site_id=$1 and path=$2",
		[site.id, path],
	);
	expect(rows).toEqual([{ session_id: ids.session_id }]);
	return ids;
}

async function deliver(
	type: string,
	object: Record<string, unknown>,
	created = Math.ceil(Date.now() / 1000),
) {
	received = new Date(created * 1000);
	const body = serializeEvent(fakeEvent({ type, object, created }));
	const res = await requestFromPeer(
		app,
		"127.0.0.1",
		`/v1/integrations/stripe/${site.id}`,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				"stripe-signature": signatureHeader(body, [secret], { at: received }),
			},
			body,
		},
	);
	expect(res.status).toBe(200);
	expect(await res.json()).toMatchObject({
		result: object.mode === "subscription" ? "counted" : "recorded",
	});
}

async function stored(id: unknown) {
	const { rows } = await scratch().pool.query(
		"select attribution_basis as basis, first_session_id as session, user_id, type from revenue_events where site_id=$1 and provider_object_id=$2 and not livemode",
		[site.id, id],
	);
	expect(rows).toHaveLength(1);
	return rows[0];
}

// Model the Payment Link URL rule before building its Checkout Session.
// https://docs.stripe.com/payment-links/url-parameters, checked 2026-12-17.
function fromLink(link: URL) {
	const ref = link.searchParams.get("client_reference_id");
	return fakeCheckoutSession({
		payment_link: "plink_example",
		client_reference_id: ref && /^[A-Za-z0-9_-]{1,200}$/.test(ref) ? ref : null,
	});
}
function fromRequest(ref: string) {
	const req = new Request("https://shop.test/api/checkout", {
		method: "POST",
		headers: { "mm-ids": ref },
	});
	return checkoutMetadata(req, { site: site.siteKey });
}

describe("checkout recipes with fake Stripe (#252)", () => {
	it("a Payment Link attributes the payment to the page whose ref was on the link", async () => {
		const ids = await page("/link");
		const link = new URL("https://buy.test/link");
		link.searchParams.set("client_reference_id", ids.ref);
		const checkout = fromLink(link);
		await deliver("checkout.session.completed", checkout);
		expect(await stored(checkout.payment_intent)).toEqual({
			basis: "session",
			session: ids.session_id,
			user_id: null,
			type: "payment",
		});
	});
	it("a Payment Link drops an invalid ref and still takes payment", async () => {
		const ids = await page("/invalid");
		const link = new URL("https://buy.test/link");
		link.searchParams.set("client_reference_id", `${ids.ref}!`);
		const checkout = fromLink(link);
		expect(checkout.client_reference_id).toBeNull();
		await deliver("checkout.session.completed", checkout);
		expect(await stored(checkout.payment_intent)).toEqual({
			basis: null,
			session: null,
			user_id: null,
			type: "payment",
		});
	});
	it("a one-off checkout puts the ids on the session and its PaymentIntent", async () => {
		const ids = await page("/one-off");
		const metadata = fromRequest(ids.ref);
		const input = {
			mode: "payment",
			metadata,
			payment_intent_data: { metadata },
		};
		expect(input.payment_intent_data.metadata).toEqual({
			mm_site: site.siteKey,
			mm_session_id: ids.session_id,
			mm_visitor_id: ids.visitor_id,
		});
		const checkout = fakeCheckoutSession({
			mode: input.mode,
			metadata: input.metadata,
		});
		await deliver("checkout.session.completed", checkout);
		expect(await stored(checkout.payment_intent)).toEqual({
			basis: "session",
			session: ids.session_id,
			user_id: null,
			type: "payment",
		});
	});
	it("a subscription attributes the first invoice and the renewal inherits without ids", async () => {
		const ids = await page("/subscription");
		const metadata = fromRequest(ids.ref);
		const input = {
			mode: "subscription",
			metadata,
			subscription_data: { metadata },
		};
		const pair = { customer: "cus_example", subscription: "sub_example" };
		const checkout = fakeCheckoutSession({
			...pair,
			mode: input.mode,
			payment_intent: null,
			metadata: input.metadata,
		});
		expect(checkout.metadata).toEqual({
			mm_site: site.siteKey,
			mm_session_id: ids.session_id,
			mm_visitor_id: ids.visitor_id,
		});
		await deliver("checkout.session.completed", checkout);
		// Round up because Stripe dates have whole seconds and the pageview can be more recent than their floor.
		const paid = Math.ceil(Date.now() / 1000);
		const first = fakeInvoice({
			...pair,
			metadata: { ...input.subscription_data.metadata },
			paidAt: new Date(paid * 1000).toISOString(),
		});
		await deliver("invoice.paid", first, paid);
		expect(await stored(first.id)).toEqual({
			basis: "session",
			session: ids.session_id,
			user_id: null,
			type: "payment",
		});
		const next = paid + 30 * 86400;
		const renewal = fakeInvoice({
			...pair,
			billingReason: "subscription_cycle",
			paidAt: new Date(next * 1000).toISOString(),
		});
		await deliver("invoice.paid", renewal, next);
		expect(await stored(renewal.id)).toEqual({
			basis: "customer",
			session: ids.session_id,
			user_id: null,
			type: "renewal",
		});
	});
});
