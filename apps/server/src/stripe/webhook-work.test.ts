import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Stripe webhook does the same work whatever the state of the site it
 * names (#29, review). An unknown site, an archived site, a site with no
 * secret and a site whose secret did not sign the body each read the whole
 * body, look the site and its secrets up, open two sealed secrets and run the
 * signature check over two secrets, before the same 400. Otherwise the time
 * of the answer would tell a stranger which sites have Stripe connected.
 *
 * Measured as work done, never as time: spies count the bodies read and how
 * each read ended, the secrets opened, the secrets each check runs over and
 * the lookups. A stalled body uses a short body time limit, so no test waits
 * on the wall clock for an answer it compares. In a file of its own, because
 * it replaces three modules for the whole file.
 */

const work = {
	reads: [] as string[],
	limits: [] as (number | undefined)[],
	opens: 0,
	checks: [] as number[],
};

vi.mock("../ingest.js", async (original) => {
	const actual = await original<typeof import("../ingest.js")>();
	return {
		...actual,
		readCappedBody: async (
			...args: Parameters<typeof actual.readCappedBody>
		) => {
			work.limits.push(args[2]);
			const result = await actual.readCappedBody(...args);
			work.reads.push(
				typeof result === "string" ? result : `${result.length} bytes`,
			);
			return result;
		},
	};
});

vi.mock("./signature.js", async (original) => {
	const actual = await original<typeof import("./signature.js")>();
	return {
		...actual,
		verifyStripeSignature: (
			input: Parameters<typeof actual.verifyStripeSignature>[0],
		) => {
			work.checks.push(input.secrets.length);
			return actual.verifyStripeSignature(input);
		},
	};
});

vi.mock("../auth/secret-box.js", async (original) => {
	const actual = await original<typeof import("../auth/secret-box.js")>();
	return {
		...actual,
		createSecretBox: (key: string) => {
			const box = actual.createSecretBox(key);
			return {
				seal: box.seal,
				open: (...args: Parameters<typeof box.open>) => {
					work.opens += 1;
					return box.open(...args);
				},
			};
		},
	};
});

const { createApp } = await import("../app.js");
const { createSecretBox } = await import("../auth/secret-box.js");
const { sealStripeSecret } = await import("../store/stripe-secret-store.js");
const helpers = await import("../test-helpers.js");
const fake = await import("../testing/fake-stripe.js");
const { BODY_TIME_LIMIT_MS } = await import("../ingest-limits.js");
const { STRIPE_BODY_TIME_LIMIT_MS } = await import("./webhook.js");

const NOW = new Date("2026-12-10T12:00:00.000Z");

beforeEach(() => {
	work.reads.length = 0;
	work.checks.length = 0;
	work.opens = 0;
});

async function setup() {
	const sites = helpers.fakeSiteStore();
	const secrets = helpers.fakeStripeSecretStore();
	const encryptionKey = helpers.testEncryptionKey();
	const box = createSecretBox(encryptionKey);
	const lookups = { sites: 0, secrets: 0 };
	const get = sites.get.bind(sites);
	sites.get = async (id) => {
		lookups.sites += 1;
		return await get(id);
	};
	const list = secrets.list.bind(secrets);
	secrets.list = async (id) => {
		lookups.secrets += 1;
		return await list(id);
	};
	const base = { timeZone: "UTC", baseCurrency: "USD", settings: {} };
	const make = (slug: string) =>
		sites.create({ ...base, slug, name: slug, hostnames: [`${slug}.test`] });
	const connected = await make("connected");
	const bare = await make("bare");
	const old = await make("old");
	await secrets.put(
		connected.id,
		false,
		sealStripeSecret(box, connected.id, false, fake.newSigningSecret()),
		NOW,
	);
	await secrets.put(
		old.id,
		false,
		sealStripeSecret(box, old.id, false, fake.newSigningSecret()),
		NOW,
	);
	await sites.update(old.id, { archived: true });
	const app = createApp(
		helpers.testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			encryptionKey,
			stripeSecrets: secrets,
			bodyTimeLimitMs: 30,
			now: () => NOW,
		}),
	);
	const kinds = {
		unknown: "00000000-0000-4000-8000-000000000009",
		archived: old.id,
		"no secret": bare.id,
		"wrong signature": connected.id,
	};
	return { app, kinds, lookups };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function measure(
	t: Setup,
	send: (path: string) => Promise<Response> | Response,
): Promise<Record<string, unknown>> {
	const seen: Record<string, unknown> = {};
	for (const [kind, siteId] of Object.entries(t.kinds)) {
		work.reads.length = 0;
		work.checks.length = 0;
		work.opens = 0;
		t.lookups.sites = 0;
		t.lookups.secrets = 0;
		const res = await send(`/v1/integrations/stripe/${siteId}`);
		seen[kind] = {
			status: res.status,
			answer: ((await res.json()) as { error: { code: string } }).error.code,
			reads: [...work.reads],
			opens: work.opens,
			checks: [...work.checks],
			lookups: { ...t.lookups },
		};
	}
	return seen;
}

const env = (path: string) => ({
	incoming: { url: path, socket: { remoteAddress: "127.0.0.1" } },
	outgoing: {},
});

describe("the time limit of a Stripe webhook body (#29, review)", () => {
	it("is the route's own, shorter than the ingest limit, when the app sets none", async () => {
		expect(STRIPE_BODY_TIME_LIMIT_MS).toBeLessThan(BODY_TIME_LIMIT_MS);
		const app = createApp(
			helpers.testOptions({ dashboardOrigin: "http://127.0.0.1:9" }),
		);
		work.limits.length = 0;
		const path = "/v1/integrations/stripe/00000000-0000-4000-8000-000000000009";
		await app.request(
			path,
			{
				method: "POST",
				headers: { host: "127.0.0.1", "content-type": "application/json" },
				body: "{}",
			},
			env(path),
		);
		expect(work.limits).toEqual([STRIPE_BODY_TIME_LIMIT_MS]);
	});
});

describe("the work of the Stripe webhook before a refusal (#29)", () => {
	it("is the same for an unknown site, an archived site, a site with no secret and a wrong signature", async () => {
		const t = await setup();
		const body = fake.serializeEvent(
			fake.fakeEvent({ type: "fake.payment", object: { id: "in_1" } }),
		);
		const header = fake.signatureHeader(body, [fake.newSigningSecret()], {
			at: NOW,
		});
		const seen = await measure(t, (path) =>
			t.app.request(
				path,
				{
					method: "POST",
					headers: {
						host: "127.0.0.1",
						"content-type": "application/json",
						"stripe-signature": header,
					},
					body,
				},
				env(path),
			),
		);
		const expected = {
			status: 400,
			answer: "bad_request",
			reads: [`${Buffer.byteLength(body)} bytes`],
			opens: 2,
			checks: [2],
			lookups: { sites: 1, secrets: 1 },
		};
		expect(seen).toEqual({
			unknown: expected,
			archived: expected,
			"no secret": expected,
			"wrong signature": expected,
		});
	});

	it("reads a stalled body to the time limit for every kind of site", async () => {
		const t = await setup();
		const seen = await measure(t, (path) => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("{"));
				},
			});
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
				env(path),
			);
		});
		const expected = {
			status: 400,
			answer: "bad_request",
			reads: ["body_too_slow"],
			opens: 0,
			checks: [],
			lookups: { sites: 0, secrets: 0 },
		};
		expect(seen).toEqual({
			unknown: expected,
			archived: expected,
			"no secret": expected,
			"wrong signature": expected,
		});
	});
});
