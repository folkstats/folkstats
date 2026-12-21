import { randomBytes } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import type { ActorListQuery, ActorRow } from "../store/event-store.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";
import { cursorKey, encodeCursor, fingerprint } from "./cursor.js";

/**
 * The actors route (#68) against a store that records what it is asked. No
 * database. What the rows are is `actors.itest.ts`'s job. This file holds
 * what the route decides before and after the store: the defaults, the
 * refusals, the time a list is taken at and the cursor.
 */

const NOW = "2026-11-20T12:00:00.000Z";
/** The route takes a list five seconds before the clock (see the route). */
const AS_OF = "2026-11-20T11:59:55.000Z";

const row = (over: Partial<ActorRow> = {}): ActorRow => ({
	type: "user",
	actor: "u-alice",
	kind: "person",
	firstSeen: new Date("2026-11-10T09:00:00Z"),
	lastSeen: new Date("2026-11-12T08:00:00Z"),
	sessions: 2,
	firstSource: { channel: "search", source: "google" },
	shared: false,
	key: {
		sessions: 2,
		lastSeen: "1762934400000000",
		type: "user",
		actor: "u-alice",
	},
	...over,
});

async function boot(
	options: { rows?: ActorRow[]; hasMore?: boolean; now?: () => Date } = {},
) {
	const store = fakeStore();
	const seen: ActorListQuery[] = [];
	store.listActors = async (query) => {
		seen.push(query);
		return {
			from: new Date("2026-11-14T00:00:00Z"),
			to: new Date("2026-11-21T00:00:00Z"),
			rows: options.rows ?? [],
			hasMore: options.hasMore ?? false,
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		};
	};
	const sites = fakeSiteStore("extended");
	const base = {
		hostnames: [] as string[],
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
				encryptionKey,
				now: options.now ?? (() => new Date(NOW)),
			}),
		),
	);
	const call = async (body: unknown, siteId = site.id) => {
		const payload = typeof body === "string" ? body : JSON.stringify(body);
		const res = await get(served.port, `/v1/sites/${siteId}/query/actors`, {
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
		key: cursorKey(encryptionKey),
		close: served.close,
	};
}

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
	it("lists by last seen, newest first, 25 to a page, with no filter, taken five seconds before the clock", async () => {
		const ctx = await boot();
		const reply = await ctx.call({ range: { preset: "7d" } });
		expect(reply.status, reply.text).toBe(200);
		const query = ctx.seen[0] as ActorListQuery;
		expect(query.siteId).toBe(ctx.site.id);
		expect(query.timeZone).toBe("UTC");
		expect(query.range).toEqual({
			startDate: "2026-11-14",
			endDate: "2026-11-21",
		});
		expect(query.sort).toBe("last_seen");
		expect(query.direction).toBe("desc");
		expect(query.limit).toBe(25);
		expect(query.filters).toEqual([]);
		// People only, when no filter names a kind (#249).
		expect(query.kinds).toEqual(["person"]);
		expect(query.hasEvent).toBeNull();
		expect(query.identified).toBeNull();
		expect(query.paid).toBeNull();
		expect(query.after).toBeNull();
		expect(query.asOf.toISOString()).toBe(AS_OF);
		expect(reply.json.as_of).toBe(AS_OF);
		expect(reply.json.rows).toEqual([]);
		expect(reply.json.next_cursor).toBeNull();
		expect(reply.json.limit).toBe(25);
		await ctx.close();
	});

	it("passes the filters, the event, identified, paid and the sort through", async () => {
		const ctx = await boot();
		const reply = await ctx.call({
			range: { from: "2026-11-10", to: "2026-11-12" },
			filters: [
				{ dimension: "country", operator: "eq", value: "DK" },
				{ dimension: "device", operator: "eq", value: "mobile" },
				{ dimension: "channel", operator: "eq", value: "search" },
				{ dimension: "utm_campaign", operator: "in", values: ["a", "b"] },
			],
			has_event: "signup",
			identified: true,
			paid: true,
			sort: "sessions",
			direction: "asc",
			limit: 100,
		});
		expect(reply.status, reply.text).toBe(200);
		const query = ctx.seen[0] as ActorListQuery;
		expect(query.range).toEqual({
			startDate: "2026-11-10",
			endDate: "2026-11-13",
		});
		expect(reply.json.country_lookup.status).toBe("unconfigured");
		expect(query.filters).toEqual([
			{
				dimension: "country",
				propertyKey: null,
				operator: "eq",
				values: ["DK"],
			},
			{
				dimension: "device",
				propertyKey: null,
				operator: "eq",
				values: ["mobile"],
			},
			{
				dimension: "channel",
				propertyKey: null,
				operator: "eq",
				values: ["search"],
			},
			{
				dimension: "utm_campaign",
				propertyKey: null,
				operator: "in",
				values: ["a", "b"],
			},
		]);
		expect(query.hasEvent).toBe("signup");
		expect(query.identified).toBe(true);
		expect(query.paid).toBe(true);
		expect(query.sort).toBe("sessions");
		expect(query.direction).toBe("asc");
		expect(query.limit).toBe(100);
		await ctx.close();
	});

	it("answers each row with no free text but the user id, which is passed as it is", async () => {
		const hostile = "<img src=x onerror=alert(1)>‮";
		const ctx = await boot({
			rows: [
				row({ actor: hostile, key: { ...row().key, actor: hostile } }),
				row({
					type: "visitor",
					actor: "03".repeat(16),
					sessions: 1,
					firstSource: null,
					shared: true,
				}),
			],
		});
		const reply = await ctx.call({ range: { preset: "7d" } });
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.rows[0]).toEqual({
			actor: hostile,
			type: "user",
			kind: "person",
			first_seen: "2026-11-10T09:00:00.000Z",
			last_seen: "2026-11-12T08:00:00.000Z",
			sessions: 2,
			first_source: { channel: "search", source: "google" },
			shared: false,
		});
		expect(Object.keys(reply.json.rows[1]).sort()).toEqual([
			"actor",
			"first_seen",
			"first_source",
			"kind",
			"last_seen",
			"sessions",
			"shared",
			"type",
		]);
		expect(reply.json.rows[1].shared).toBe(true);
		expect(reply.json.rows[1].first_source).toBeNull();
		await ctx.close();
	});
});

describe("the kind (#249)", () => {
	it("passes the kinds that pass every filter on kind, and no such filter as a filter", async () => {
		const ctx = await boot();
		for (const [filters, kinds] of [
			[[{ dimension: "kind", operator: "eq", value: "crawler" }], ["crawler"]],
			[
				[{ dimension: "kind", operator: "in", values: ["bot", "person"] }],
				["person", "bot"],
			],
			[
				[{ dimension: "kind", operator: "neq", value: "bot" }],
				["person", "agent", "crawler"],
			],
			[
				[
					{ dimension: "kind", operator: "in", values: ["bot", "person"] },
					{ dimension: "kind", operator: "neq", value: "person" },
					{ dimension: "channel", operator: "eq", value: "search" },
				],
				["bot"],
			],
			[
				[
					{ dimension: "kind", operator: "eq", value: "bot" },
					{ dimension: "kind", operator: "eq", value: "person" },
				],
				[],
			],
		] as const) {
			ctx.seen.length = 0;
			const reply = await ctx.call({ range: { preset: "7d" }, filters });
			expect(reply.status, reply.text).toBe(200);
			const query = ctx.seen[0] as ActorListQuery;
			expect(query.kinds).toEqual(kinds);
			expect(query.filters.map((f) => f.dimension)).not.toContain("kind");
		}
		await ctx.close();
	});

	it("answers the kind of each row", async () => {
		const ctx = await boot({ rows: [row({ kind: "crawler" })] });
		const reply = await ctx.call({
			range: { preset: "7d" },
			filters: [{ dimension: "kind", operator: "eq", value: "crawler" }],
		});
		expect(reply.status, reply.text).toBe(200);
		expect(reply.json.rows[0].kind).toBe("crawler");
		await ctx.close();
	});

	it("refuses a kind that is not one and contains, naming fields only", async () => {
		const ctx = await boot();
		for (const [filter, field] of [
			[
				{ dimension: "kind", operator: "eq", value: "robot<script>" },
				"filters[].value",
			],
			[
				{ dimension: "kind", operator: "in", values: ["person", "Person"] },
				"filters[].values",
			],
			[
				{ dimension: "kind", operator: "contains", value: "bot" },
				"filters[].operator",
			],
		] as const) {
			const error = refusal(
				await ctx.call({ range: { preset: "7d" }, filters: [filter] }),
			);
			expect(error.message).toBe(
				"A filter on kind takes person, agent, bot or crawler, with eq, neq or in.",
			);
			expect(error.fields).toEqual([field]);
			expect(JSON.stringify(error)).not.toContain("robot");
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("is refused on a cursor made for other kinds", async () => {
		const ctx = await boot({ rows: [row()], hasMore: true });
		const first = await ctx.call({ range: { preset: "7d" } });
		const cursor = first.json.next_cursor as string;
		const error = refusal(
			await ctx.call({
				range: { preset: "7d" },
				filters: [{ dimension: "kind", operator: "eq", value: "bot" }],
				cursor,
			}),
		);
		expect(error.fields).toEqual(["cursor"]);
		await ctx.close();
	});
});

describe("refusals", () => {
	it("refuses a filter on an event dimension or the exit page, which an actor does not have", async () => {
		const ctx = await boot();
		for (const filter of [
			{ dimension: "page_path", operator: "eq", value: "/" },
			{ dimension: "event_name", operator: "eq", value: "signup" },
			{
				dimension: "event_property",
				property_key: "plan",
				operator: "eq",
				value: "pro",
			},
			{ dimension: "exit_page", operator: "eq", value: "/" },
		]) {
			const error = refusal(
				await ctx.call({ range: { preset: "7d" }, filters: [filter] }),
			);
			expect(error.fields, filter.dimension).toEqual(["filters[].dimension"]);
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("refuses a paid filter that is not true or false, a limit over 100, an unknown sort and an unknown key, naming fields only", async () => {
		const ctx = await boot();
		// An unknown key is refused and, being the client's word, not named.
		// A fixed word stands in its place (#305).
		const unknown = refusal(
			await ctx.call({ range: { preset: "7d" }, spent: true }),
		);
		expect(unknown.fields).toEqual(["(unknown)"]);
		expect(JSON.stringify(unknown)).not.toContain("spent");
		for (const [body, field] of [
			[{ range: { preset: "7d" }, limit: 101 }, "limit"],
			[{ range: { preset: "7d" }, sort: "revenue" }, "sort"],
			[{ range: { preset: "7d" }, has_event: "" }, "has_event"],
			[{ range: { preset: "7d" }, identified: "yes" }, "identified"],
			[{ range: { preset: "7d" }, paid: "yes" }, "paid"],
		] as const) {
			const reply = await ctx.call(body);
			const error = refusal(reply);
			expect(error.fields, JSON.stringify(body)).toContain(field);
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});

	it("refuses a cursor that is not one, naming the field and never the value", async () => {
		const ctx = await boot();
		for (const cursor of [
			"garbage-cursor-text",
			"abc.def",
			`${Buffer.from('{"v":1}').toString("base64url")}.${"A".repeat(43)}`,
		]) {
			const reply = await ctx.call({ range: { preset: "7d" }, cursor });
			const error = refusal(reply);
			expect(error.fields).toEqual(["cursor"]);
			expect(reply.text).not.toContain(cursor);
		}
		expect(ctx.seen).toHaveLength(0);
		await ctx.close();
	});
});

describe("the cursor", () => {
	it("is made from the last row when there is more, and takes the next page from it at the first page's time", async () => {
		const last = row();
		const ctx = await boot({ rows: [last], hasMore: true });
		const body = { range: { preset: "7d" }, limit: 1 };
		const first = await ctx.call(body);
		expect(first.status, first.text).toBe(200);
		const cursor = first.json.next_cursor as string;
		expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
		// The cursor holds no free text a client could read as a field.
		expect(Object.keys(first.json)).not.toContain("offset");
		const second = await ctx.call({ ...body, cursor });
		expect(second.status, second.text).toBe(200);
		const query = ctx.seen[1] as ActorListQuery;
		expect(query.after).toEqual(last.key);
		expect(query.asOf.toISOString()).toBe(AS_OF);
		expect(second.json.as_of).toBe(AS_OF);
		await ctx.close();
	});

	it("keeps the first page's day for a preset, so a list paged across midnight is one list", async () => {
		let clock = new Date("2026-11-20T23:59:59.000Z");
		const ctx = await boot({
			rows: [row()],
			hasMore: true,
			now: () => clock,
		});
		const body = { range: { preset: "today" } };
		const first = await ctx.call(body);
		clock = new Date("2026-11-21T00:10:00.000Z");
		const second = await ctx.call({ ...body, cursor: first.json.next_cursor });
		expect(second.status, second.text).toBe(200);
		expect(ctx.seen[0]?.range).toEqual({
			startDate: "2026-11-20",
			endDate: "2026-11-21",
		});
		expect(ctx.seen[1]?.range).toEqual(ctx.seen[0]?.range);
		await ctx.close();
	});

	it("is null at the end of the list", async () => {
		const ctx = await boot({ rows: [row()], hasMore: false });
		const reply = await ctx.call({ range: { preset: "7d" } });
		expect(reply.json.next_cursor).toBeNull();
		await ctx.close();
	});

	it("is refused for another site, another sort, another direction, other filters or another range", async () => {
		const ctx = await boot({ rows: [row()], hasMore: true });
		const body = { range: { preset: "7d" }, sort: "last_seen" };
		const cursor = (await ctx.call(body)).json.next_cursor as string;
		const changed: unknown[] = [
			{ ...body, sort: "sessions" },
			{ ...body, direction: "asc" },
			{ ...body, range: { preset: "30d" } },
			{ ...body, identified: false },
			{ ...body, paid: true },
			{ ...body, has_event: "signup" },
			{
				...body,
				filters: [{ dimension: "channel", operator: "eq", value: "direct" }],
			},
		];
		for (const other of changed) {
			const reply = await ctx.call({ ...(other as object), cursor });
			const error = refusal(reply);
			expect(error.fields, JSON.stringify(other)).toEqual(["cursor"]);
		}
		const foreign = await ctx.call({ ...body, cursor }, ctx.other.id);
		expect(refusal(foreign).fields).toEqual(["cursor"]);
		// A page size of its own is allowed on any page.
		const smaller = await ctx.call({ ...body, limit: 5, cursor });
		expect(smaller.status, smaller.text).toBe(200);
		await ctx.close();
	});

	it("is refused after the site's time zone changed, so the range of a later page never moves", async () => {
		const ctx = await boot({ rows: [row()], hasMore: true });
		const body = { range: { preset: "7d" } };
		const cursor = (await ctx.call(body)).json.next_cursor as string;
		// The owner moves the site to another zone between two pages. The
		// fake store's update does not take a zone, so the stored site is
		// changed in place, as the real store's update would change its row.
		ctx.site.timeZone = "Pacific/Auckland";
		const reply = await ctx.call({ ...body, cursor });
		expect(refusal(reply).fields).toEqual(["cursor"]);
		expect(ctx.seen).toHaveLength(1);
		await ctx.close();
	});

	it("is refused when it was made with this install's key for another body by hand", async () => {
		const ctx = await boot();
		const cursor = encodeCursor(ctx.key, {
			site: ctx.site.id,
			fingerprint: fingerprint({ something: "else" }),
			asOf: new Date(AS_OF),
			key: row().key,
		});
		const error = refusal(await ctx.call({ range: { preset: "7d" }, cursor }));
		expect(error.fields).toEqual(["cursor"]);
		await ctx.close();
	});
});

describe("the document", () => {
	it("says a visitor id lasts one day, that a cursor holds a site-local cutoff, and that a row counts people unless asked", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, { description: string }>>;
		};
		const description =
			doc.paths["/v1/sites/{id}/query/actors"]?.post?.description ?? "";
		expect(description).toContain(
			"A visitor id lasts one day in the default mode",
		);
		expect(description).toContain("a visitor row is never a returning person");
		expect(description).toContain("every page uses the first cutoff");
		expect(description).toContain("oldest pending event or link for this site");
		expect(description).toContain("another process");
		expect(description).not.toContain("every row comes back exactly once");
		expect(description).toContain("#202");
		expect(description).not.toContain("the one thing a list can miss");
		expect(description).toContain("people only unless a filter on `kind`");
		expect(description).toContain("`paid` keeps the actors who paid");
		expect(description).toContain("`read` scope");
	});
});
