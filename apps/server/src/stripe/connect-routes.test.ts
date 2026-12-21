import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createSecretBox } from "../auth/secret-box.js";
import {
	openStripeSecret,
	sealStripeSecret,
} from "../store/stripe-secret-store.js";
import {
	captureLogger,
	fakeKeyStore,
	fakeSiteStore,
	fakeStripeSecretStore,
	requestFromPeer,
	testEncryptionKey,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { newSigningSecret } from "../testing/fake-stripe.js";
import {
	NO_SECRET_FOR_ENDPOINT,
	STALE_EVENT_TYPES,
	TAKES_UNTAGGED,
} from "./connect-routes.js";
import {
	handlerFor,
	STRIPE_HANDLERS,
	type StripeHandlers,
	stripeEventTypes,
} from "./handlers.js";
import { STRIPE_API_VERSION } from "./version.js";

/**
 * `GET /v1/sites/{id}/stripe` and `PUT /v1/sites/{id}/stripe/{mode}` (#42)
 * without a database. The event set the routes answer and require is the
 * webhook's handler table and nothing else. The signing secret is stored
 * sealed for its site and mode, and is never in an answer, an error or a
 * log line.
 */

const endpointId = () => `we_${randomBytes(12).toString("hex")}`;

async function setup(handlers?: StripeHandlers) {
	const sites = fakeSiteStore("extended");
	const secrets = fakeStripeSecretStore();
	const keys = fakeKeyStore();
	const encryptionKey = testEncryptionKey();
	const { logger, lines } = captureLogger();
	const base = { timeZone: "UTC", baseCurrency: "EUR", settings: {} };
	const shop = await sites.create({
		...base,
		slug: "shop",
		name: "Shop",
		hostnames: ["shop.example.com"],
	});
	const blog = await sites.create({
		...base,
		slug: "blog",
		name: "Blog",
		hostnames: ["blog.example.com"],
	});
	// Storing a secret needs manage and revenue together (review of #42).
	const manage = await testKey(keys, {
		scopes: ["read", "manage", "revenue"],
	});
	const read = await testKey(keys, { scopes: ["read"] });
	const manageOnly = await testKey(keys, { scopes: ["read", "manage"] });
	const revenueOnly = await testKey(keys, { scopes: ["read", "revenue"] });
	const blogOnly = await testKey(keys, {
		scopes: ["read", "manage", "revenue"],
		siteId: blog.id,
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			keys,
			encryptionKey,
			logger,
			stripeSecrets: secrets,
			...(handlers === undefined ? {} : { stripeHandlers: handlers }),
			publicUrl: "https://stats.example.com",
		}),
	);
	const answers: string[] = [];
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		auth = manage.headers,
	) => {
		const response = await requestFromPeer(app, "127.0.0.1", path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await response.text();
		answers.push(text);
		return { status: response.status, body: JSON.parse(text) };
	};
	return {
		sites,
		secrets,
		box: createSecretBox(encryptionKey),
		shop,
		blog,
		read,
		manageOnly,
		revenueOnly,
		blogOnly,
		call,
		answers,
		lines,
	};
}

describe("the event set (#42)", () => {
	it("reports the caller's access and refuses to store a secret for an archived site", async () => {
		const t = await setup();
		const path = `/v1/sites/${t.shop.id}/stripe`;
		for (const key of [t.read, t.manageOnly, t.revenueOnly]) {
			expect(
				(await t.call("GET", path, undefined, key.headers)).body.can_connect,
			).toBe(false);
		}
		expect((await t.call("GET", path)).body.can_connect).toBe(true);
		await t.sites.update(t.shop.id, { archived: true });
		expect((await t.call("GET", path)).body.can_connect).toBe(false);
		expect(
			(
				await t.call("PUT", `${path}/test`, {
					endpoint_id: endpointId(),
					event_types: stripeEventTypes(STRIPE_HANDLERS),
					signing_secret: newSigningSecret(),
				})
			).status,
		).toBe(409);
		expect(t.secrets.rows).toHaveLength(0);
	});
	it("is the keys of the webhook's handler table, every one of them handled and nothing more", async () => {
		const t = await setup();
		const { status, body } = await t.call(
			"GET",
			`/v1/sites/${t.shop.id}/stripe`,
		);
		expect(status).toBe(200);
		expect(body.event_types).toEqual(Object.keys(STRIPE_HANDLERS).sort());
		for (const type of body.event_types) {
			expect(handlerFor(STRIPE_HANDLERS, type), type).not.toBeNull();
		}
		for (const type of Object.keys(STRIPE_HANDLERS)) {
			expect(body.event_types, type).toContain(type);
		}
		expect(stripeEventTypes(STRIPE_HANDLERS)).toEqual(body.event_types);
		expect(body.api_version).toBe(STRIPE_API_VERSION);
	});

	it("follows the app's own handlers, so a handler added is a type subscribed", async () => {
		const grown: StripeHandlers = {
			...STRIPE_HANDLERS,
			"fixture.future_event": () => ({
				kind: "counted",
				reason: "stripe_unmappable",
			}),
		};
		const t = await setup(grown);
		const { body } = await t.call("GET", `/v1/sites/${t.shop.id}/stripe`);
		expect(body.event_types).toContain("fixture.future_event");
		expect(body.event_types).toEqual(Object.keys(grown).sort());
	});
});

describe("GET /v1/sites/{id}/stripe", () => {
	it("says per mode that nothing is held, with the webhook's address", async () => {
		const t = await setup();
		const { body } = await t.call("GET", `/v1/sites/${t.shop.id}/stripe`);
		expect(body.webhook_url).toBe(
			`https://stats.example.com/v1/integrations/stripe/${t.shop.id}`,
		);
		for (const mode of ["test", "live"]) {
			expect(body.modes[mode]).toEqual({
				secret_held: false,
				secret_opens: false,
				endpoint_id: null,
				event_types: null,
				events_current: null,
				connected_at: null,
				last_verified_at: null,
				last_failed_at: null,
			});
		}
	});

	it("answers 404 to a key restricted to another site, and to a site that does not exist", async () => {
		const t = await setup();
		const other = await t.call(
			"GET",
			`/v1/sites/${t.shop.id}/stripe`,
			undefined,
			t.blogOnly.headers,
		);
		expect(other.status).toBe(404);
		const missing = await t.call(
			"GET",
			"/v1/sites/00000000-0000-4000-8000-000000000009/stripe",
		);
		expect(missing.status).toBe(404);
	});
});

describe("PUT /v1/sites/{id}/stripe/{mode}", () => {
	it("stores the secret sealed for its site and mode, and never answers it", async () => {
		const t = await setup();
		const secret = newSigningSecret();
		const id = endpointId();
		const types = stripeEventTypes(STRIPE_HANDLERS);
		const { status, body } = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/live`,
			{ endpoint_id: id, event_types: types, signing_secret: secret },
		);
		expect(status).toBe(200);
		expect(body.modes.live).toMatchObject({
			secret_held: true,
			secret_opens: true,
			endpoint_id: id,
			event_types: types,
			events_current: true,
		});
		expect(body.modes.test.secret_held).toBe(false);
		const [row] = t.secrets.rows;
		expect(row?.livemode).toBe(true);
		expect(row?.sealed.ciphertext.toString("utf8")).not.toContain(secret);
		expect(openStripeSecret(t.box, t.shop.id, row as never)).toBe(secret);
		expect(t.answers.join("\n")).not.toContain(secret);
		expect(t.lines.join("\n")).not.toContain(secret);
	});

	it("refuses an event set that is not the server's, with the fixed message, and stores nothing", async () => {
		const t = await setup();
		const types = stripeEventTypes(STRIPE_HANDLERS);
		for (const event_types of [
			types.slice(1),
			[...types, "fixture.future_event"],
			[...types, types[0] as string],
		]) {
			const { status, body } = await t.call(
				"PUT",
				`/v1/sites/${t.shop.id}/stripe/test`,
				{
					endpoint_id: endpointId(),
					event_types,
					signing_secret: newSigningSecret(),
				},
			);
			expect(status).toBe(409);
			expect(body.error.code).toBe("conflict");
			expect(body.error.message).toBe(STALE_EVENT_TYPES);
		}
		expect(t.secrets.rows).toHaveLength(0);
	});

	it("refuses a site that takes every untagged checkout when another site is on the account, and names no other site", async () => {
		const t = await setup();
		const body = {
			endpoint_id: endpointId(),
			event_types: stripeEventTypes(STRIPE_HANDLERS),
			signing_secret: newSigningSecret(),
			other_site_on_account: true,
		};
		const refused = await t.call(
			"PUT",
			`/v1/sites/${t.blog.id}/stripe/test`,
			body,
		);
		expect(refused.status).toBe(409);
		expect(refused.body.error.message).toBe(TAKES_UNTAGGED);
		expect(JSON.stringify(refused.body)).not.toContain(t.shop.id);
		expect(t.secrets.rows).toHaveLength(0);

		await t.sites.update(t.blog.id, {
			settings: {
				stripe: {
					account_id_from: "none",
					account_id_key: null,
					require_site_tag: true,
					products: [],
				},
			},
		});
		const stored = await t.call(
			"PUT",
			`/v1/sites/${t.blog.id}/stripe/test`,
			body,
		);
		expect(stored.status).toBe(200);
	});

	it("records a new event set for the endpoint whose secret is held, keeps the secret, and refuses another endpoint", async () => {
		const t = await setup();
		const id = endpointId();
		const secret = newSigningSecret();
		const old = stripeEventTypes(STRIPE_HANDLERS).slice(1);
		await t.secrets.put(
			t.shop.id,
			false,
			sealStripeSecret(t.box, t.shop.id, false, secret),
			new Date(),
			{ endpointId: id, eventTypes: old },
		);
		const before = await t.call("GET", `/v1/sites/${t.shop.id}/stripe`);
		expect(before.body.modes.test.events_current).toBe(false);
		const sealed = t.secrets.rows[0]?.sealed;

		const kept = await t.call("PUT", `/v1/sites/${t.shop.id}/stripe/test`, {
			endpoint_id: id,
			event_types: stripeEventTypes(STRIPE_HANDLERS),
		});
		expect(kept.status).toBe(200);
		expect(kept.body.modes.test.events_current).toBe(true);
		expect(t.secrets.rows[0]?.sealed).toBe(sealed);

		const other = await t.call("PUT", `/v1/sites/${t.shop.id}/stripe/test`, {
			endpoint_id: endpointId(),
			event_types: stripeEventTypes(STRIPE_HANDLERS),
		});
		expect(other.status).toBe(409);
		expect(other.body.error.message).toBe(NO_SECRET_FOR_ENDPOINT);
	});

	it("names schema fields only when the body is wrong, never the secret", async () => {
		const t = await setup();
		const secret = `${newSigningSecret()} with a space`;
		const { status, body } = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/test`,
			{
				endpoint_id: "not an id",
				event_types: stripeEventTypes(STRIPE_HANDLERS),
				signing_secret: secret,
			},
		);
		expect(status).toBe(400);
		expect(body.error.code).toBe("validation_failed");
		expect(body.error.fields.sort()).toEqual(["endpoint_id", "signing_secret"]);
		expect(t.answers.join("\n")).not.toContain(secret);
		expect(t.lines.join("\n")).not.toContain(secret);
		const mode = await t.call("PUT", `/v1/sites/${t.shop.id}/stripe/both`, {
			endpoint_id: endpointId(),
			event_types: stripeEventTypes(STRIPE_HANDLERS),
		});
		expect(mode.status).toBe(400);
		expect(mode.body.error.fields).toEqual(["mode"]);
		expect(t.secrets.rows).toHaveLength(0);
	});

	it("needs the manage scope, and a key restricted to another site gets 404", async () => {
		const t = await setup();
		const body = {
			endpoint_id: endpointId(),
			event_types: stripeEventTypes(STRIPE_HANDLERS),
			signing_secret: newSigningSecret(),
		};
		const reader = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/test`,
			body,
			t.read.headers,
		);
		expect(reader.status).toBe(403);
		const other = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/test`,
			body,
			t.blogOnly.headers,
		);
		expect(other.status).toBe(404);
		expect(t.secrets.rows).toHaveLength(0);
	});
});

describe("who may store a signing secret (review of #42)", () => {
	const body = () => ({
		endpoint_id: endpointId(),
		event_types: stripeEventTypes(STRIPE_HANDLERS),
		signing_secret: newSigningSecret(),
	});

	it("needs manage and revenue together, because a secret lets its holder write money", async () => {
		const t = await setup();
		for (const key of [t.manageOnly, t.revenueOnly]) {
			const refused = await t.call(
				"PUT",
				`/v1/sites/${t.shop.id}/stripe/live`,
				body(),
				key.headers,
			);
			expect(refused.status).toBe(403);
			expect(refused.body.error.code).toBe("forbidden");
		}
		expect(t.secrets.rows).toHaveLength(0);
		const stored = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/live`,
			body(),
		);
		expect(stored.status).toBe(200);
		const other = await t.call(
			"PUT",
			`/v1/sites/${t.shop.id}/stripe/live`,
			body(),
			t.blogOnly.headers,
		);
		expect(other.status).toBe(404);
		// Reading what is held still needs read only.
		const reader = await t.call(
			"GET",
			`/v1/sites/${t.shop.id}/stripe`,
			undefined,
			t.read.headers,
		);
		expect(reader.status).toBe(200);
	});

	it("refuses a secret without the signing secret's prefix or of an odd length, naming the field and never the value", async () => {
		const t = await setup();
		const prefix = ["whsec", ""].join("_");
		for (const secret of [
			"!".repeat(16),
			`x${newSigningSecret()}`,
			`${prefix}${"a".repeat(8)}`,
			`${prefix}${"a".repeat(600)}`,
			`${prefix}${"a".repeat(20)}!`,
		]) {
			const refused = await t.call(
				"PUT",
				`/v1/sites/${t.shop.id}/stripe/test`,
				{ ...body(), signing_secret: secret },
			);
			expect(refused.status, secret.slice(0, 12)).toBe(400);
			expect(refused.body.error.fields).toEqual(["signing_secret"]);
			expect(t.answers.at(-1)).not.toContain(secret);
		}
		expect(t.secrets.rows).toHaveLength(0);
		expect(t.lines.join("\n")).not.toContain("!".repeat(16));
	});
});
