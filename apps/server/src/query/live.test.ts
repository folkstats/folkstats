import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { QueryBusyError, QueryTimeoutError } from "../store/event-store.js";
import {
	captureLogger,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";

/**
 * The read for visitors right now (#33), against a store that records what it
 * is asked. What counts as inside the window on real rows is the integration
 * test's job (`live.itest.ts`). This file holds what the route decides: the
 * window it asks for, the clock it uses, the shape of the answer and the
 * errors.
 */

const NOW = "2026-12-07T12:00:00Z";

async function boot(
	options: {
		visitors?: number;
		lastEventAt?: Date | null;
		fail?: Error;
		countryMonth?: string;
	} = {},
) {
	const store = fakeStore();
	const asked: {
		siteId: string;
		since: Date;
		until: Date;
		countries?: boolean;
	}[] = [];
	// biome-ignore lint/suspicious/noExplicitAny: the method is new and the double is built here
	(store as any).liveVisitors = async (query: (typeof asked)[number]) => {
		asked.push(query);
		if (options.fail) throw options.fail;
		return {
			visitors: options.visitors ?? 0,
			...(query.countries && {
				countries: [{ country: "SE", visitors: 2, recent: 1 }],
			}),
			lastEventAt: options.lastEventAt ?? null,
			lastEventAtByKind: {
				browser: options.lastEventAt ?? null,
				server: null,
				request: null,
			},
		};
	};
	const sites = fakeSiteStore();
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const { logger, lines } = captureLogger();
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				logger,
				owners,
				now: () => new Date(NOW),
				...(options.countryMonth && { countryMonth: options.countryMonth }),
			}),
		),
		logger,
	);
	const call = async (id: string = site.id, method = "GET", suffix = "") => {
		const res = await get(served.port, `/v1/sites/${id}/query/live${suffix}`, {
			method,
			headers: session.headers,
		});
		return { status: res.status, json: JSON.parse(res.body.toString()) };
	};
	return { asked, call, site, sites, lines, close: served.close };
}

describe("visitors right now", () => {
	it.each([
		[undefined, "unconfigured"],
		["2026-11", "current"],
		["2026-10", "stale"],
	] as const)(
		"reports country lookup status only with the Live breakdown (%s)",
		async (month, status) => {
			const ctx = await boot({
				visitors: 2,
				...(month && { countryMonth: month }),
			});
			try {
				for (const suffix of ["", "?countries=false"]) {
					expect(
						(await ctx.call(undefined, "GET", suffix)).json,
					).not.toHaveProperty("country_lookup");
				}
				const reply = await ctx.call(undefined, "GET", "?countries=true");
				expect(reply.json.country_lookup).toEqual({
					month: month ?? null,
					status,
					attribution_url: "https://db-ip.com",
				});
			} finally {
				await ctx.close();
			}
		},
	);

	it("opts into aggregate countries without changing the count-only read", async () => {
		const ctx = await boot({ visitors: 2 });
		try {
			for (const suffix of ["", "?countries=false"]) {
				expect(
					(await ctx.call(undefined, "GET", suffix)).json,
				).not.toHaveProperty("countries");
				expect(ctx.asked.at(-1)).not.toHaveProperty("countries");
			}
			const result = await ctx.call(
				undefined,
				"GET",
				"?countries=true&kinds=person,agent",
			);
			expect(result.json.countries).toEqual([
				{ country: "SE", visitors: 2, recent: 1 },
			]);
			expect(ctx.asked.at(-1)).toMatchObject({
				countries: true,
				kinds: ["person", "agent"],
			});
		} finally {
			await ctx.close();
		}
	});

	it("rejects a malformed country option before any live read", async () => {
		const ctx = await boot();
		try {
			expect((await ctx.call(undefined, "GET", "?countries=yes")).status).toBe(
				400,
			);
			expect(ctx.asked).toHaveLength(0);
		} finally {
			await ctx.close();
		}
	});

	it("asks for the five minutes before the injected clock and answers the count, the window and the freshness", async () => {
		const ctx = await boot({
			visitors: 7,
			lastEventAt: new Date("2026-12-07T11:58:00Z"),
		});
		const res = await ctx.call();
		expect(res.status).toBe(200);
		expect(ctx.asked).toHaveLength(1);
		expect(ctx.asked[0]?.siteId).toBe(ctx.site.id);
		expect(ctx.asked[0]?.since.toISOString()).toBe("2026-12-07T11:55:00.000Z");
		expect(ctx.asked[0]?.until.toISOString()).toBe("2026-12-07T12:00:00.000Z");
		expect(res.json.site_id).toBe(ctx.site.id);
		expect(res.json.visitors).toBe(7);
		expect(res.json.window_seconds).toBe(300);
		expect(res.json.since).toBe("2026-12-07T11:55:00.000Z");
		expect(res.json.until).toBe("2026-12-07T12:00:00.000Z");
		expect(res.json.freshness.state).toBe("fresh");
		expect(res.json.freshness.last_event_at).toBe("2026-12-07T11:58:00.000Z");
		expect(res.json.freshness.as_of).toBe("2026-12-07T12:00:00.000Z");
		await ctx.close();
	});

	it("says never for a site with no event, and a count of zero", async () => {
		const ctx = await boot();
		const res = await ctx.call();
		expect(res.status).toBe(200);
		expect(res.json.visitors).toBe(0);
		expect(res.json.freshness.state).toBe("never");
		await ctx.close();
	});

	it("answers 404 for a site that does not exist, with the one error shape, without reading", async () => {
		const ctx = await boot();
		const res = await ctx.call("00000000-0000-4000-8000-000000000999");
		expect(res.status).toBe(404);
		expect(res.json.error.code).toBe("not_found");
		expect(typeof res.json.error.request_id).toBe("string");
		expect(ctx.asked).toHaveLength(0);
		await ctx.close();
	});

	it("answers 400 for an id that is not a UUID", async () => {
		const ctx = await boot();
		const res = await ctx.call("not-a-uuid");
		expect(res.status).toBe(400);
		expect(res.json.error.code).toBe("validation_failed");
		await ctx.close();
	});

	it("reads an archived site", async () => {
		const ctx = await boot({ visitors: 2 });
		await ctx.sites.update(ctx.site.id, { archived: true });
		const res = await ctx.call();
		expect(res.status).toBe(200);
		expect(res.json.visitors).toBe(2);
		await ctx.close();
	});

	it("answers busy as 503 and a cancelled query as 504, each with the fixed error and a log line by class only", async () => {
		const busy = await boot({ fail: new QueryBusyError() });
		const a = await busy.call();
		expect(a.status).toBe(503);
		expect(a.json.error.code).toBe("busy");
		expect(JSON.stringify(busy.lines)).toContain("QueryBusyError");
		await busy.close();
		const slow = await boot({ fail: new QueryTimeoutError() });
		const b = await slow.call();
		expect(b.status).toBe(504);
		expect(b.json.error.code).toBe("query_timeout");
		await slow.close();
	});

	it("is a read only route, so a POST is refused", async () => {
		const ctx = await boot();
		const res = await ctx.call(undefined, "POST");
		expect(res.status).toBeGreaterThanOrEqual(400);
		expect(ctx.asked).toHaveLength(0);
		await ctx.close();
	});
});

it("passes distinct selected kinds to live reads and preserves the omitted default", async () => {
	const ctx = await boot();
	try {
		expect((await ctx.call()).status).toBe(200);
		expect(ctx.asked[0]).not.toHaveProperty("kinds");
		expect((await ctx.call(undefined, "GET", "?kinds=agent,bot")).status).toBe(
			200,
		);
		expect(ctx.asked[1]).toMatchObject({ kinds: ["agent", "bot"] });
		for (const value of ["bot,bot", "invalid", ""])
			expect((await ctx.call(undefined, "GET", "?kinds=" + value)).status).toBe(
				400,
			);
		expect(ctx.asked).toHaveLength(2);
	} finally {
		await ctx.close();
	}
});
