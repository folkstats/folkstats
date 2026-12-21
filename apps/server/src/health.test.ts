import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { get, requestFromPeer, serveApp, testOptions } from "./test-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function health(probes: {
	database: () => Promise<boolean>;
	dashboard: () => Promise<boolean>;
}) {
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			probes,
			version: "1.2.3",
			commit: "abc1234",
			startedAt: new Date("2026-12-06T10:00:00.000Z"),
		}),
	);
	const served = await serveApp(app);
	cleanups.push(served.close);
	const res = await get(served.port, "/health");
	return { res, json: JSON.parse(res.body.toString()) };
}

describe("GET /health", () => {
	it("reports ok with the version, the commit and the start time", async () => {
		const { res, json } = await health({
			database: async () => true,
			dashboard: async () => true,
		});
		expect(res.status).toBe(200);
		expect(json).toEqual({
			status: "ok",
			version: "1.2.3",
			commit: "abc1234",
			startedAt: "2026-12-06T10:00:00.000Z",
			database: true,
			dashboard: true,
		});
	});

	it("reports a database that does not answer and returns 503", async () => {
		const { res, json } = await health({
			database: async () => false,
			dashboard: async () => true,
		});
		expect(res.status).toBe(503);
		expect(json.status).toBe("degraded");
		expect(json.database).toBe(false);
		expect(json.dashboard).toBe(true);
	});

	it("reports a dashboard that does not answer and returns 503", async () => {
		const { res, json } = await health({
			database: async () => true,
			dashboard: async () => false,
		});
		expect(res.status).toBe(503);
		expect(json.status).toBe("degraded");
		expect(json.dashboard).toBe(false);
	});

	it("treats a probe that throws as down and leaks nothing from the error", async () => {
		const secret = `postgres://metrics:${randomBytes(8).toString("hex")}@db/metrics`;
		const { res, json } = await health({
			database: async () => {
				throw new Error(`connect failed for ${secret}`);
			},
			dashboard: async () => true,
		});
		const body = res.body.toString();
		expect(json.database).toBe(false);
		expect(body).not.toContain(secret);
		expect(body).not.toContain("connect failed");
		expect(body).not.toContain("postgres://");
		expect(Object.keys(json).sort()).toEqual([
			"commit",
			"dashboard",
			"database",
			"startedAt",
			"status",
			"version",
		]);
	});
});

/** Like `health`, with no socket, so the fake timers see only the probes' own. */
async function healthLocal(probes: {
	database: () => Promise<boolean>;
	dashboard: () => Promise<boolean>;
}) {
	const app = createApp(
		testOptions({ dashboardOrigin: "http://127.0.0.1:9", probes }),
	);
	const res = await requestFromPeer(app, "127.0.0.1", "/health", {});
	return { res, json: (await res.json()) as Record<string, unknown> };
}

describe("GET /health while the database is busy (#157)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	// A database with one core that runs four reads answers a trivial query
	// late. That is a busy database, and it is not a dead one.
	it("waits for a database probe that answers after three seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const pending = healthLocal({
			database: () =>
				new Promise<boolean>((resolve) =>
					setTimeout(() => resolve(true), 3_000),
				),
			dashboard: async () => true,
		});
		await vi.advanceTimersByTimeAsync(3_100);
		const { res, json } = await pending;
		expect(json.database).toBe(true);
		expect(res.status).toBe(200);
	});

	it("still answers 503 within four seconds for a database that never answers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let settled = false;
		const pending = healthLocal({
			database: () => new Promise<boolean>(() => {}),
			dashboard: async () => true,
		}).then((value) => {
			settled = true;
			return value;
		});
		await vi.advanceTimersByTimeAsync(3_900);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(200);
		const { res, json } = await pending;
		expect(json.database).toBe(false);
		expect(res.status).toBe(503);
	});

	it("keeps the dashboard's limit at two seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const pending = healthLocal({
			database: async () => true,
			dashboard: () => new Promise<boolean>(() => {}),
		});
		await vi.advanceTimersByTimeAsync(2_100);
		const { res, json } = await pending;
		expect(json.dashboard).toBe(false);
		expect(res.status).toBe(503);
	});
});
