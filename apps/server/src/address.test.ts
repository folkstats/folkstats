import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanEventAddress, createExcludedCounter } from "./address.js";
import type { PreparedEvent } from "./ingest.js";
import { captureLogger } from "./test-helpers.js";

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("the excluded event counter", () => {
	it("counts every event and logs at most one line per second, never with a path", () => {
		const { logger, lines } = captureLogger();
		const excluded = createExcludedCounter(logger);
		expect(excluded.count()).toBe(0);
		excluded.note();
		expect(lines).toHaveLength(1);
		for (let i = 0; i < 4; i++) excluded.note();
		expect(lines).toHaveLength(1);
		expect(excluded.count()).toBe(5);
		vi.advanceTimersByTime(1000);
		expect(lines).toHaveLength(2);
		const parsed = lines.map((line) => JSON.parse(line));
		expect(parsed.map((p) => [p.level, p.event, p.count])).toEqual([
			["info", "event_excluded", 1],
			["info", "event_excluded", 4],
		]);
		// Nothing is logged while nothing is dropped.
		vi.advanceTimersByTime(10_000);
		expect(lines).toHaveLength(2);
		// A later one is logged at once, because the interval has passed.
		excluded.note();
		expect(lines).toHaveLength(3);
		expect(excluded.count()).toBe(6);
	});
});

const event = (over: Partial<PreparedEvent>): PreparedEvent => ({
	siteKey: "k",
	type: "pageview",
	name: null,
	url: null,
	referrer: null,
	clickId: false,
	properties: {},
	...over,
});
const settings = { excluded_paths: ["/admin/*"], allowed_params: ["plan"] };

describe("cleanEventAddress", () => {
	it("returns the cleaned fields, and null for an excluded path", () => {
		expect(
			cleanEventAddress(
				event({
					url: "https://A.test:81/p;x?plan=1&gclid=z#f",
					clickId: false,
				}),
				settings,
			)?.address,
		).toEqual({
			hostname: "a.test",
			path: "/p",
			params: { plan: "1" },
			hasClickId: true,
		});
		expect(
			cleanEventAddress(event({ url: "https://a.test/admin/x" }), settings),
		).toBeNull();
	});

	it("takes the click id flag from the event as well", () => {
		expect(
			cleanEventAddress(
				event({ url: "https://a.test/", clickId: true }),
				settings,
			)?.address.hasClickId,
		).toBe(true);
		expect(
			cleanEventAddress(event({ url: null, clickId: true }), settings)?.address,
		).toEqual({ hostname: null, path: null, params: {}, hasClickId: true });
	});

	it("cleans the referrer with the same function and does not hand it on", () => {
		const result = cleanEventAddress(
			event({
				url: "https://a.test/",
				referrer: "https://r.test/p?token=SECRET#f",
			}),
			settings,
		);
		expect(result?.referrer).toEqual({
			hostname: "r.test",
			path: "/p",
			params: {},
			hasClickId: false,
			excluded: false,
		});
		expect(JSON.stringify(result?.address)).not.toMatch(/SECRET|r\.test/);
	});

	it("never throws, whatever the strings hold", () => {
		for (const url of ["", "x", "https://", "\u0000", "https://a.test/%"]) {
			expect(() => cleanEventAddress(event({ url }), settings)).not.toThrow();
		}
	});
});
