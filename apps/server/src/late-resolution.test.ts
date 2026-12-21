import { DEFAULT_TIMEOUT_MS } from "@folkstats/cli";
import { describe, expect, it } from "vitest";
import {
	createLateResolution,
	RECOMPUTE_DEADLINE_MS,
} from "./late-resolution.js";
import type { LateResolutionStore } from "./store/revenue-store.js";
import type { Site } from "./store/site-store.js";
import { captureLogger } from "./test-helpers.js";

/**
 * The link trigger of late resolution (#24) with a store that fails. The
 * identify that made the link must not fail with it, and the line it logs
 * holds no id of a user, a session or a site.
 */

const SITE = "6f1e0c9a-2b7d-4c51-9a3e-0d8f6b2c4a17";
const USER = "user-who-must-not-be-logged";
const SESSION = "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";

const site = {
	id: SITE,
	settings: {
		analytics_mode: "extended",
		attribution_lookback_days: 30,
		attribution_settle_days: 7,
	},
} as unknown as Site;

function failing(error: Error & { code?: string }): LateResolutionStore {
	const no = () => Promise.reject(error);
	return {
		afterLink: no,
		settleBatch: no,
		recompute: no,
		countStates: no,
	};
}

describe("the link trigger (#24)", () => {
	it("never throws, and logs a failure with its class and code only", async () => {
		const logs = captureLogger();
		const error = Object.assign(
			new Error(`lock on ${USER} in ${SESSION} at ${SITE}`),
			{ code: "55P03" },
		);
		const late = createLateResolution({
			sites: { get: async () => site, list: async () => [site] },
			store: failing(error),
			logger: logs.logger,
		});
		await expect(
			late.afterLink({
				siteId: SITE,
				userId: USER,
				sessionId: SESSION,
				at: new Date("2026-12-10T10:00:00Z"),
			}),
		).resolves.toBeUndefined();
		expect(logs.lines).toHaveLength(1);
		// Every field but the time the logger adds to each line.
		const { time, ...line } = JSON.parse(logs.lines[0] as string);
		expect(typeof time).toBe("string");
		expect(line).toEqual({
			level: "warn",
			event: "late_resolution_failed",
			error_class: "Error",
			error_code: "55P03",
		});
		for (const secret of [USER, SESSION, SITE]) {
			expect(logs.lines[0]).not.toContain(secret);
		}
	});

	it("skips a Privacy site on a late link and scheduled pass, including after archive", async () => {
		const logs = captureLogger();
		const hidden = {
			...site,
			archivedAt: new Date(),
			settings: { ...site.settings, analytics_mode: "privacy" as const },
		};
		const late = createLateResolution({
			sites: { get: async () => hidden, list: async () => [hidden] },
			store: failing(new Error("Unexpected settlement")),
			logger: logs.logger,
		});
		await late.afterLink({
			siteId: SITE,
			userId: USER,
			sessionId: SESSION,
			at: new Date(),
		});
		expect.soft(logs.lines).toEqual([]);
		expect(await late.settle({ now: new Date() })).toEqual({
			examined: 0,
			changed: 0,
			complete: true,
		});
	});
	it("resolves nothing for a site that is gone", async () => {
		const logs = captureLogger();
		const late = createLateResolution({
			sites: { get: async () => null, list: async () => [] },
			store: failing(new Error("must not be called")),
			logger: logs.logger,
		});
		await late.afterLink({
			siteId: SITE,
			userId: USER,
			sessionId: SESSION,
			at: new Date("2026-12-10T10:00:00Z"),
		});
		expect(logs.lines).toEqual([]);
	});
});

describe("the bound of the recompute (review of #24)", () => {
	it("ends on the server before the CLI stops waiting for its answer", () => {
		// The transaction is ended by Postgres at the deadline, so the answer
		// leaves by then, and a second is left for the request around it.
		expect(RECOMPUTE_DEADLINE_MS + 1_000).toBeLessThan(DEFAULT_TIMEOUT_MS);
	});
});
