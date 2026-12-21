import { randomBytes } from "node:crypto";
import { errorBodySchema } from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { buildOpenApiDocument } from "../openapi.js";
import type { RevenueRow, RevenueRowsQuery } from "../store/event-store.js";
import {
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	get,
	ownerSession,
	serveApp,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { cursorKey, encodeCursor, fingerprint } from "./cursor.js";
import {
	encodeRevenueRowsCursor,
	revenueRowsCursorKey,
} from "./revenue-cursor.js";

/**
 * The list of a site's revenue rows (#310) against a store that records what
 * it is asked. No database. What the rows are, their order and who owns them
 * is `revenue-rows.itest.ts`'s job. This file holds what the route decides
 * before and after the store: the defaults, the fields it answers and the
 * ones it never answers, the refusals, the scope of a key and the cursor.
 */

const NOW = "2026-12-01T12:00:00.000Z";
const PATH = "/query/revenue/rows";

const row = (over: Partial<RevenueRow> = {}): RevenueRow => ({
	id: "4a3f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e11",
	occurredAt: new Date("2026-10-20T10:00:00.123Z"),
	type: "payment",
	amountMinor: 4900,
	currency: "EUR",
	state: "attributed",
	basis: "session",
	creditedTo: { channel: "search", source: "google" },
	actor: { type: "visitor", id: "0123456789abcdef0123456789abcdef" },
	settledInBase: true,
	amountWithTaxMinor: null,
	amountEstimated: false,
	paymentIssues: [],
	key: {
		at: "1792490400123456",
		id: "4a3f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e11",
	},
	...over,
});

async function boot(
	options: { rows?: RevenueRow[]; hasMore?: boolean; now?: () => Date } = {},
) {
	const store = fakeStore();
	const seen: RevenueRowsQuery[] = [];
	store.listRevenueRows = async (query) => {
		seen.push(query);
		return {
			from: new Date("2026-10-01T04:00:00Z"),
			to: new Date("2026-11-01T04:00:00Z"),
			rows: options.rows ?? [],
			hasMore: options.hasMore ?? false,
			lastEventAt: null,
			lastEventAtByKind: { browser: null, server: null, request: null },
		};
	};
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: {},
	});
	const other = await sites.create({
		slug: "o",
		name: "O",
		hostnames: ["o.test"],
		timeZone: "America/New_York",
		baseCurrency: "EUR",
		settings: {},
	});
	const owners = fakeOwnerStore();
	const keys = fakeKeyStore();
	const session = await ownerSession(owners);
	const encryptionKey = randomBytes(32).toString("hex");
	let clock = options.now ?? (() => new Date(NOW));
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				owners,
				keys,
				encryptionKey,
				now: () => clock(),
			}),
		),
	);
	const call = async (
		body: unknown,
		siteId = site.id,
		headers: Record<string, string> = session.headers,
	) => {
		const payload = JSON.stringify(body);
		const res = await get(served.port, `/v1/sites/${siteId}${PATH}`, {
			method: "POST",
			headers: {
				...headers,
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
		keys,
		encryptionKey,
		setClock: (next: () => Date) => {
			clock = next;
		},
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

const OCTOBER = { range: { from: "2026-10-01", to: "2026-10-31" } };

describe("the list of revenue rows", () => {
	it("asks for live money, the first touch, no filter and 25 rows by default, as of the server's clock", async () => {
		const t = await boot();
		try {
			const res = await t.call(OCTOBER);
			expect(res.status, res.text).toBe(200);
			expect(t.seen).toEqual([
				{
					siteId: t.site.id,
					timeZone: "America/New_York",
					range: { startDate: "2026-10-01", endDate: "2026-11-01" },
					livemode: true,
					touch: "first",
					filters: [],
					baseCurrency: "EUR",
					asOf: new Date(NOW),
					limit: 25,
					after: null,
				},
			]);
			expect(res.json).toMatchObject({
				site_id: t.site.id,
				livemode: true,
				touch: "first",
				as_of: NOW,
				limit: 25,
				rows: [],
				next_cursor: null,
			});
		} finally {
			await t.close();
		}
	});

	it("passes the mode, the touch, the filters and the limit on", async () => {
		const t = await boot();
		try {
			const res = await t.call({
				...OCTOBER,
				mode: "test",
				touch: "last",
				filters: [{ dimension: "source", operator: "in", values: ["a", "b"] }],
				limit: 7,
			});
			expect(res.status, res.text).toBe(200);
			expect(t.seen[0]).toMatchObject({
				livemode: false,
				touch: "last",
				filters: [{ dimension: "source", operator: "in", values: ["a", "b"] }],
				limit: 7,
			});
			expect(res.json).toMatchObject({ livemode: false, touch: "last" });
		} finally {
			await t.close();
		}
	});

	it("answers each row's type, money, time, state, basis, credit, actor and settled flag, and nothing else", async () => {
		const t = await boot({
			rows: [
				row(),
				row({
					id: "5b4f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e12",
					type: "refund",
					amountMinor: 900,
					currency: "HUF",
					state: "no_web_session",
					basis: null,
					creditedTo: null,
					actor: null,
					settledInBase: false,
					amountWithTaxMinor: 1071,
					amountEstimated: true,
					paymentIssues: ["currency_mismatch"],
				}),
			],
		});
		try {
			const res = await t.call(OCTOBER);
			expect(res.status, res.text).toBe(200);
			expect(res.json.rows).toEqual([
				{
					id: "4a3f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e11",
					occurred_at: "2026-10-20T10:00:00.123Z",
					type: "payment",
					amount_minor: 4900,
					currency: "EUR",
					minor_unit_digits: 2,
					attribution_state: "attributed",
					attribution_basis: "session",
					credited_to: { channel: "search", source: "google" },
					actor: { type: "visitor", id: "0123456789abcdef0123456789abcdef" },
					settled_in_base_currency: true,
					amount_with_tax_minor: null,
					amount_estimated: false,
					payment_issues: [],
				},
				{
					id: "5b4f0d6e-5f43-4a4b-9a0a-6b1f1d0c2e12",
					occurred_at: "2026-10-20T10:00:00.123Z",
					type: "refund",
					amount_minor: 900,
					currency: "HUF",
					minor_unit_digits: 2,
					attribution_state: "no_web_session",
					attribution_basis: null,
					credited_to: null,
					actor: null,
					settled_in_base_currency: false,
					amount_with_tax_minor: 1071,
					amount_estimated: true,
					payment_issues: ["currency_mismatch"],
				},
			]);
			// No provider ref, customer, product, settled pair or time of receipt
			// is in the answer, whatever the store held. Whether the reports
			// count a settled amount is a flag, never the amount or its currency.
			for (const word of [
				"provider",
				"customer",
				"subscription",
				"product",
				"settled_amount",
				"settled_currency",
				"received",
				"payment_object",
				"session_id",
			]) {
				expect(res.text).not.toContain(word);
			}
		} finally {
			await t.close();
		}
	});

	it("refuses what it does not take, naming fields only", async () => {
		const t = await boot();
		try {
			for (const body of [
				{},
				{ ...OCTOBER, limit: 0 },
				{ ...OCTOBER, limit: 101 },
				{ ...OCTOBER, mode: "both" },
				{ ...OCTOBER, touch: "middle" },
				{ ...OCTOBER, offset: 25 },
				{ ...OCTOBER, compare: true },
				{
					...OCTOBER,
					filters: [{ dimension: "page_path", operator: "eq", value: "/" }],
				},
				{ range: { from: "2026-10-31", to: "2026-10-01" } },
				{ ...OCTOBER, cursor: "" },
			]) {
				const res = await t.call(body);
				expect(res.status, JSON.stringify(body)).toBe(400);
				expect(res.json.error.code).toBe("validation_failed");
			}
			expect(t.seen).toEqual([]);
		} finally {
			await t.close();
		}
	});

	it("answers 404 for a site that does not exist", async () => {
		const t = await boot();
		try {
			const res = await t.call(OCTOBER, "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b");
			expect(res.status).toBe(404);
		} finally {
			await t.close();
		}
	});
});

describe("the cursor of the list", () => {
	it("gives the next page from the last row, taken at the time of the first page", async () => {
		const t = await boot({ rows: [row()], hasMore: true });
		try {
			const first = await t.call(OCTOBER);
			const cursor = first.json.next_cursor as string;
			expect(cursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
			// The clock moves on, and the second page is still the first page's.
			t.setClock(() => new Date("2026-12-02T09:00:00Z"));
			const second = await t.call({ ...OCTOBER, limit: 5, cursor });
			expect(second.status, second.text).toBe(200);
			expect(t.seen[1]).toMatchObject({
				asOf: new Date(NOW),
				limit: 5,
				after: { at: "1792490400123456", id: row().id },
			});
			expect(second.json.as_of).toBe(NOW);
		} finally {
			await t.close();
		}
	});

	it("has no next page at the end of the list", async () => {
		const t = await boot({ rows: [row()], hasMore: false });
		try {
			expect((await t.call(OCTOBER)).json.next_cursor).toBeNull();
		} finally {
			await t.close();
		}
	});

	it("cuts a preset range at the time of the first page, so a list paged across midnight stays one list", async () => {
		const t = await boot({
			rows: [row()],
			hasMore: true,
			now: () => new Date("2026-12-01T23:59:00-05:00"),
		});
		try {
			const body = { range: { preset: "7d" } };
			const first = await t.call(body);
			t.setClock(() => new Date("2026-12-02T00:30:00-05:00"));
			await t.call({ ...body, cursor: first.json.next_cursor });
			expect(t.seen[1]?.range).toEqual(t.seen[0]?.range);
		} finally {
			await t.close();
		}
	});

	it("is refused for another site, another mode, another range, another touch or other filters", async () => {
		const t = await boot({ rows: [row()], hasMore: true });
		try {
			const cursor = (await t.call(OCTOBER)).json.next_cursor as string;
			for (const other of [
				{ ...OCTOBER, mode: "test" },
				{ range: { from: "2026-09-01", to: "2026-10-31" } },
				{ range: { preset: "30d" } },
				{ ...OCTOBER, touch: "last" },
				{
					...OCTOBER,
					filters: [{ dimension: "channel", operator: "eq", value: "direct" }],
				},
			]) {
				const reply = await t.call({ ...other, cursor });
				expect(refusal(reply).fields, JSON.stringify(other)).toEqual([
					"cursor",
				]);
			}
			const foreign = await t.call({ ...OCTOBER, cursor }, t.other.id);
			expect(refusal(foreign).fields).toEqual(["cursor"]);
			expect(t.seen).toHaveLength(1);
		} finally {
			await t.close();
		}
	});

	it("is refused after the site's time zone changed", async () => {
		const t = await boot({ rows: [row()], hasMore: true });
		try {
			const cursor = (await t.call(OCTOBER)).json.next_cursor as string;
			t.site.timeZone = "Pacific/Auckland";
			expect(refusal(await t.call({ ...OCTOBER, cursor })).fields).toEqual([
				"cursor",
			]);
		} finally {
			await t.close();
		}
	});

	it("refuses a forged cursor, one changed by a byte and one of the actors list, with one message, never echoing it", async () => {
		const t = await boot({ rows: [row()], hasMore: true });
		try {
			const good = (await t.call(OCTOBER)).json.next_cursor as string;
			const [payload, mac] = good.split(".") as [string, string];
			const flipped = `${payload}.${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}`;
			const actors = encodeCursor(cursorKey(t.encryptionKey), {
				site: t.site.id,
				fingerprint: fingerprint(["x"]),
				asOf: new Date(NOW),
				key: { sessions: 1, lastSeen: "1", type: "user", actor: "u" },
			});
			const otherKey = encodeRevenueRowsCursor(
				revenueRowsCursorKey(randomBytes(32).toString("hex")),
				{
					site: t.site.id,
					fingerprint: "x",
					asOf: new Date(NOW),
					key: { at: "1", id: row().id },
				},
			);
			const messages = new Set<string>();
			for (const cursor of ["garbage-text", flipped, actors, otherKey]) {
				const reply = await t.call({ ...OCTOBER, cursor });
				const error = refusal(reply);
				expect(error.fields).toEqual(["cursor"]);
				expect(reply.text).not.toContain(cursor);
				messages.add(error.message);
			}
			expect(messages.size).toBe(1);
			expect(t.seen).toHaveLength(1);
		} finally {
			await t.close();
		}
	});
});

describe("keys", () => {
	it("lets a `read` key read the list, and refuses a key without it or for another site", async () => {
		const t = await boot();
		try {
			const read = await testKey(t.keys, { scopes: ["read"] });
			const revenue = await testKey(t.keys, { scopes: ["revenue", "ingest"] });
			const own = await testKey(t.keys, {
				scopes: ["read"],
				siteId: t.site.id,
			});
			const elsewhere = await testKey(t.keys, {
				scopes: ["read"],
				siteId: t.other.id,
			});
			expect((await t.call(OCTOBER, t.site.id, read.headers)).status).toBe(200);
			expect((await t.call(OCTOBER, t.site.id, own.headers)).status).toBe(200);
			expect((await t.call(OCTOBER, t.site.id, revenue.headers)).status).toBe(
				403,
			);
			expect((await t.call(OCTOBER, t.site.id, elsewhere.headers)).status).toBe(
				404,
			);
		} finally {
			await t.close();
		}
	});
});

describe("the OpenAPI document", () => {
	it("holds the route with its schemas", () => {
		const doc = buildOpenApiDocument() as {
			paths: Record<string, Record<string, unknown>>;
			components: { schemas: Record<string, unknown> };
		};
		expect(doc.paths["/v1/sites/{id}/query/revenue/rows"]?.post).toBeDefined();
		for (const id of ["RevenueRowsQuery", "RevenueRows", "RevenueRow"]) {
			expect(doc.components.schemas[id], id).toBeDefined();
		}
	});
});
