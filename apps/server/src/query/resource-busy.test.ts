import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { QueryBusyError } from "../store/event-store.js";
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
 * A database that is out of a resource (#157). The store turns an error of
 * SQLSTATE class 53 into `QueryBusyError` with the code (see
 * `pg-event-store-resources.test.ts`). This file holds what every route that
 * reads through the query pool does with it, answer 503 `busy` and log the
 * class and the code, never the statement.
 */

const FIVE_THREE = "53100";
const body = { range: { preset: "7d" }, metrics: ["pageviews"] };

const routes: {
	name: string;
	method: string;
	path: (id: string) => string;
	body?: unknown;
}[] = [
	{
		name: "totals",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/totals`,
		body,
	},
	{
		name: "timeseries",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/timeseries`,
		body,
	},
	{
		name: "breakdown",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/breakdown`,
		body: { range: body.range, metrics: ["sessions"], dimension: "channel" },
	},
	{ name: "live", method: "GET", path: (id) => `/v1/sites/${id}/query/live` },
	{
		name: "actors",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/actors`,
		body: { range: body.range },
	},
	{
		name: "funnel",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/funnel`,
		body: { range: body.range, slug: "join" },
	},
	{
		name: "purchase time",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/purchase-time`,
		body: { range: body.range },
	},
	{
		name: "buyer paths",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/buyer-paths`,
		body: { range: body.range },
	},
	{
		name: "journey",
		method: "POST",
		path: (id) => `/v1/sites/${id}/query/journey`,
		body: { type: "user", actor: "u-alice" },
	},
	{ name: "summary", method: "GET", path: () => "/v1/sites/summary" },
];

describe("a database out of resources", () => {
	for (const route of routes) {
		it(`answers 503 busy from the ${route.name} route and logs the class and the code only`, async () => {
			const statement = "select secret_column from events where x = $1";
			const fail = async () => {
				throw Object.assign(new QueryBusyError(FIVE_THREE), { statement });
			};
			const store = fakeStore();
			Object.assign(store, {
				timeSeriesMany: fail,
				breakdown: fail,
				liveVisitors: fail,
				listActors: fail,
				journey: fail,
				buyerPaths: fail,
				purchaseTime: fail,
				funnel: fail,
				siteActivity: fail,
			});
			const sites = fakeSiteStore("extended");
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
						funnels: {
							get: async () => ({
								slug: "join",
								name: "Join",
								managed_by: "config",
								window_days: 1,
								steps: [{ path: "/" }, { event: "joined" }],
							}),
							list: async () => [],
							create: async () => false,
							replace: async () => false,
							remove: async () => false,
						},
						sites,
						logger,
						owners,
						now: () => new Date("2026-12-07T12:00:00Z"),
					}),
				),
				logger,
			);
			try {
				const res = await get(served.port, route.path(site.id), {
					method: route.method,
					headers: {
						...session.headers,
						"content-type": "application/json",
					},
					...(route.body === undefined
						? {}
						: { body: JSON.stringify(route.body) }),
				});
				const json = JSON.parse(res.body.toString());
				expect(res.status).toBe(503);
				expect(json.error.code).toBe("busy");
				const text = JSON.stringify(lines);
				expect(text).toContain("QueryBusyError");
				expect(text).toContain(FIVE_THREE);
				expect(text).not.toContain("secret_column");
			} finally {
				await served.close();
			}
		});
	}
});
