import { randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { errorBodySchema } from "@folkstats/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { runMigrations } from "../db/migrate.js";
import { PgEventStore } from "../store/pg-event-store.js";
import { PgOwnerStore } from "../store/pg-owner-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import {
	ownerSession,
	get as plainGet,
	serveApp,
	type TestSession,
	testOptions,
} from "../test-helpers.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { generateSiteKey } from "./site-key.js";

/** The limits on rate of #66 a site that set none reads. */
const DEFAULT_LIMITS = {
	site_events_per_minute: 6000,
	site_event_burst: 3000,
	address_events_per_minute: 600,
	address_event_burst: 300,
	// The caps on distinct names and keys (#180).
	max_event_names: 500,
	max_property_keys: 1000,
};

/** The privacy choices of #82 a site that set none reads. */
/**
 * The privacy choices (#82), strict mode (#192), the traits (#178) and the
 * declared bots (#57) and the traffic rules (#114) of a site that never made
 * them.
 */
const DEFAULT_CHOICES = {
	retention_months: 24,
	identity_mode: "cookieless",
	cookie_lifetime: "P13M",
	marker_automation: false,
	analytics_mode: "privacy",
	require_consent: null,
	respect_gpc: true,
	strict: false,
	trait_keys: [],
	traits_allow_email: false,
	bots: "keep",
	bot_thresholds: {},
	default_kinds: ["person"],
	declared_bots: "count",
	// No account id is read from Stripe until the site chooses (#36).
	stripe: {
		account_id_from: "none",
		account_id_key: null,
		require_site_tag: false,
		products: [],
	},
	traffic_rules: [],
};

/**
 * Sites through the HTTP routes, on a real database. Each test starts from an
 * empty `sites` table.
 */
const scratch = useScratchDatabase();

/**
 * Since #47 /v1 needs the owner's session. A test-only helper writes an owner
 * and a session row into the scratch database, and `get` sends the session's
 * cookie and CSRF token. Each app reads the same database through `owners()`.
 */
let session: TestSession | undefined;
const owners = () => new PgOwnerStore(scratch().pool);
const get: typeof plainGet = (port, path, options = {}) =>
	plainGet(port, path, {
		...options,
		headers: { ...session?.headers, ...options.headers },
	});
const directory = resolve(import.meta.dirname, "../../../../db/migrations");
let port = 0;
let close: () => Promise<void> = async () => {};

beforeAll(async () => {
	await runMigrations({ pool: scratch().pool, directory });
	session = await ownerSession(owners());
	const app = createApp(
		testOptions({
			owners: owners(),
			dashboardOrigin: "http://127.0.0.1:9",
			store: new PgEventStore(scratch().pool),
			sites: new PgSiteStore(scratch().pool),
		}),
	);
	const served = await serveApp(app);
	port = served.port;
	close = served.close;
});
afterAll(async () => {
	await close();
});
beforeEach(async () => {
	await scratch().pool.query("delete from sites");
});

const hex = (n = 6) => randomBytes(n).toString("hex");

interface Reply {
	status: number;
	text: string;
	// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
	json: any;
	headers: Record<string, string | string[] | undefined>;
}

async function call(
	method: string,
	path: string,
	body?: unknown,
	rawBody?: string,
): Promise<Reply> {
	const payload =
		rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
	const res = await get(port, path, {
		method,
		headers:
			payload === undefined
				? {}
				: {
						"content-type": "application/json",
						"content-length": String(Buffer.byteLength(payload)),
					},
		...(payload === undefined ? {} : { body: payload }),
	});
	const text = res.body.toString();
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { status: res.status, text, json, headers: res.headers };
}

const base = (extra: Record<string, unknown> = {}) => ({
	name: "Example",
	slug: `s-${hex()}`,
	hostnames: [`${hex()}.example.test`],
	...extra,
});

async function create(extra: Record<string, unknown> = {}) {
	const res = await call("POST", "/v1/sites", base(extra));
	expect(res.status, res.text).toBe(201);
	return res.json;
}

function expectError(res: Reply, status: number, code: string) {
	expect(res.status, res.text).toBe(status);
	expect(errorBodySchema.safeParse(res.json).success).toBe(true);
	expect(res.json.error.code).toBe(code);
	expect(res.json.error.request_id).toBe(res.headers["x-request-id"]);
}

const siteCount = async () =>
	Number(
		(await scratch().pool.query("select count(*) from sites")).rows[0].count,
	);
const hostnameCount = async () =>
	Number(
		(await scratch().pool.query("select count(*) from site_hostnames")).rows[0]
			.count,
	);

describe("identity choice #99", () => {
	it("defaults to cookieless, requires Extended and refuses invalid durations and internal fields", async () => {
		const p = await create();
		expect
			.soft(p.settings)
			.toMatchObject({ identity_mode: "cookieless", cookie_lifetime: "P13M" });
		const path = `/v1/sites/${p.id}`;
		for (const settings of [
			{ identity_mode: "persistent" },
			{ cookie_lifetime: "P2D" },
			{ identity_generation: "test" },
			{ identity_mode: "invalid" },
			{ cookie_lifetime: "P13M1D" },
		]) {
			expect((await call("PATCH", path, { settings })).status).toBe(400);
			expect((await call("POST", "/v1/sites", base({ settings }))).status).toBe(
				400,
			);
		}
		expect(
			(await call("PATCH", path, { settings: { identity_mode: "cookieless" } }))
				.status,
		).toBe(200);
	});
	it("explains the duration cap without echoing input", async () => {
		const result = await call(
			"POST",
			"/v1/sites",
			base({
				settings: {
					analytics_mode: "extended",
					identity_mode: "persistent",
					cookie_lifetime: "P13M1D",
				},
			}),
		);
		expectError(result, 400, "validation_failed");
		expect(result.json.error.fields).toContain("settings.cookie_lifetime");
		expect(result.text).not.toContain("P13M1D");
		expect(result.json.error.message).toMatch(/13 calendar months/);
	});
	it("rejects malformed stored policy even after unrelated changes", async () => {
		const site = await create({
			settings: { analytics_mode: "extended", identity_mode: "persistent" },
		});
		const store = new PgSiteStore(scratch().pool);
		await scratch().pool.query(
			"update sites set settings=settings || '{\"cookie_lifetime\":null}'::jsonb where id=$1",
			[site.id],
		);
		expect((await store.get(site.id))?.identityGeneration).toBeNull();
		const changed = await store.update(site.id, {
			settings: { cookie_lifetime: "P10D" },
		});
		expect(changed?.identityGeneration).toBeNull();
		expect(changed?.settings.identity_mode).toBe("cookieless");
	});
	it("persists choices without exposing the generation and rotates it on meaningful changes", async () => {
		const id = await create({
			settings: {
				analytics_mode: "extended",
				identity_mode: "persistent",
				cookie_lifetime: "P13M",
				require_consent: true,
			},
		});
		const path = `/v1/sites/${id.id}`;
		const read = async () =>
			(await new PgSiteStore(scratch().pool).get(id.id))?.identityGeneration;
		const patch = async (settings: object) => {
			const result = await call("PATCH", path, { settings });
			expect(result.status).toBe(200);
			expect(result.text).not.toContain("generation");
			return result.json.settings;
		};
		const before = await read();
		expect(before).toMatch(/^[a-f0-9-]{36}$/);
		expect(JSON.stringify(id)).not.toContain(String(before));
		expect(
			await patch({
				strict: true,
				identity_mode: "persistent",
				cookie_lifetime: "P13M",
			}),
		).toMatchObject({ identity_mode: "persistent", cookie_lifetime: "P13M" });
		expect(await read()).toBe(before);
		expect(
			(await call("PATCH", path, { settings: { cookie_lifetime: "P13M1D" } }))
				.status,
		).toBe(400);
		expect(await read()).toBe(before);
		let prior = before;
		for (const fields of [
			{ cookie_lifetime: "P10D" },
			{ require_consent: false },
			{ respect_gpc: false },
		]) {
			expect(await patch(fields)).toMatchObject(fields);
			const current = await read();
			expect(current).toBeTruthy();
			expect(current).not.toBe(prior);
			prior = current;
		}
		await patch({ identity_mode: "cookieless" });
		expect(await read()).toBeNull();
		await patch({ identity_mode: "persistent" });
		expect(await read()).not.toBe(prior);
		expect((await call("GET", path)).json.settings).toMatchObject({
			identity_mode: "persistent",
			cookie_lifetime: "P10D",
		});
	});
});
describe("analytics mode #405", () => {
	it("defaults to privacy and locks both modes even on an empty site", async () => {
		const privacy = await create();
		expect(privacy.settings.analytics_mode).toBe("privacy");
		const extended = await create({ settings: { analytics_mode: "extended" } });
		for (const [site, expected, other] of [
			[privacy, "privacy", "extended"],
			[extended, "extended", "privacy"],
		]) {
			const path = `/v1/sites/${site.id}`;
			expect(
				(
					await call("PATCH", path, {
						settings: { require_consent: true, respect_gpc: false },
					})
				).json.settings,
			).toMatchObject({
				analytics_mode: expected,
				require_consent: true,
				respect_gpc: false,
			});
			expect(
				(await call("PATCH", path, { settings: { analytics_mode: expected } }))
					.status,
			).toBe(200);
			const denied = await call("PATCH", path, {
				name: "Changed",
				settings: { analytics_mode: other },
			});
			expectError(denied, 409, "conflict");
			expect(denied.json.error.message).toMatch(/new site/);
			expect((await call("GET", path)).json).toMatchObject({
				name: "Example",
				settings: { analytics_mode: expected },
			});
			const stored = (
				await scratch().pool.query(
					"select analytics_mode, settings from sites where id=$1",
					[site.id],
				)
			).rows[0];
			expect(stored.analytics_mode).toBe(expected);
			expect(stored.settings).not.toHaveProperty("analytics_mode");
		}
	});
	it("refuses incompatible settings on creation and on patch", async () => {
		const site = await create();
		for (const settings of [
			{ trait_keys: ["plan"] },
			{ traits_allow_email: true },
			{ allowed_params: ["ref"] },
			{ stripe: { account_id_from: "client_reference_id" } },
		]) {
			for (const denied of [
				await call("POST", "/v1/sites", base({ settings })),
				await call("PATCH", `/v1/sites/${site.id}`, {
					settings,
					name: "Changed",
				}),
			]) {
				expectError(denied, 400, "validation_failed");
				expect(denied.json.error.message).toMatch(/Privacy/);
			}
		}
		expect((await call("GET", `/v1/sites/${site.id}`)).json.name).toBe(
			"Example",
		);
		expect(await siteCount()).toBe(1);
	});
	it("rejects unknown mode names", async () => {
		expectError(
			await call(
				"POST",
				"/v1/sites",
				base({ settings: { analytics_mode: "unknown" } }),
			),
			400,
			"validation_failed",
		);
	});
});

describe("POST /v1/sites", () => {
	it("creates a site and returns it with a server-made key", async () => {
		const input = base({ name: "My Shop" });
		const res = await call("POST", "/v1/sites", input);
		expect(res.status, res.text).toBe(201);
		expect(res.json).toEqual({
			id: expect.stringMatching(/^[0-9a-f-]{36}$/),
			slug: input.slug,
			name: "My Shop",
			hostnames: input.hostnames,
			site_key: expect.stringMatching(/^mm_[0-9a-f]{32}$/),
			time_zone: "UTC",
			base_currency: "USD",
			settings: {
				excluded_paths: [],
				allowed_params: [],
				stale_after_minutes: 2880,
				attribution_lookback_days: 30,
				attribution_settle_days: 7,
				...DEFAULT_LIMITS,
				...DEFAULT_CHOICES,
			},
			archived_at: null,
			pinned: false,
			demo: false,
			created_at: expect.any(String),
			updated_at: expect.any(String),
		});
		expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
		expect(new Date(res.json.created_at).toString()).not.toBe("Invalid Date");
	});

	it("takes a time zone and a currency, and keeps hostnames in the order given, normalised and without repeats", async () => {
		const a = hex();
		const b = hex();
		const site = await create({
			time_zone: "Europe/Berlin",
			base_currency: "EUR",
			hostnames: [`WWW.${a}.test.`, `${b}.test`, `www.${a}.test`, `${a}.test`],
		});
		expect(site.time_zone).toBe("Europe/Berlin");
		expect(site.base_currency).toBe("EUR");
		expect(site.hostnames).toEqual([`www.${a}.test`, `${b}.test`, `${a}.test`]);
	});

	it("gives every site its own key", async () => {
		const keys = new Set<string>();
		for (let i = 0; i < 5; i++) keys.add((await create()).site_key);
		expect(keys.size).toBe(5);
	});

	it("never takes a key, an id or a time from the client", async () => {
		const m = `mk${hex()}`;
		for (const field of [
			"site_key",
			"id",
			"created_at",
			"updated_at",
			"archived_at",
			"demo",
		]) {
			const res = await call("POST", "/v1/sites", base({ [field]: m }));
			expectError(res, 400, "validation_failed");
			expect(res.text).not.toContain(m);
		}
		expect(await siteCount()).toBe(0);
	});

	it("never lets a client mark a site as demo data, on create or on change", async () => {
		// A real boolean, not a marker string, because that is what a client
		// would try. The mark is read only.
		const refused = await call("POST", "/v1/sites", base({ demo: true }));
		expectError(refused, 400, "validation_failed");
		expect(await siteCount()).toBe(0);
		const site = await create();
		expect(site.demo).toBe(false);
		const patched = await call("PATCH", `/v1/sites/${site.id}`, { demo: true });
		expectError(patched, 400, "validation_failed");
		const stored = await scratch().pool.query("select is_demo from sites");
		expect(stored.rows).toEqual([{ is_demo: false }]);
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.demo).toBe(false);
		const listed = await call("GET", "/v1/sites");
		expect(listed.json.sites[0].demo).toBe(false);
	});

	it("shows a site that is marked as demo data with demo true", async () => {
		const site = await create();
		await scratch().pool.query(
			"update sites set is_demo = true where id = $1",
			[site.id],
		);
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.demo).toBe(true);
		// A change to another field leaves the mark alone.
		const patched = await call("PATCH", `/v1/sites/${site.id}`, {
			name: "Renamed",
		});
		expect(patched.json.demo).toBe(true);
	});

	it("accepts a settings object with no keys and refuses an unknown key", async () => {
		const site = await create({ settings: {} });
		expect(site.settings).toEqual({
			excluded_paths: [],
			allowed_params: [],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
		});
		const m = `mk${hex()}`;
		const res = await call("POST", "/v1/sites", base({ settings: { [m]: 1 } }));
		expectError(res, 400, "validation_failed");
		expect(res.text).not.toContain(m);
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows).toEqual([
			{
				settings: {
					retention_months: 24,
					excluded_paths: [],
					allowed_params: [],
				},
			},
		]);
	});

	it("stores the excluded paths and the extra parameters, and returns them", async () => {
		const site = await create({
			settings: {
				analytics_mode: "extended",
				excluded_paths: ["/admin/*", "/thanks", "/admin/*"],
				allowed_params: ["plan", "promo_code", "plan"],
			},
		});
		expect(site.settings).toEqual({
			excluded_paths: ["/admin/*", "/thanks"],
			allowed_params: ["plan", "promo_code"],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
			analytics_mode: "extended",
		});
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.settings).toEqual(site.settings);
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows[0].settings).toEqual({
			retention_months: 24,
			excluded_paths: ["/admin/*", "/thanks"],
			allowed_params: ["plan", "promo_code"],
		});
	});

	it("changes one setting and keeps the other, and replaces a list whole", async () => {
		const site = await create({
			settings: {
				analytics_mode: "extended",
				excluded_paths: ["/a"],
				allowed_params: ["plan"],
			},
		});
		const one = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { excluded_paths: ["/b/*", "/c"] },
		});
		expect(one.status, one.text).toBe(200);
		expect(one.json.settings).toEqual({
			excluded_paths: ["/b/*", "/c"],
			allowed_params: ["plan"],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
			analytics_mode: "extended",
		});
		const two = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { allowed_params: [] },
		});
		expect(two.json.settings).toEqual({
			excluded_paths: ["/b/*", "/c"],
			allowed_params: [],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
			analytics_mode: "extended",
		});
		const three = await call("PATCH", `/v1/sites/${site.id}`, { name: "New" });
		expect(three.json.settings).toEqual(two.json.settings);
	});

	it("reads a site whose stored settings are the old empty object", async () => {
		const site = await create();
		await scratch().pool.query("update sites set settings = '{}'");
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.settings).toEqual({
			excluded_paths: [],
			allowed_params: [],
			stale_after_minutes: 2880,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
			retention_months: null,
		});
		const path = `/v1/sites/${site.id}`;
		const changed = await call("PATCH", path, {
			archived: true,
			settings: { strict: true },
		});
		expect(changed.json.settings.retention_months).toBeNull();
		const listed = await call("GET", "/v1/sites?include_archived=true");
		expect(listed.json.sites[0].settings.retention_months).toBeNull();
		expectError(
			await call("PATCH", path, { settings: { retention_months: null } }),
			400,
			"validation_failed",
		);
		const stored = async () =>
			(
				await scratch().pool.query("select settings from sites where id=$1", [
					site.id,
				])
			).rows[0].settings;
		expect(await stored()).not.toHaveProperty("retention_months");
		const approved = await call("PATCH", path, {
			settings: { retention_months: 24 },
		});
		expect(approved.json.settings.retention_months).toBe(24);
		expect(await stored()).toMatchObject({
			strict: true,
			retention_months: 24,
		});
	});

	it("gives a site the default stale threshold until it sets one, and stores nothing for the default", async () => {
		const site = await create();
		expect(site.settings.stale_after_minutes).toBe(2880);
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows[0].settings).not.toHaveProperty("stale_after_minutes");
	});

	it("sets the stale threshold on create and on change, and keeps it when a change leaves it out", async () => {
		const site = await create({ settings: { stale_after_minutes: 120 } });
		expect(site.settings.stale_after_minutes).toBe(120);
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows[0].settings.stale_after_minutes).toBe(120);
		const other = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { excluded_paths: ["/a"] },
		});
		expect(other.json.settings).toEqual({
			excluded_paths: ["/a"],
			allowed_params: [],
			stale_after_minutes: 120,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
		});
		const renamed = await call("PATCH", `/v1/sites/${site.id}`, {
			name: "New",
		});
		expect(renamed.json.settings.stale_after_minutes).toBe(120);
		const changed = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { stale_after_minutes: 5 },
		});
		expect(changed.json.settings).toEqual({
			excluded_paths: ["/a"],
			allowed_params: [],
			stale_after_minutes: 5,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
		});
	});

	it("gives a site the default limits on rate until it sets them, stores only what it sets, and keeps them when a change leaves them out (#66)", async () => {
		const site = await create({
			settings: { address_events_per_minute: 1200, site_event_burst: 50 },
		});
		expect(site.settings).toMatchObject({
			...DEFAULT_LIMITS,
			...DEFAULT_CHOICES,
			address_events_per_minute: 1200,
			site_event_burst: 50,
		});
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows[0].settings).toEqual({
			retention_months: 24,
			excluded_paths: [],
			allowed_params: [],
			address_events_per_minute: 1200,
			site_event_burst: 50,
		});
		const changed = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { site_events_per_minute: 60 },
		});
		expect(changed.status, changed.text).toBe(200);
		expect(changed.json.settings).toMatchObject({
			site_events_per_minute: 60,
			site_event_burst: 50,
			address_events_per_minute: 1200,
			address_event_burst: 300,
		});
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.settings).toEqual(changed.json.settings);
	});

	it("accepts the bounds of each limit on rate and refuses what is outside them (#66)", async () => {
		const bounds = {
			site_events_per_minute: [60, 600000],
			site_event_burst: [10, 100000],
			address_events_per_minute: [60, 60000],
			address_event_burst: [10, 3600],
		} as const;
		const site = await create();
		for (const [key, [min, max]] of Object.entries(bounds)) {
			for (const ok of [min, max]) {
				const res = await call("PATCH", `/v1/sites/${site.id}`, {
					settings: { [key]: ok },
				});
				expect(res.status, `${key} ${ok}`).toBe(200);
				expect(res.json.settings[key]).toBe(ok);
			}
			for (const bad of [min - 1, max + 1, 15.5, "60", null]) {
				const res = await call("PATCH", `/v1/sites/${site.id}`, {
					settings: { [key]: bad },
				});
				expectError(res, 400, "validation_failed");
			}
		}
	});

	it("accepts the bounds of each cap on names and keys, stores only a value chosen, and refuses what is outside them (#180)", async () => {
		const site = await create();
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[site.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty("max_event_names");
		expect(stored.rows[0].settings).not.toHaveProperty("max_property_keys");
		for (const key of ["max_event_names", "max_property_keys"]) {
			for (const ok of [1, 10_000]) {
				const res = await call("PATCH", `/v1/sites/${site.id}`, {
					settings: { [key]: ok },
				});
				expect(res.status, `${key} ${ok}`).toBe(200);
				expect(res.json.settings[key]).toBe(ok);
			}
			for (const bad of [0, 10_001, 2.5, "500", null]) {
				const res = await call("PATCH", `/v1/sites/${site.id}`, {
					settings: { [key]: bad },
				});
				expectError(res, 400, "validation_failed");
				expect(res.json.error.fields.join()).toContain(`settings.${key}`);
			}
		}
		const made = await create({
			slug: "capped",
			hostnames: ["capped.test"],
			settings: { max_event_names: 20 },
		});
		expect(made.settings).toMatchObject({
			max_event_names: 20,
			max_property_keys: 1000,
		});
	});

	it("accepts the bounds of the settle window and refuses what is outside them, storing nothing for the default (#24)", async () => {
		const plain = await create();
		expect(plain.settings.attribution_settle_days).toBe(7);
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[plain.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty(
			"attribution_settle_days",
		);
		for (const ok of [1, 90]) {
			const changed = await call("PATCH", `/v1/sites/${plain.id}`, {
				settings: { attribution_settle_days: ok },
			});
			expect(changed.json.settings.attribution_settle_days).toBe(ok);
		}
		for (const bad of [0, -1, 91, 1.5, "7", null, true]) {
			const patched = await call("PATCH", `/v1/sites/${plain.id}`, {
				settings: { attribution_settle_days: bad },
			});
			expectError(patched, 400, "validation_failed");
			expect(patched.json.error.fields.join()).toContain(
				"settings.attribution_settle_days",
			);
		}
	});

	it("accepts the bounds of the lookback window and refuses what is outside them, storing nothing for the default (#18)", async () => {
		const plain = await create();
		expect(plain.settings.attribution_lookback_days).toBe(30);
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[plain.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty(
			"attribution_lookback_days",
		);
		for (const ok of [1, 365]) {
			const changed = await call("PATCH", `/v1/sites/${plain.id}`, {
				settings: { attribution_lookback_days: ok },
			});
			expect(changed.json.settings.attribution_lookback_days).toBe(ok);
		}
		for (const bad of [0, -1, 366, 1.5, "30", null, true]) {
			const patched = await call("PATCH", `/v1/sites/${plain.id}`, {
				settings: { attribution_lookback_days: bad },
			});
			expectError(patched, 400, "validation_failed");
			expect(patched.json.error.fields.join()).toContain(
				"settings.attribution_lookback_days",
			);
		}
	});

	it("persists retention on new demo sites and rejects direct null writes", async () => {
		const sites = new PgSiteStore(scratch().pool);
		const input = {
			slug: "sample",
			name: "Sample",
			hostnames: ["sample.test"],
			timeZone: "UTC",
			baseCurrency: "USD",
		};
		await expect(
			sites.create({ ...input, settings: { retention_months: null } }),
		).rejects.toThrow();
		const demo = await sites.createDemo({
			...input,
			id: randomUUID(),
			siteKey: generateSiteKey(),
			createdAt: new Date(),
		});
		expect(demo.settings.retention_months).toBe(24);
		await expect(
			sites.update(demo.id, { settings: { retention_months: null } }),
		).rejects.toThrow();
		expect((await sites.get(demo.id))?.settings.retention_months).toBe(24);
	});

	it("validates retention on create and update", async () => {
		const site = await create({ settings: { retention_months: 1 } });
		expect(site.settings.retention_months).toBe(1);
		const path = `/v1/sites/${site.id}`;
		expect(
			(await call("PATCH", path, { settings: { retention_months: 120 } })).json
				.settings.retention_months,
		).toBe(120);
		for (const retention_months of [-1, 0, 1.5, 121, true, "12", null]) {
			expectError(
				await call("PATCH", path, { settings: { retention_months } }),
				400,
				"validation_failed",
			);
			expectError(
				await call(
					"POST",
					"/v1/sites",
					base({ settings: { retention_months } }),
				),
				400,
				"validation_failed",
			);
		}
		expect((await call("GET", path)).json.settings.retention_months).toBe(120);
	});
	it("accepts the bounds of the stale threshold and refuses what is outside them", async () => {
		for (const ok of [5, 43200]) {
			const site = await create({ settings: { stale_after_minutes: ok } });
			expect(site.settings.stale_after_minutes).toBe(ok);
		}
		const site = await create();
		for (const bad of [4, 0, -1, 43201, 1.5, "60", null, true]) {
			const created = await call(
				"POST",
				"/v1/sites",
				base({ settings: { stale_after_minutes: bad } }),
			);
			expectError(created, 400, "validation_failed");
			expect(created.json.error.fields.join()).toContain(
				"settings.stale_after_minutes",
			);
			const patched = await call("PATCH", `/v1/sites/${site.id}`, {
				settings: { stale_after_minutes: bad },
			});
			expectError(patched, 400, "validation_failed");
			expect(patched.json.error.fields.join()).toContain(
				"settings.stale_after_minutes",
			);
		}
		expect((await call("GET", `/v1/sites/${site.id}`)).json).toEqual(site);
	});

	const badSettings: [string, Record<string, unknown>][] = [
		["a pattern with no leading slash", { excluded_paths: ["admin"] }],
		["a pattern with a star in the middle", { excluded_paths: ["/a*b"] }],
		["a pattern with a query", { excluded_paths: ["/a?b=1"] }],
		["a pattern with a path parameter", { excluded_paths: ["/a;b"] }],
		["a pattern with a dot segment", { excluded_paths: ["/a/../b"] }],
		["a pattern that is not text", { excluded_paths: [5] }],
		[
			"a pattern over 200 characters",
			{ excluded_paths: [`/${"a".repeat(200)}`] },
		],
		[
			"more than 50 patterns",
			{ excluded_paths: Array.from({ length: 51 }, (_, i) => `/p${i}`) },
		],
		["a list that is not a list", { excluded_paths: "/a" }],
		["a name in capitals", { allowed_params: ["Plan"] }],
		["a name with a dash", { allowed_params: ["a-b"] }],
		["a name that starts with a digit", { allowed_params: ["1a"] }],
		["a name over 32 characters", { allowed_params: ["a".repeat(33)] }],
		["a click id", { allowed_params: ["gclid"] }],
		["another click id", { allowed_params: ["fbclid"] }],
		["a name that is not text", { allowed_params: [1] }],
		[
			"more than 20 names",
			{ allowed_params: Array.from({ length: 21 }, (_, i) => `p${i}`) },
		],
	];

	for (const [label, settings] of badSettings) {
		it(`refuses ${label} with the common error shape, and stores nothing`, async () => {
			const field = Object.keys(settings)[0] as string;
			const create400 = await call("POST", "/v1/sites", base({ settings }));
			expectError(create400, 400, "validation_failed");
			expect(create400.json.error.fields.join()).toContain(`settings.${field}`);
			expect(await siteCount()).toBe(0);
			const site = await create();
			const patch400 = await call("PATCH", `/v1/sites/${site.id}`, {
				settings,
			});
			expectError(patch400, 400, "validation_failed");
			expect(patch400.json.error.fields.join()).toContain(`settings.${field}`);
			expect((await call("GET", `/v1/sites/${site.id}`)).json).toEqual(site);
		});
	}

	const bad: [string, Record<string, unknown>, string][] = [
		["a missing name", { name: undefined }, "name"],
		["an empty name", { name: "  " }, "name"],
		["a name with a control character", { name: "a\u0000b" }, "name"],
		["a name that is not text", { name: 5 }, "name"],
		["a name over 100 characters", { name: "x".repeat(101) }, "name"],
		["a missing slug", { slug: undefined }, "slug"],
		["a slug in capitals", { slug: "My-Site" }, "slug"],
		["a slug with a slash", { slug: "a/b" }, "slug"],
		["a slug over 63 characters", { slug: "a".repeat(64) }, "slug"],
		["no hostnames", { hostnames: [] }, "hostnames"],
		["hostnames that are not a list", { hostnames: "a.test" }, "hostnames"],
		[
			"too many hostnames",
			{ hostnames: Array.from({ length: 51 }, (_, i) => `h${i}.test`) },
			"hostnames",
		],
		[
			"a hostname with a scheme",
			{ hostnames: ["https://example.test"] },
			"hostnames[]",
		],
		[
			"a hostname with a path",
			{ hostnames: ["example.test/shop"] },
			"hostnames[]",
		],
		[
			"a hostname with a port",
			{ hostnames: ["example.test:8080"] },
			"hostnames[]",
		],
		["a wildcard hostname", { hostnames: ["*.example.test"] }, "hostnames[]"],
		[
			"a hostname with a user",
			{ hostnames: ["me@example.test"] },
			"hostnames[]",
		],
		["an address as a hostname", { hostnames: ["203.0.113.9"] }, "hostnames[]"],
		["a hostname that is not text", { hostnames: [7] }, "hostnames[]"],
		["an unknown time zone", { time_zone: "Mars/Olympus" }, "time_zone"],
		["an unknown currency", { base_currency: "XYZ" }, "base_currency"],
		["a currency in lower case", { base_currency: "usd" }, "base_currency"],
	];
	it.each(bad)(
		"refuses %s and names only the field",
		async (_label, patch, field) => {
			const m = `mk${hex()}`;
			const input = base();
			const body: Record<string, unknown> = { ...input, ...patch, extra: m };
			for (const key of Object.keys(body)) {
				if (body[key] === undefined) delete body[key];
			}
			const res = await call("POST", "/v1/sites", body);
			expectError(res, 400, "validation_failed");
			expect(res.json.error.fields).toContain(field);
			expect(res.text).not.toContain(m);
			expect(res.text).not.toContain(input.slug);
			expect(await siteCount()).toBe(0);
			expect(await hostnameCount()).toBe(0);
		},
	);

	it("never echoes a bad value, a bad hostname or an unknown key", async () => {
		const m = `mk${hex()}`;
		const res = await call("POST", "/v1/sites", {
			name: m,
			slug: `Bad ${m}`,
			hostnames: [`https://${m}.test/${m}`],
			time_zone: m,
			base_currency: m,
			[m]: m,
		});
		expectError(res, 400, "validation_failed");
		expect(res.json.error.fields.sort()).toEqual(
			// The unknown key is named by the fixed word, never by itself (#305).
			["(unknown)", "base_currency", "hostnames[]", "slug", "time_zone"].sort(),
		);
		expect(res.text).not.toContain(m);
	});

	it("answers a body that is not JSON with bad_request and stores nothing", async () => {
		const res = await call("POST", "/v1/sites", undefined, "{not json");
		expectError(res, 400, "bad_request");
		expect(await siteCount()).toBe(0);
	});

	it("answers a duplicate slug with 409 conflict, naming the field and not the value", async () => {
		const first = await create();
		const res = await call("POST", "/v1/sites", base({ slug: first.slug }));
		expectError(res, 409, "conflict");
		expect(res.json.error.fields).toEqual(["slug"]);
		expect(res.text).not.toContain(first.slug);
		expect(await siteCount()).toBe(1);
	});

	it("answers a hostname that another site holds with 409 conflict, whatever its case or trailing dot", async () => {
		const first = await create();
		const taken = first.hostnames[0] as string;
		for (const variant of [taken, taken.toUpperCase(), `${taken}.`]) {
			const slug = `s-${hex()}`;
			const res = await call(
				"POST",
				"/v1/sites",
				base({ slug, hostnames: [`${hex()}.example.test`, variant] }),
			);
			expectError(res, 409, "conflict");
			expect(res.json.error.fields).toEqual(["hostnames"]);
			expect(res.text).not.toContain(taken);
			expect(res.text).not.toContain(slug);
		}
		// Nothing of the refused sites was kept, not even their other hostnames.
		expect(await siteCount()).toBe(1);
		expect(await hostnameCount()).toBe(1);
	});

	it("lets exactly one of many racing creates with the same slug win", async () => {
		const slug = `s-${hex()}`;
		const replies = await Promise.all(
			Array.from({ length: 12 }, () =>
				call("POST", "/v1/sites", base({ slug })),
			),
		);
		expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
		for (const r of replies.filter((r) => r.status !== 201)) {
			expectError(r, 409, "conflict");
		}
		expect(await siteCount()).toBe(1);
		expect(await hostnameCount()).toBe(1);
	});

	it("lets exactly one of many racing creates with the same hostname win", async () => {
		const shared = `${hex()}.example.test`;
		const replies = await Promise.all(
			Array.from({ length: 12 }, () =>
				call(
					"POST",
					"/v1/sites",
					base({ hostnames: [shared, `${hex()}.test`] }),
				),
			),
		);
		expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
		for (const r of replies.filter((r) => r.status !== 201)) {
			expectError(r, 409, "conflict");
		}
		expect(await siteCount()).toBe(1);
		expect(await hostnameCount()).toBe(2);
	});

	it("keeps racing creates with overlapping hostnames from deadlocking", async () => {
		const x = `${hex()}.example.test`;
		const y = `${hex()}.example.test`;
		const replies = await Promise.all(
			Array.from({ length: 12 }, (_, i) =>
				call(
					"POST",
					"/v1/sites",
					base({ hostnames: i % 2 === 0 ? [x, y] : [y, x] }),
				),
			),
		);
		expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
		for (const r of replies.filter((r) => r.status !== 201)) {
			expectError(r, 409, "conflict");
		}
	});
});

describe("GET /v1/sites/{id}", () => {
	it("shows one site", async () => {
		const site = await create();
		const res = await call("GET", `/v1/sites/${site.id}`);
		expect(res.status).toBe(200);
		expect(res.json).toEqual(site);
	});

	it("answers 404 for an id nobody holds", async () => {
		const res = await call(
			"GET",
			"/v1/sites/00000000-0000-4000-8000-000000000000",
		);
		expectError(res, 404, "not_found");
	});

	it("answers 400 for an id that is not an id, and never echoes it", async () => {
		const m = `mk${hex()}`;
		const res = await call("GET", `/v1/sites/${m}`);
		expectError(res, 400, "validation_failed");
		expect(res.json.error.fields).toEqual(["id"]);
		expect(res.text).not.toContain(m);
	});

	it("shows an archived site", async () => {
		const site = await create();
		await call("PATCH", `/v1/sites/${site.id}`, { archived: true });
		const res = await call("GET", `/v1/sites/${site.id}`);
		expect(res.status).toBe(200);
		expect(res.json.archived_at).not.toBeNull();
	});
});

describe("GET /v1/sites", () => {
	it("lists sites by name, and is empty on a new install", async () => {
		expect((await call("GET", "/v1/sites")).json).toEqual({ sites: [] });
		await create({ name: "Bravo" });
		await create({ name: "alpha" });
		await create({ name: "Charlie" });
		const res = await call("GET", "/v1/sites");
		expect(res.status).toBe(200);
		expect(res.json.sites.map((s: { name: string }) => s.name)).toEqual([
			"alpha",
			"Bravo",
			"Charlie",
		]);
		expect(res.json.sites[0].site_key).toMatch(/^mm_/);
		expect(res.json.sites[0].hostnames).toHaveLength(1);
	});

	it("sorts by each listed field in each direction", async () => {
		const a = await create({ name: "A", slug: "zz-1" });
		const b = await create({ name: "B", slug: "yy-1" });
		const c = await create({ name: "C", slug: "xx-1" });
		const ids = async (query: string) =>
			(await call("GET", `/v1/sites?${query}`)).json.sites.map(
				(s: { id: string }) => s.id,
			);
		expect(await ids("sort=name&direction=desc")).toEqual([c.id, b.id, a.id]);
		expect(await ids("sort=slug")).toEqual([c.id, b.id, a.id]);
		expect(await ids("sort=slug&direction=desc")).toEqual([a.id, b.id, c.id]);
		expect(await ids("sort=created_at")).toEqual([a.id, b.id, c.id]);
		expect(await ids("sort=created_at&direction=desc")).toEqual([
			c.id,
			b.id,
			a.id,
		]);
		await call("PATCH", `/v1/sites/${a.id}`, { name: "A2" });
		expect(await ids("sort=updated_at&direction=desc")).toEqual([
			a.id,
			c.id,
			b.id,
		]);
	});

	it("takes the sort field from a fixed list and never from the input", async () => {
		const m = `mk${hex()}`;
		for (const query of [
			`sort=${m}`,
			"sort=id%3Bdrop%20table%20sites",
			"sort=site_key",
			"sort=name%20desc",
			"direction=sideways",
			"sort=name&sort=slug",
		]) {
			const res = await call("GET", `/v1/sites?${query}`);
			expectError(res, 400, "validation_failed");
			expect(res.text).not.toContain(m);
		}
		const tables = await scratch().pool.query(
			"select to_regclass('sites') as t",
		);
		expect(tables.rows[0].t).not.toBeNull();
	});

	it("limits the answer, and refuses a limit out of range", async () => {
		for (let i = 0; i < 4; i++) await create({ name: `n${i}` });
		const two = await call("GET", "/v1/sites?limit=2");
		expect(two.json.sites).toHaveLength(2);
		for (const limit of ["0", "-1", "501", "abc", "1.5", ""]) {
			expectError(
				await call("GET", `/v1/sites?limit=${limit}`),
				400,
				"validation_failed",
			);
		}
	});

	it("searches name, slug and hostname, without regard to case", async () => {
		const byName = await create({ name: "Blue Whale Shop" });
		const bySlug = await create({ slug: "plankton-fans" });
		const byHost = await create({ hostnames: ["krill.example.test"] });
		await create({ name: "Other" });
		const ids = async (q: string) =>
			(
				await call("GET", `/v1/sites?q=${encodeURIComponent(q)}`)
			).json.sites.map((s: { id: string }) => s.id);
		expect(await ids("whale")).toEqual([byName.id]);
		expect(await ids("PLANKTON")).toEqual([bySlug.id]);
		expect(await ids("krill.example")).toEqual([byHost.id]);
		expect(await ids("nothing-like-this")).toEqual([]);
		expect((await ids("")).length).toBe(4);
	});

	it("treats the characters of a LIKE pattern as plain text", async () => {
		const pct = await create({ name: "100% real" });
		const under = await create({ name: "a_b" });
		const slash = await create({ name: "c\\d" });
		await create({ name: "100 percent real" });
		await create({ name: "axb" });
		await create({ name: "cxd" });
		const ids = async (q: string) =>
			(
				await call("GET", `/v1/sites?q=${encodeURIComponent(q)}`)
			).json.sites.map((s: { id: string }) => s.id);
		expect(await ids("100%")).toEqual([pct.id]);
		expect(await ids("a_b")).toEqual([under.id]);
		expect(await ids("c\\d")).toEqual([slash.id]);
		expect(await ids("%")).toEqual([pct.id]);
		expect(await ids("_")).toEqual([under.id]);
		expect(await ids("' or 1=1 --")).toEqual([]);
	});

	it("leaves out archived sites unless asked, and finds them by search when asked", async () => {
		const live = await create({ name: "Live one" });
		const old = await create({ name: "Old one" });
		await call("PATCH", `/v1/sites/${old.id}`, { archived: true });
		const ids = async (query: string) =>
			(await call("GET", `/v1/sites?${query}`)).json.sites.map(
				(s: { id: string }) => s.id,
			);
		expect(await ids("")).toEqual([live.id]);
		expect(await ids("include_archived=false")).toEqual([live.id]);
		expect(await ids("include_archived=true")).toEqual([live.id, old.id]);
		expect(await ids("q=old")).toEqual([]);
		expect(await ids("q=old&include_archived=true")).toEqual([old.id]);
		expectError(
			await call("GET", "/v1/sites?include_archived=yes"),
			400,
			"validation_failed",
		);
	});
});

describe("PATCH /v1/sites/{id}", () => {
	it("changes the fields it is given and nothing else", async () => {
		const site = await create();
		const host = `${hex()}.example.test`;
		const res = await call("PATCH", `/v1/sites/${site.id}`, {
			name: "Renamed",
			slug: `n-${hex()}`,
			hostnames: [host.toUpperCase(), `www.${host}`],
			time_zone: "Asia/Tokyo",
			base_currency: "JPY",
		});
		expect(res.status, res.text).toBe(200);
		expect(res.json.name).toBe("Renamed");
		expect(res.json.hostnames).toEqual([host, `www.${host}`]);
		expect(res.json.time_zone).toBe("Asia/Tokyo");
		expect(res.json.base_currency).toBe("JPY");
		expect(res.json.id).toBe(site.id);
		expect(res.json.site_key).toBe(site.site_key);
		expect(res.json.created_at).toBe(site.created_at);
		expect(new Date(res.json.updated_at).getTime()).toBeGreaterThanOrEqual(
			new Date(site.updated_at).getTime(),
		);
		expect((await call("GET", `/v1/sites/${site.id}`)).json).toEqual(res.json);
		const partial = await call("PATCH", `/v1/sites/${site.id}`, {
			name: "Again",
		});
		expect(partial.json.hostnames).toEqual([host, `www.${host}`]);
		expect(partial.json.time_zone).toBe("Asia/Tokyo");
	});

	it("never changes the key, the id or the times, whatever the body says", async () => {
		const site = await create();
		const m = `mk${hex()}`;
		for (const field of [
			"site_key",
			"id",
			"created_at",
			"updated_at",
			"archived_at",
		]) {
			const res = await call("PATCH", `/v1/sites/${site.id}`, { [field]: m });
			expectError(res, 400, "validation_failed");
			expect(res.text).not.toContain(m);
		}
		expect((await call("GET", `/v1/sites/${site.id}`)).json).toEqual(site);
	});

	it("archives and restores, and keeps the data", async () => {
		const site = await create();
		const archived = await call("PATCH", `/v1/sites/${site.id}`, {
			archived: true,
		});
		expect(archived.status).toBe(200);
		expect(new Date(archived.json.archived_at).toString()).not.toBe(
			"Invalid Date",
		);
		// Archiving twice keeps the first time.
		const again = await call("PATCH", `/v1/sites/${site.id}`, {
			archived: true,
		});
		expect(again.json.archived_at).toBe(archived.json.archived_at);
		expect(again.json.hostnames).toEqual(site.hostnames);
		const restored = await call("PATCH", `/v1/sites/${site.id}`, {
			archived: false,
		});
		expect(restored.json.archived_at).toBeNull();
		expect(restored.json.site_key).toBe(site.site_key);
	});

	it("keeps the hostnames of an archived site, so another site cannot take them", async () => {
		const site = await create();
		await call("PATCH", `/v1/sites/${site.id}`, { archived: true });
		const res = await call(
			"POST",
			"/v1/sites",
			base({ hostnames: site.hostnames }),
		);
		expectError(res, 409, "conflict");
	});

	it("changes only the site it names", async () => {
		const one = await create({ name: "One" });
		const two = await create({ name: "Two" });
		const three = await create({ name: "Three" });
		const before = (
			await scratch().pool.query(
				"select * from sites where id <> $1 order by id",
				[one.id],
			)
		).rows;
		const hostsBefore = (
			await scratch().pool.query(
				"select * from site_hostnames where site_id <> $1 order by hostname",
				[one.id],
			)
		).rows;
		await call("PATCH", `/v1/sites/${one.id}`, {
			name: "Changed",
			slug: `c-${hex()}`,
			hostnames: [`${hex()}.example.test`],
			time_zone: "Asia/Tokyo",
			base_currency: "EUR",
			archived: true,
		});
		const after = (
			await scratch().pool.query(
				"select * from sites where id <> $1 order by id",
				[one.id],
			)
		).rows;
		const hostsAfter = (
			await scratch().pool.query(
				"select * from site_hostnames where site_id <> $1 order by hostname",
				[one.id],
			)
		).rows;
		expect(after).toEqual(before);
		expect(hostsAfter).toEqual(hostsBefore);
		expect((await call("GET", `/v1/sites/${two.id}`)).json).toEqual(two);
		expect((await call("GET", `/v1/sites/${three.id}`)).json).toEqual(three);
	});

	it("answers 404 for an unknown site and 400 for a bad id", async () => {
		expectError(
			await call("PATCH", "/v1/sites/00000000-0000-4000-8000-000000000000", {
				name: "x",
			}),
			404,
			"not_found",
		);
		expectError(
			await call("PATCH", "/v1/sites/nope", { name: "x" }),
			400,
			"validation_failed",
		);
	});

	it("refuses an empty body, an unknown key and a bad value, and changes nothing", async () => {
		const site = await create();
		const m = `mk${hex()}`;
		const cases: [Record<string, unknown>, string | null][] = [
			[{}, null],
			[{ [m]: 1 }, null],
			[{ name: "" }, "name"],
			[{ slug: "Bad Slug" }, "slug"],
			[{ hostnames: [] }, "hostnames"],
			[{ hostnames: ["http://x.test"] }, "hostnames[]"],
			[{ hostnames: ["x.test/path"] }, "hostnames[]"],
			[{ hostnames: ["x.test:81"] }, "hostnames[]"],
			[{ hostnames: ["*.x.test"] }, "hostnames[]"],
			[{ time_zone: "Nowhere/Land" }, "time_zone"],
			[{ base_currency: "ZZZ" }, "base_currency"],
			[{ archived: "yes" }, "archived"],
			[{ settings: { [m]: 1 } }, null],
		];
		for (const [body, field] of cases) {
			const res = await call("PATCH", `/v1/sites/${site.id}`, body);
			expectError(res, 400, "validation_failed");
			if (field !== null) expect(res.json.error.fields).toContain(field);
			expect(res.text).not.toContain(m);
		}
		expect((await call("GET", `/v1/sites/${site.id}`)).json).toEqual(site);
	});

	it("answers 409 for a slug or a hostname that another site holds, and changes nothing", async () => {
		const one = await create();
		const two = await create();
		const slug = await call("PATCH", `/v1/sites/${two.id}`, { slug: one.slug });
		expectError(slug, 409, "conflict");
		expect(slug.json.error.fields).toEqual(["slug"]);
		expect(slug.text).not.toContain(one.slug);
		const host = await call("PATCH", `/v1/sites/${two.id}`, {
			name: "Never kept",
			hostnames: [`${hex()}.example.test`, one.hostnames[0].toUpperCase()],
		});
		expectError(host, 409, "conflict");
		expect(host.json.error.fields).toEqual(["hostnames"]);
		expect(host.text).not.toContain(one.hostnames[0]);
		expect((await call("GET", `/v1/sites/${two.id}`)).json).toEqual(two);
		expect((await call("GET", `/v1/sites/${one.id}`)).json).toEqual(one);
	});

	it("lets a site keep its own slug and hostnames", async () => {
		const site = await create();
		const res = await call("PATCH", `/v1/sites/${site.id}`, {
			slug: site.slug,
			hostnames: site.hostnames,
			name: "Same",
		});
		expect(res.status, res.text).toBe(200);
	});

	it("frees a hostname a site gives up, for another site to take", async () => {
		const one = await create();
		const freed = one.hostnames[0] as string;
		await call("PATCH", `/v1/sites/${one.id}`, {
			hostnames: [`${hex()}.example.test`],
		});
		const res = await call("POST", "/v1/sites", base({ hostnames: [freed] }));
		expect(res.status, res.text).toBe(201);
	});

	it("lets exactly one of two racing updates take a hostname", async () => {
		const one = await create();
		const two = await create();
		const shared = `${hex()}.example.test`;
		const replies = await Promise.all([
			call("PATCH", `/v1/sites/${one.id}`, { hostnames: [shared] }),
			call("PATCH", `/v1/sites/${two.id}`, { hostnames: [shared] }),
		]);
		expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
		const holders = await scratch().pool.query(
			"select site_id from site_hostnames where hostname = $1",
			[shared],
		);
		expect(holders.rows).toHaveLength(1);
	});

	it("keeps racing updates of one site from leaving it half changed", async () => {
		const site = await create();
		const a = `${hex()}.example.test`;
		const b = `${hex()}.example.test`;
		const replies = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				call("PATCH", `/v1/sites/${site.id}`, {
					hostnames: i % 2 === 0 ? [a] : [b],
					name: i % 2 === 0 ? "even" : "odd",
				}),
			),
		);
		for (const r of replies) expect(r.status, r.text).toBe(200);
		const final = (await call("GET", `/v1/sites/${site.id}`)).json;
		expect(final.hostnames).toHaveLength(1);
		expect(final.hostnames[0]).toBe(final.name === "even" ? a : b);
	});
});

describe("what is stored", () => {
	it("has the listed columns and no more", async () => {
		const columns = await scratch().pool.query(
			"select table_name, column_name from information_schema.columns where table_name in ('sites','site_hostnames') order by 1, 2",
		);
		expect(columns.rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual(
			[
				"site_hostnames.hostname",
				"site_hostnames.position",
				"site_hostnames.site_id",
				"sites.analytics_mode",
				"sites.archived_at",
				"sites.base_currency",
				"sites.collecting_since",
				"sites.created_at",
				"sites.id",
				"sites.is_demo",
				"sites.last_test_event_at",
				"sites.name",
				"sites.pinned_at",
				"sites.sale_grant",
				"sites.settings",
				"sites.site_key",
				"sites.slug",
				"sites.time_zone",
				"sites.updated_at",
				"sites.workspace_slot",
			],
		);
	});

	it("is guarded by the database itself, not only by the code", async () => {
		const one = await create();
		const two = await create();
		const pool = scratch().pool;
		const code = async (sql: string, values: unknown[]) => {
			try {
				await pool.query(sql, values);
				return "no error";
			} catch (error) {
				return (error as { code?: string }).code;
			}
		};
		// One hostname on two sites.
		expect(
			await code(
				"insert into site_hostnames (hostname, site_id, position) values ($1, $2, 9)",
				[one.hostnames[0], two.id],
			),
		).toBe("23505");
		// One slug twice.
		expect(
			await code("update sites set slug = $1 where id = $2", [
				one.slug,
				two.id,
			]),
		).toBe("23505");
		// One key twice.
		expect(
			await code("update sites set site_key = $1 where id = $2", [
				one.site_key,
				two.id,
			]),
		).toBe("23505");
		// A hostname that is not a host name, and a slug that is not a slug.
		for (const bad of [
			"https://x.test",
			"X.test",
			"a b.test",
			"x.test/p",
			"*.x.test",
			"",
		]) {
			expect(
				await code(
					"insert into site_hostnames (hostname, site_id, position) values ($1, $2, 9)",
					[bad, two.id],
				),
				bad,
			).toBe("23514");
		}
		expect(
			await code("update sites set slug = 'Bad Slug' where id = $1", [two.id]),
		).toBe("23514");
		expect(
			await code("update sites set settings = '[]' where id = $1", [two.id]),
		).toBe("23514");
	});

	it("removes a site's hostnames with the site", async () => {
		await create();
		expect(await hostnameCount()).toBe(1);
		await scratch().pool.query("delete from sites");
		expect(await hostnameCount()).toBe(0);
	});
});

describe("the site key store", () => {
	it("tries another key when one is taken", async () => {
		const keys = ["mm_taken", "mm_taken", "mm_fresh"];
		const store = new PgSiteStore(scratch().pool, () => keys.shift() as string);
		const input = (slug: string) => ({
			slug,
			name: "n",
			hostnames: [`${slug}.example.test`],
			timeZone: "UTC",
			baseCurrency: "USD",
			settings: {},
		});
		const first = await store.create(input("one"));
		const second = await store.create(input("two"));
		expect(first.siteKey).toBe("mm_taken");
		expect(second.siteKey).toBe("mm_fresh");
	});
});

describe("time zone names", () => {
	const accepted = [
		"Asia/Kolkata",
		"Europe/Kyiv",
		"America/Argentina/Buenos_Aires",
		"US/Pacific",
		"UTC",
	];
	it.each(accepted)(
		"accepts %s on create and on update, stored as given",
		async (zone) => {
			const made = await call("POST", "/v1/sites", base({ time_zone: zone }));
			expect(made.status, made.text).toBe(201);
			expect(made.json.time_zone).toBe(zone);
			const other = await create({ time_zone: "Asia/Tokyo" });
			const changed = await call("PATCH", `/v1/sites/${other.id}`, {
				time_zone: zone,
			});
			expect(changed.status, changed.text).toBe(200);
			expect(changed.json.time_zone).toBe(zone);
			const stored = await scratch().pool.query(
				"select time_zone from sites where id = $1",
				[made.json.id],
			);
			expect(stored.rows[0].time_zone).toBe(zone);
		},
	);

	it("works as a stored alias in at time zone", async () => {
		const site = await create({ time_zone: "Asia/Kolkata" });
		const row = await scratch().pool.query(
			"select to_char(timestamptz '2026-01-01 00:00:00+00' at time zone s.time_zone, 'HH24:MI') as t from sites s where s.id = $1",
			[site.id],
		);
		expect(row.rows[0].t).toBe("05:30");
	});

	const refused: [string, string][] = [
		["an unknown name", "Not/AZone"],
		["an empty string", ""],
		["a name with a quote", "Europe/Ber'lin"],
		["a name with a space", "Europe/Ber lin"],
		["a 300 character name", `Europe/${"a".repeat(293)}`],
		["a name in the wrong case", "europe/berlin"],
		["an offset", "+02:00"],
	];
	it.each(refused)(
		"refuses %s with 400 and says nothing of it",
		async (_l, zone) => {
			const before = await siteCount();
			const made = await call("POST", "/v1/sites", base({ time_zone: zone }));
			expectError(made, 400, "validation_failed");
			expect(made.json.error.fields).toEqual(["time_zone"]);
			if (zone.length > 3) expect(made.text).not.toContain(zone);
			expect(await siteCount()).toBe(before);
			const site = await create();
			const changed = await call("PATCH", `/v1/sites/${site.id}`, {
				time_zone: zone,
			});
			expectError(changed, 400, "validation_failed");
			expect(changed.json.error.fields).toEqual(["time_zone"]);
			if (zone.length > 3) expect(changed.text).not.toContain(zone);
			expect((await call("GET", `/v1/sites/${site.id}`)).json.time_zone).toBe(
				"UTC",
			);
		},
	);
});

describe("the privacy choices (#82)", () => {
	it("reads null and true for a site that never chose, and stores nothing for them", async () => {
		const site = await create();
		expect(site.settings).toMatchObject(DEFAULT_CHOICES);
		const stored = await scratch().pool.query("select settings from sites");
		expect(stored.rows[0].settings).not.toHaveProperty("require_consent");
		expect(stored.rows[0].settings).not.toHaveProperty("respect_gpc");
	});

	it("sets them on create and on change, keeps them when a change leaves them out, and sets require_consent back to null", async () => {
		const site = await create({
			settings: { require_consent: false, respect_gpc: false },
		});
		expect(site.settings).toMatchObject({
			require_consent: false,
			respect_gpc: false,
		});
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.settings).toMatchObject({
			require_consent: false,
			respect_gpc: false,
		});
		const renamed = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { stale_after_minutes: 60 },
		});
		expect(renamed.json.settings).toMatchObject({
			require_consent: false,
			respect_gpc: false,
		});
		const back = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { require_consent: null, respect_gpc: true },
		});
		expect(back.status, back.text).toBe(200);
		expect(back.json.settings).toMatchObject(DEFAULT_CHOICES);
		const listed = await call("GET", "/v1/sites");
		expect(listed.json.sites[0].settings).toMatchObject(DEFAULT_CHOICES);
	});

	it("takes require_consent true on create and on change, now that the gate is built (#93)", async () => {
		const res = await call(
			"POST",
			"/v1/sites",
			base({ settings: { require_consent: true } }),
		);
		expect(res.status, res.text).toBe(201);
		expect(res.json.settings.require_consent).toBe(true);
		const site = await create({ settings: { require_consent: false } });
		const patched = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { require_consent: true },
		});
		expect(patched.status, patched.text).toBe(200);
		const shown = await call("GET", `/v1/sites/${site.id}`);
		expect(shown.json.settings.require_consent).toBe(true);
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[site.id],
		);
		expect(stored.rows[0].settings.require_consent).toBe(true);
	});

	it("refuses a value of another type for either", async () => {
		for (const settings of [
			{ require_consent: "false" },
			{ respect_gpc: null },
			{ respect_gpc: "yes" },
		]) {
			const res = await call("POST", "/v1/sites", base({ settings }));
			expectError(res, 400, "validation_failed");
		}
	});
});

describe("declared bots (#57)", () => {
	it("reads count for a site that never chose and stores nothing for it", async () => {
		const site = await create();
		expect(site.settings.declared_bots).toBe("count");
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[site.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty("declared_bots");
	});

	it("stores scored bot settings and replaces threshold overrides as one list", async () => {
		const settings = {
			bots: "stop",
			bot_thresholds: { burst: 9, breadth: 42 },
		};
		const site = await create({ settings });
		expect(site.settings).toMatchObject(settings);
		const path = `/v1/sites/${site.id}`;
		expect(
			(await call("PATCH", path, { settings: { strict: true } })).json.settings,
		).toMatchObject(settings);
		const changed = await call("PATCH", path, {
			settings: { bot_thresholds: { speed: 82 } },
		});
		expect(changed.json.settings.bot_thresholds).toEqual({ speed: 82 });
		expect(changed.json.settings.bots).toBe("stop");
		expect(
			(
				await call("PATCH", path, {
					settings: { bot_thresholds: {}, bots: "keep" },
				})
			).json.settings.bot_thresholds,
		).toEqual({});
	});
	it("sets drop on create and on change, keeps it when a change leaves it out, and reads an unknown stored value as count", async () => {
		const site = await create({ settings: { declared_bots: "drop" } });
		expect(site.settings.declared_bots).toBe("drop");
		const kept = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { stale_after_minutes: 60 },
		});
		expect(kept.json.settings.declared_bots).toBe("drop");
		const back = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { declared_bots: "count" },
		});
		expect(back.json.settings.declared_bots).toBe("count");
		await scratch().pool.query(
			`update sites set settings = settings || '{"declared_bots": "unknown"}' where id = $1`,
			[site.id],
		);
		expect(
			(await call("GET", `/v1/sites/${site.id}`)).json.settings.declared_bots,
		).toBe("count");
	});

	it("stores keep and still rejects unknown values by field only (#213)", async () => {
		const site = await create({ settings: { declared_bots: "keep" } });
		expect(
			(await call("GET", `/v1/sites/${site.id}`)).json.settings.declared_bots,
		).toBe("keep");
		const res = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { declared_bots: "other-mode" },
		});
		expectError(res, 400, "validation_failed");
		expect(res.json.error.fields).toEqual(["settings.declared_bots"]);
		expect(res.text).not.toContain("other-mode");
	});
});

describe("strict mode (#192)", () => {
	it("reads false for a site that never chose and stores nothing for it", async () => {
		const site = await create();
		expect(site.settings.strict).toBe(false);
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[site.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty("strict");
	});

	it("sets it on create and on change, and keeps it when a change leaves it out", async () => {
		const site = await create({ settings: { strict: true } });
		expect(site.settings.strict).toBe(true);
		const kept = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { stale_after_minutes: 60 },
		});
		expect(kept.json.settings.strict).toBe(true);
		const off = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { strict: false },
		});
		expect(off.json.settings.strict).toBe(false);
		expect(
			(await call("GET", `/v1/sites/${site.id}`)).json.settings.strict,
		).toBe(false);
	});

	it("refuses a value that is not true or false, naming the field only", async () => {
		const site = await create();
		const res = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { strict: "yes" },
		});
		expectError(res, 400, "validation_failed");
		expect(res.json.error.fields).toEqual(["settings.strict"]);
		expect(res.text).not.toContain("yes");
	});
});

describe("the traits of an identify (#178)", () => {
	it("reads no trait keys and no email for a site that never chose, and stores nothing for them", async () => {
		const site = await create();
		expect(site.settings).toMatchObject({
			trait_keys: [],
			traits_allow_email: false,
		});
		const stored = await scratch().pool.query(
			"select settings from sites where id = $1",
			[site.id],
		);
		expect(stored.rows[0].settings).not.toHaveProperty("trait_keys");
		expect(stored.rows[0].settings).not.toHaveProperty("traits_allow_email");
	});

	it("sets them on create and on change, keeps a list once in the order given, replaces it whole, and keeps them when a change leaves them out", async () => {
		const site = await create({
			settings: {
				analytics_mode: "extended",
				trait_keys: ["plan", "seats", "plan"],
			},
		});
		expect(site.settings).toMatchObject({
			trait_keys: ["plan", "seats"],
			traits_allow_email: false,
		});
		const changed = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { trait_keys: ["company"], traits_allow_email: true },
		});
		expect(changed.status, changed.text).toBe(200);
		expect(changed.json.settings).toMatchObject({
			trait_keys: ["company"],
			traits_allow_email: true,
		});
		const kept = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { stale_after_minutes: 60 },
		});
		expect(kept.json.settings).toMatchObject({
			trait_keys: ["company"],
			traits_allow_email: true,
		});
		const cleared = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { trait_keys: [] },
		});
		expect(cleared.json.settings.trait_keys).toEqual([]);
	});

	it("takes 20 keys of up to 64 characters and refuses more, a key with a control character, an empty key and a value of another type, naming the field only", async () => {
		const site = await create({ settings: { analytics_mode: "extended" } });
		const twenty = Array.from({ length: 20 }, (_, i) => `k${i}`);
		const ok = await call("PATCH", `/v1/sites/${site.id}`, {
			settings: { trait_keys: [...twenty.slice(1), "x".repeat(64)] },
		});
		expect(ok.status, ok.text).toBe(200);
		for (const settings of [
			{ trait_keys: [...twenty, "planted_extra_key"] },
			{ trait_keys: ["planted\u0007key"] },
			{ trait_keys: [""] },
			{ trait_keys: ["x".repeat(65)] },
			{ trait_keys: "plan" },
			{ traits_allow_email: "yes" },
			{ traits_allow_email: null },
		]) {
			const res = await call("PATCH", `/v1/sites/${site.id}`, { settings });
			expectError(res, 400, "validation_failed");
			expect(res.json.error.fields.join()).toMatch(
				/settings\.(trait_keys|traits_allow_email)/,
			);
			expect(res.text).not.toContain("planted");
		}
	});
});

it("stores the dashboard default kinds through partial edits and falls back on invalid legacy data (#116)", async () => {
	const site = await create({
		settings: { default_kinds: ["person", "agent"] },
	});
	const path = `/v1/sites/${site.id}`;
	expect(site.settings.default_kinds).toEqual(["person", "agent"]);
	expect(
		(await call("PATCH", path, { settings: { strict: true } })).json.settings
			.default_kinds,
	).toEqual(["person", "agent"]);
	await call("PATCH", path, { settings: { default_kinds: ["bot"] } });
	expect((await call("GET", path)).json.settings.default_kinds).toEqual([
		"bot",
	]);
	await scratch().pool.query(
		`update sites set settings=settings || '{"default_kinds":["bad"]}' where id=$1`,
		[site.id],
	);
	expect((await call("GET", path)).json.settings.default_kinds).toEqual([
		"person",
	]);
});
