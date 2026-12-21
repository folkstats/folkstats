import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	get,
	ownerSession,
	serveApp,
	testOptions,
} from "../test-helpers.js";

/**
 * The freshness block (#38) on each of the three query routes, with a store
 * that answers a chosen time for the latest event and a clock the test sets.
 * Nothing waits for time to pass.
 */

interface Setup {
	lastEventAt: Date | null;
	lastTestEventAt?: Date | null;
	staleAfterMinutes?: number;
	now: string;
}

async function boot(setup: Setup) {
	const store = fakeStore();
	const point = {
		start: new Date("2026-12-07T00:00:00Z"),
		end: new Date("2026-12-08T00:00:00Z"),
		label: "2026-12-07",
		values: { pageviews: 0 },
	};
	const series = async () => ({
		from: point.start,
		to: point.end,
		points: [point],
		lastEventAt: setup.lastEventAt,
		lastEventAtByKind: {
			browser: setup.lastEventAt,
			server: null,
			request: null,
		},
	});
	store.timeSeries = series;
	store.timeSeriesMany = async (queries) =>
		Promise.all(queries.map(() => series()));
	store.breakdown = async () => ({
		from: point.start,
		to: point.end,
		rows: [],
		hasMore: false,
		lastEventAt: setup.lastEventAt,
		lastEventAtByKind: {
			browser: setup.lastEventAt,
			server: null,
			request: null,
		},
	});
	const sites = fakeSiteStore();
	const site = await sites.create({
		slug: "s",
		name: "S",
		hostnames: ["s.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings:
			setup.staleAfterMinutes === undefined
				? {}
				: { stale_after_minutes: setup.staleAfterMinutes },
	});
	if (setup.lastTestEventAt !== undefined) {
		site.lastTestEventAt = setup.lastTestEventAt;
	}
	const owners = fakeOwnerStore();
	const session = await ownerSession(owners);
	const served = await serveApp(
		createApp(
			testOptions({
				dashboardOrigin: "http://127.0.0.1:9",
				store,
				sites,
				owners,
				now: () => new Date(setup.now),
			}),
		),
	);
	const bodies = {
		totals: { range: { preset: "today" }, metrics: ["pageviews"] },
		timeseries: { range: { preset: "today" }, metrics: ["pageviews"] },
		breakdown: {
			range: { preset: "today" },
			metrics: ["pageviews"],
			dimension: "page_path",
		},
	} as const;
	const call = async (kind: keyof typeof bodies) => {
		const payload = JSON.stringify(bodies[kind]);
		const res = await get(served.port, `/v1/sites/${site.id}/query/${kind}`, {
			method: "POST",
			headers: {
				...session.headers,
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(payload)),
			},
			body: payload,
		});
		return { status: res.status, json: JSON.parse(res.body.toString()) };
	};
	return { call, close: served.close };
}

const ROUTES = ["totals", "timeseries", "breakdown"] as const;

describe("the freshness block on every query route", () => {
	it("is on totals, time series and breakdown, in the same shape", async () => {
		const ctx = await boot({
			lastEventAt: new Date("2026-12-07T11:58:00Z"),
			lastTestEventAt: new Date("2026-12-07T11:59:00Z"),
			staleAfterMinutes: 120,
			now: "2026-12-07T12:00:00Z",
		});
		for (const route of ROUTES) {
			const res = await ctx.call(route);
			expect(res.status, route).toBe(200);
			expect(res.json.freshness, route).toEqual({
				state: "fresh",
				as_of: "2026-12-07T12:00:00.000Z",
				stale_after_minutes: 120,
				last_event_at: "2026-12-07T11:58:00.000Z",
				last_test_event_at: "2026-12-07T11:59:00.000Z",
				kinds: {
					browser: {
						state: "fresh",
						last_event_at: "2026-12-07T11:58:00.000Z",
					},
					server: { state: "never", last_event_at: null },
					request: { state: "never", last_event_at: null },
				},
			});
		}
		await ctx.close();
	});

	it("says never, and not stale, for a site with no event, on every route", async () => {
		const ctx = await boot({
			lastEventAt: null,
			now: "2026-12-07T12:00:00Z",
		});
		for (const route of ROUTES) {
			const res = await ctx.call(route);
			expect(res.json.freshness.state, route).toBe("never");
			expect(res.json.freshness.last_event_at, route).toBeNull();
			expect(res.json.freshness.last_test_event_at, route).toBeNull();
			expect(res.json.freshness.kinds.browser, route).toEqual({
				state: "never",
				last_event_at: null,
			});
			expect(res.json.freshness.stale_after_minutes, route).toBe(2880);
		}
		await ctx.close();
	});

	it("reads a test event as a test event and never as fresh data", async () => {
		const ctx = await boot({
			lastEventAt: null,
			lastTestEventAt: new Date("2026-12-07T11:59:00Z"),
			now: "2026-12-07T12:00:00Z",
		});
		for (const route of ROUTES) {
			const { freshness } = (await ctx.call(route)).json;
			expect(freshness.state, route).toBe("never");
			expect(freshness.last_event_at, route).toBeNull();
			expect(freshness.last_test_event_at, route).toBe(
				"2026-12-07T11:59:00.000Z",
			);
		}
		await ctx.close();
	});

	it("turns stale when the clock moves on, with the same stored time, and the two answers differ", async () => {
		const lastEventAt = new Date("2026-12-07T10:00:00Z");
		const healthy = await boot({
			lastEventAt,
			staleAfterMinutes: 60,
			now: "2026-12-07T10:30:00Z",
		});
		const stale = await boot({
			lastEventAt,
			staleAfterMinutes: 60,
			now: "2026-12-07T13:00:00Z",
		});
		for (const route of ROUTES) {
			const a = (await healthy.call(route)).json.freshness;
			const b = (await stale.call(route)).json.freshness;
			console.log(
				`${route.padEnd(10)} healthy ${a.state} (as of ${a.as_of}) | later ${b.state} (as of ${b.as_of}) | last event ${b.last_event_at}`,
			);
			expect(a.state).toBe("fresh");
			expect(b.state).toBe("stale");
			expect(b.kinds.browser.state).toBe("stale");
			expect(a.last_event_at).toBe(b.last_event_at);
		}
		await healthy.close();
		await stale.close();
	});

	it("uses the site's threshold, and the default for a site that set none", async () => {
		const lastEventAt = new Date("2026-12-07T00:00:00Z");
		const strict = await boot({
			lastEventAt,
			staleAfterMinutes: 5,
			now: "2026-12-07T01:00:00Z",
		});
		const dflt = await boot({ lastEventAt, now: "2026-12-07T01:00:00Z" });
		expect((await strict.call("totals")).json.freshness.state).toBe("stale");
		expect((await dflt.call("totals")).json.freshness.state).toBe("fresh");
		await strict.close();
		await dflt.close();
	});
});
