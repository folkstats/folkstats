import { randomBytes, randomUUID } from "node:crypto";
import { errorBodySchema, normalizeTrackingPlan } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import type {
	JourneyItem,
	JourneyPosition,
	JourneyQuery,
	StoredTrait,
} from "../store/event-store.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	fakeTrackingPlanStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";
import { cursorKey, encodeCursor, fingerprint } from "./cursor.js";
import { encodeJourneyCursor, journeyCursorKey } from "./journey-cursor.js";

/**
 * The journey route (#74) against a store that records what it is asked. No
 * database. What a journey holds and its order are `journey.itest.ts`'s job.
 * This file holds what the route decides before and after the store: the
 * defaults, the refusals, the time a journey is taken at, the cursor and the
 * marks of the tracking plan.
 */

const NOW = "2026-11-20T12:00:00.000Z";
/** The route takes a journey five seconds before the clock, as the actors list does. */
const AS_OF = "2026-11-20T11:59:55.000Z";
const VISITOR = "0a".repeat(16);

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const POSITION: JourneyPosition = {
	at: "1762765200000000",
	kind: "session",
	id: SESSION_ID,
	step: { at: "1762765800000000", id: "12" },
};

/** A session with a page view and a custom event, and a server event. */
function items(): JourneyItem[] {
	return [
		{
			kind: "session",
			id: SESSION_ID,
			continued: false,
			actorKind: "bot",
			agent: {
				device: "desktop",
				browser: "Firefox",
				browserMajor: 134,
				os: "Linux",
				osMajor: null,
			},
			botVersion: 1,
			botReasons: ["example"],
			automation: ["headless"],
			startedAt: new Date("2026-11-10T09:00:00Z"),
			endedAt: new Date("2026-11-10T09:20:00Z"),
			pageviews: 1,
			events: 2,
			source: {
				channel: "search",
				source: "google",
				referrerHost: "www.google.com",
				utmSource: null,
				utmMedium: null,
				utmCampaign: "winter",
				utmTerm: null,
				utmContent: null,
				landingPage: "/pricing",
			},
			link: {
				userId: "u-alice",
				linkedAt: new Date("2026-11-10T09:10:00Z"),
				proof: "backend",
			},
			steps: [
				{
					id: "11",
					at: new Date("2026-11-10T09:00:00Z"),
					type: "pageview",
					name: null,
					path: "/pricing",
					hostname: "a.test",
					properties: { theme: "dark", width: 1280 },
				},
				{
					id: "12",
					at: new Date("2026-11-10T09:10:00Z"),
					type: "event",
					name: "signup",
					path: "/pricing",
					hostname: "a.test",
					properties: { plan: "pro", seats: 3, trial: true, note: "hi" },
				},
			],
		},
		{
			kind: "server",
			actorKind: "agent",
			id: "13",
			at: new Date("2026-11-10T12:00:00Z"),
			name: "api_call",
			path: null,
			hostname: null,
			properties: { endpoint: "/v1/x" },
		},
	];
}

const PLAN = normalizeTrackingPlan({
	page_properties: { width: { type: "number", description: "Width." } },
	events: {
		signup: {
			description: "A sign-up.",
			properties: {
				plan: { type: "string", description: "The plan." },
				seats: { type: "number", description: "Seats." },
				trial: { type: "boolean", description: "A trial." },
			},
		},
	},
});

async function boot(
	options: {
		items?: JourneyItem[];
		next?: JourneyPosition | null;
		shared?: boolean;
		traits?: StoredTrait[];
		now?: () => Date;
	} = {},
) {
	const store = fakeStore();
	const seen: JourneyQuery[] = [];
	store.journey = async (query) => {
		seen.push(query);
		return {
			shared: options.shared ?? false,
			traits: options.traits ?? [],
			items: options.items ?? [],
			next: options.next ?? null,
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		};
	};
	const sites = fakeSiteStore("extended");
	const base = {
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	};
	const site = await sites.create({
		...base,
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
	});
	const other = await sites.create({
		...base,
		slug: "o",
		name: "O",
		hostnames: ["o.test"],
	});
	const planStore = fakeTrackingPlanStore(sites);
	await planStore.replace(site.id, PLAN);
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const encryptionKey = randomBytes(32).toString("hex");
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				owners,
				planStore,
				encryptionKey,
				now: options.now ?? (() => new Date(NOW)),
			}),
		),
	);
	const call = async (body: unknown, siteId = site.id) => {
		const payload = typeof body === "string" ? body : JSON.stringify(body);
		const res = await get(served.port, `/v1/sites/${siteId}/query/journey`, {
			method: "POST",
			headers: {
				...session.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		return {
			status: res.status,
			text: res.body.toString(),
			// biome-ignore lint/suspicious/noExplicitAny: a test reads whatever came back
			json: JSON.parse(res.body.toString()) as any,
		};
	};
	return {
		seen,
		call,
		site,
		other,
		key: journeyCursorKey(encryptionKey),
		actorsKey: cursorKey(encryptionKey),
		close: served.close,
	};
}

const BAD_CURSOR =
	"This cursor was not made for this journey. Send the same actor as the first page, or start again without a cursor.";

const refusal = (reply: { status: number; json: unknown }) => {
	expect(reply.status).toBe(400);
	expect(errorBodySchema.safeParse(reply.json).success).toBe(true);
	const body = reply.json as {
		error: { code: string; message: string; fields?: string[] };
	};
	expect(body.error.code).toBe("validation_failed");
	return body.error;
};

describe("the defaults", () => {
	it("reads a user's journey, 50 to a page, taken five seconds before the clock", async () => {
		const ctx = await boot();
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.status, reply.text).toBe(200);
		const query = ctx.seen[0] as JourneyQuery;
		expect(query.siteId).toBe(ctx.site.id);
		expect(query.actor).toEqual({ type: "user", userId: "u-alice" });
		expect(query.limit).toBe(50);
		expect(query.after).toBeNull();
		expect(query.asOf.toISOString()).toBe(AS_OF);
		expect(reply.json).toMatchObject({
			site_id: ctx.site.id,
			type: "user",
			actor: "u-alice",
			shared: false,
			as_of: AS_OF,
			traits: [],
			items: [],
			limit: 50,
			next_cursor: null,
		});
		expect(reply.json.freshness.state).toBe("never");
		await ctx.close();
	});

	it("answers a user's traits with their source and time, each value as the same text, markup included (#178)", async () => {
		const markup = `<img src=x onerror="alert(1)"><script>alert('t')</script>`;
		const ctx = await boot({
			traits: [
				{
					key: "plan",
					value: markup,
					source: "browser",
					updatedAt: new Date("2026-12-09T10:00:00.000Z"),
				},
				{
					key: "seats",
					value: "3",
					source: "backend",
					updatedAt: new Date("2026-12-09T09:00:00.000Z"),
				},
			],
		});
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.traits).toEqual([
			{
				key: "plan",
				value: markup,
				source: "browser",
				updated_at: "2026-12-09T10:00:00.000Z",
			},
			{
				key: "seats",
				value: "3",
				source: "backend",
				updated_at: "2026-12-09T09:00:00.000Z",
			},
		]);
		await ctx.close();
	});

	it("reads a visitor's journey by its id in hex, and says when it is shared", async () => {
		const ctx = await boot({ shared: true });
		const reply = await ctx.call({
			type: "visitor",
			actor: VISITOR,
			limit: 200,
		});
		expect(reply.status, reply.text).toBe(200);
		const query = ctx.seen[0] as JourneyQuery;
		expect(query.actor).toEqual({
			type: "visitor",
			visitorId: Buffer.from(VISITOR, "hex"),
		});
		expect(query.limit).toBe(200);
		expect(reply.json.shared).toBe(true);
		expect(reply.json.actor).toBe(VISITOR);
		await ctx.close();
	});
});

describe("the answer", () => {
	it("holds each session with its source, its link and its steps, and each server event, as the store gave them", async () => {
		const ctx = await boot({ items: items() });
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.items).toEqual([
			{
				kind: "session",
				session_id: SESSION_ID,
				continued: false,
				actor_kind: "bot",
				device: "desktop",
				browser: "Firefox",
				browser_major: 134,
				os: "Linux",
				os_major: null,
				bot_rules_version: 1,
				bot_reasons: ["example"],
				automation: ["headless"],
				started_at: "2026-11-10T09:00:00.000Z",
				ended_at: "2026-11-10T09:20:00.000Z",
				pageviews: 1,
				events: 2,
				channel: "search",
				source: "google",
				referrer_host: "www.google.com",
				utm_source: null,
				utm_medium: null,
				utm_campaign: "winter",
				utm_term: null,
				utm_content: null,
				landing_page: "/pricing",
				link: {
					user: "u-alice",
					linked_at: "2026-11-10T09:10:00.000Z",
					proof: "backend",
				},
				steps: [
					{
						type: "pageview",
						event_id: "11",
						at: "2026-11-10T09:00:00.000Z",
						name: null,
						declared: null,
						path: "/pricing",
						hostname: "a.test",
						// By key, in byte order. A page view's are held to the page
						// properties of the plan.
						properties: [
							{ key: "theme", value: "dark", declared: false },
							{ key: "width", value: 1280, declared: true },
						],
					},
					{
						type: "event",
						event_id: "12",
						at: "2026-11-10T09:10:00.000Z",
						name: "signup",
						declared: true,
						path: "/pricing",
						hostname: "a.test",
						properties: [
							{ key: "note", value: "hi", declared: false },
							{ key: "plan", value: "pro", declared: true },
							{ key: "seats", value: 3, declared: true },
							{ key: "trial", value: true, declared: true },
						],
					},
				],
			},
			{
				kind: "server_event",
				actor_kind: "agent",
				event_id: "13",
				at: "2026-11-10T12:00:00.000Z",
				name: "api_call",
				declared: false,
				path: null,
				hostname: null,
				properties: [{ key: "endpoint", value: "/v1/x", declared: false }],
			},
		]);
		await ctx.close();
	});

	it("marks nothing as declared on a site with no plan, and a session with no source or link has null fields", async () => {
		const ctx = await boot({
			items: items().map((item) =>
				item.kind === "session" ? { ...item, source: null, link: null } : item,
			),
		});
		// The other site has no plan.
		const other = await ctx.call(
			{ type: "user", actor: "u-alice" },
			ctx.other.id,
		);
		expect(other.status, other.text).toBe(200);
		const [session, server] = other.json.items;
		expect(session.channel).toBeNull();
		expect(session.landing_page).toBeNull();
		expect(session.link).toBeNull();
		expect(session.steps[1].declared).toBe(false);
		expect(
			session.steps.flatMap((step: { properties: { declared: boolean }[] }) =>
				step.properties.map((p) => p.declared),
			),
		).not.toContain(true);
		expect(server.declared).toBe(false);
		await ctx.close();
	});

	it("marks a property declared only when its value has the declared type", async () => {
		const ctx = await boot({
			items: [
				{
					kind: "server",
					actorKind: "agent",
					id: "1",
					at: new Date("2026-11-10T12:00:00Z"),
					name: "signup",
					path: null,
					hostname: null,
					// `seats` is a number in the plan, `plan` a string and
					// `trial` a boolean.
					properties: { seats: "three", plan: 7, trial: "yes" },
				},
				{
					kind: "server",
					actorKind: "agent",
					id: "2",
					at: new Date("2026-11-10T12:00:01Z"),
					name: "signup",
					path: null,
					hostname: null,
					properties: { seats: 3, plan: "pro", trial: false },
				},
			],
		});
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.items[0].properties).toEqual([
			{ key: "plan", value: 7, declared: false },
			{ key: "seats", value: "three", declared: false },
			{ key: "trial", value: "yes", declared: false },
		]);
		expect(reply.json.items[1].properties).toEqual([
			{ key: "plan", value: "pro", declared: true },
			{ key: "seats", value: 3, declared: true },
			{ key: "trial", value: false, declared: true },
		]);
		await ctx.close();
	});

	it("never takes a name of Object.prototype for a declared event or property", async () => {
		const ctx = await boot({
			items: [
				{
					kind: "server",
					actorKind: "agent",
					id: "1",
					at: new Date("2026-11-10T12:00:00Z"),
					name: "constructor",
					path: null,
					hostname: null,
					properties: { toString: "x", __proto__x: 1 },
				},
			],
		});
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.items[0].declared).toBe(false);
		for (const property of reply.json.items[0].properties) {
			expect(property.declared).toBe(false);
		}
		await ctx.close();
	});
});

describe("refusals", () => {
	it("refuses a visitor id that is not 32 lower case hex characters, naming the field and never the value", async () => {
		const ctx = await boot();
		for (const actor of ["u-alice", "0A".repeat(16), "0a".repeat(15), ""]) {
			const reply = await ctx.call({ type: "visitor", actor });
			const error = refusal(reply);
			expect(error.fields, actor).toEqual(["actor"]);
			if (actor !== "") expect(reply.text).not.toContain(actor);
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("refuses a user id that is empty, too long or holds a control character", async () => {
		const ctx = await boot();
		for (const actor of ["", "u".repeat(257), "u-\u0007bell"]) {
			const error = refusal(await ctx.call({ type: "user", actor }));
			expect(error.fields).toEqual(["actor"]);
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("refuses an unknown type, a limit out of range and an unknown key", async () => {
		const ctx = await boot();
		for (const [body, field] of [
			[{ type: "device", actor: "x" }, "type"],
			[{ type: "user", actor: "u", limit: 0 }, "limit"],
			[{ type: "user", actor: "u", limit: 201 }, "limit"],
			[{ type: "user", actor: "u", limit: 1.5 }, "limit"],
		] as const) {
			const error = refusal(await ctx.call(body));
			expect(error.fields, JSON.stringify(body)).toContain(field);
		}
		const extra = refusal(
			await ctx.call({ type: "user", actor: "u", device: "mobile" }),
		);
		expect(extra.fields).toEqual(["(unknown)"]);
		expect(JSON.stringify(extra)).not.toContain("device");
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("answers 404 for a site that does not exist", async () => {
		const ctx = await boot();
		const reply = await ctx.call({ type: "user", actor: "u" }, randomUUID());
		expect(reply.status).toBe(404);
		expect(reply.json.error.code).toBe("not_found");
		await ctx.close();
	});
});

describe("the cursor", () => {
	it("is made from where the page ended, and takes the next page from there at the first page's time", async () => {
		let clock = new Date(NOW);
		const ctx = await boot({ next: POSITION, now: () => clock });
		const body = { type: "user", actor: "u-alice", limit: 2 };
		const first = await ctx.call(body);
		expect(first.status, first.text).toBe(200);
		const cursor = first.json.next_cursor as string;
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		clock = new Date("2026-11-21T08:00:00.000Z");
		// The page size may change from one page to the next.
		const second = await ctx.call({ ...body, limit: 7, cursor });
		expect(second.status, second.text).toBe(200);
		const query = ctx.seen[1] as JourneyQuery;
		expect(query.after).toEqual(POSITION);
		expect(query.asOf.toISOString()).toBe(AS_OF);
		expect(query.limit).toBe(7);
		expect(second.json.as_of).toBe(AS_OF);
		await ctx.close();
	});

	it("is null at the end of the journey", async () => {
		const ctx = await boot({ next: null, items: items() });
		const reply = await ctx.call({ type: "user", actor: "u-alice" });
		expect(reply.json.next_cursor).toBeNull();
		await ctx.close();
	});

	it("is refused for another site, another actor, a forged text or a cursor of the actors list, with one fixed answer", async () => {
		const ctx = await boot({ next: POSITION });
		const body = { type: "user", actor: "u-alice" };
		const cursor = (await ctx.call(body)).json.next_cursor as string;
		const forged = `${cursor.slice(0, -2)}${cursor.endsWith("AA") ? "BB" : "AA"}`;
		const byHand = encodeJourneyCursor(ctx.key, {
			site: ctx.site.id,
			actor: fingerprint(["user", "u-bob"]),
			asOf: new Date(AS_OF),
			position: POSITION,
		});
		const actors = encodeCursor(ctx.actorsKey, {
			site: ctx.site.id,
			fingerprint: fingerprint(["user", "u-alice"]),
			asOf: new Date(AS_OF),
			key: { sessions: 1, lastSeen: "1", type: "user", actor: "u-alice" },
		});
		const cases: [unknown, string | undefined][] = [
			[{ ...body, cursor }, ctx.other.id],
			[{ type: "user", actor: "u-bob", cursor }, undefined],
			// The same text as a visitor id is another actor.
			[{ type: "visitor", actor: VISITOR, cursor }, undefined],
			[{ ...body, cursor: forged }, undefined],
			[{ ...body, cursor: byHand }, undefined],
			[{ ...body, cursor: actors }, undefined],
			[{ ...body, cursor: "garbage-cursor-text" }, undefined],
		];
		const before = ctx.seen.length;
		for (const [request, siteId] of cases) {
			const reply = await ctx.call(request, siteId);
			const error = refusal(reply);
			expect(error.message).toBe(BAD_CURSOR);
			expect(error.fields).toEqual(["cursor"]);
			expect(reply.text).not.toContain((request as { cursor: string }).cursor);
		}
		expect(ctx.seen).toHaveLength(before);
		await ctx.close();
	});
});

describe("the document", () => {
	it("states the order, the repeat of a cut session, the snapshot, the scope and what comes later", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { description: string }>>;
		};
		const description =
			doc.paths["/v1/sites/{id}/query/journey"]?.post?.description ?? "";
		expect(description).toContain(
			"At the same instant a session comes first, then a server event, then money",
		);
		// Whose money is on a journey (#210).
		expect(description).toContain(
			"never to a visitor id marked as shared before `as_of`",
		);
		expect(description).toContain("#326");
		expect(description).toContain("then by the event id");
		expect(description).toContain("appears again at the top of the next page");
		expect(description).toContain("never by a visitor id");
		expect(description).toContain("#202");
		expect(description).toContain("#50");
		expect(description).toContain("#210");
		expect(description).toContain("`read` scope");
	});
});
