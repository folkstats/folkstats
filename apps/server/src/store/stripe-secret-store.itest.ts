import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createSecretBox } from "../auth/secret-box.js";
import { runMigrations } from "../db/migrate.js";
import { testEncryptionKey } from "../test-helpers.js";
import { newSigningSecret } from "../testing/fake-stripe.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { PgSiteStore } from "./pg-site-store.js";
import { PgStripeSecretStore } from "./pg-stripe-secret-store.js";
import {
	openStripeSecret,
	sealStripeSecret,
	VERIFIED_WRITE_EVERY_MS,
} from "./stripe-secret-store.js";

/**
 * The Stripe signing secrets in Postgres with their endpoints (#42,
 * migration 0039). A secret is stored with the endpoint it belongs to and
 * its event types, a new event set keeps the secret, the time of the last
 * matched delivery is written at most once a minute and starts again with a
 * new secret, and an endpoint id of another shape is refused by the table.
 */
const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

const endpointId = () => `we_${randomBytes(12).toString("hex")}`;
let siteId = "";

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	const site = await new PgSiteStore(scratch().pool).create({
		slug: "shop",
		name: "Shop",
		hostnames: ["shop.example.test"],
		timeZone: "UTC",
		baseCurrency: "EUR",
		settings: {},
	});
	siteId = site.id;
});

describe("stripe_webhook_secrets with endpoints (#42)", () => {
	it("stores a secret with its endpoint and set, keeps it through a new set, and refuses another endpoint", async () => {
		const store = new PgStripeSecretStore(scratch().pool);
		const box = createSecretBox(testEncryptionKey());
		const secret = newSigningSecret();
		const id = endpointId();
		const at = new Date("2026-12-11T10:00:00.000Z");
		await store.put(
			siteId,
			false,
			sealStripeSecret(box, siteId, false, secret),
			at,
			{
				endpointId: id,
				eventTypes: ["invoice.paid"],
			},
		);
		const [row] = await store.list(siteId);
		expect(row).toMatchObject({
			livemode: false,
			endpointId: id,
			eventTypes: ["invoice.paid"],
			lastVerifiedAt: null,
		});
		expect(openStripeSecret(box, siteId, row as never)).toBe(secret);

		expect(
			await store.setEventTypes(siteId, false, id, [
				"checkout.session.completed",
				"invoice.paid",
			]),
		).toBe(true);
		expect(await store.setEventTypes(siteId, false, endpointId(), ["x"])).toBe(
			false,
		);
		expect(await store.setEventTypes(siteId, true, id, ["x"])).toBe(false);
		const [kept] = await store.list(siteId);
		expect(kept?.eventTypes).toEqual([
			"checkout.session.completed",
			"invoice.paid",
		]);
		expect(openStripeSecret(box, siteId, kept as never)).toBe(secret);
	});

	it("writes the time of a handled delivery at most once a minute, for the endpoint that verified it only, and a new secret starts it again", async () => {
		const store = new PgStripeSecretStore(scratch().pool);
		const box = createSecretBox(testEncryptionKey());
		let liveEndpoint = "";
		const put = () => {
			liveEndpoint = endpointId();
			return store.put(
				siteId,
				true,
				sealStripeSecret(box, siteId, true, newSigningSecret()),
				new Date(),
				{ endpointId: liveEndpoint, eventTypes: ["invoice.paid"] },
			);
		};
		await put();
		const first = new Date("2026-12-11T10:00:00.000Z");
		const live = async () =>
			(await store.list(siteId)).find((row) => row.livemode);
		// A delivery verified by a secret that was replaced meanwhile writes nothing.
		await store.markVerified(siteId, true, endpointId(), first);
		expect((await live())?.lastVerifiedAt).toBeNull();
		await store.markVerified(siteId, true, liveEndpoint, first);
		expect((await live())?.lastVerifiedAt).toEqual(first);
		await store.markVerified(
			siteId,
			true,
			liveEndpoint,
			new Date(first.getTime() + VERIFIED_WRITE_EVERY_MS - 1),
		);
		expect((await live())?.lastVerifiedAt).toEqual(first);
		// A failure after it is written at once, and so is the next good
		// delivery after that, so the latest of the two is always known.
		const failure = new Date(first.getTime() + 1_000);
		await store.markFailed(siteId, failure);
		expect((await live())?.lastFailedAt).toEqual(failure);
		const good = new Date(first.getTime() + 2_000);
		await store.markVerified(siteId, true, liveEndpoint, good);
		expect((await live())?.lastVerifiedAt).toEqual(good);
		const again = new Date(first.getTime() + 3_000);
		await store.markFailed(siteId, again);
		expect((await live())?.lastFailedAt).toEqual(again);
		await store.markFailed(siteId, new Date(first.getTime() + 4_000));
		expect((await live())?.lastFailedAt).toEqual(again);
		await put();
		expect((await live())?.lastVerifiedAt).toBeNull();
		expect((await live())?.lastFailedAt).toBeNull();
	});

	it("refuses an endpoint id of another shape and an empty set", async () => {
		const box = createSecretBox(testEncryptionKey());
		const sealed = sealStripeSecret(box, siteId, false, newSigningSecret());
		for (const [endpoint, types] of [
			["ed_test_1", ["invoice.paid"]],
			["we_with space", ["invoice.paid"]],
			[endpointId(), []],
		] as const) {
			await expect(
				scratch().pool.query(
					`insert into stripe_webhook_secrets (site_id, livemode, ciphertext, nonce, tag, key_version, endpoint_id, event_types)
					values ($1, false, $2, $3, $4, 1, $5, $6)
					on conflict (site_id, livemode) do update set endpoint_id = excluded.endpoint_id, event_types = excluded.event_types`,
					[
						siteId,
						sealed.ciphertext,
						sealed.nonce,
						sealed.tag,
						endpoint,
						types,
					],
				),
			).rejects.toMatchObject({ code: "23514" });
		}
	});
});
