import { describe, expect, it } from "vitest";
import { createAddressWatch } from "./address-watch.js";
import type { LogEntry } from "./log.js";

/**
 * The one-address warning. Nearly all recent events from one address is the
 * sign of a proxy that is not named in METRICS_TRUSTED_PROXIES.
 */
function setup() {
	let now = Date.parse("2026-12-06T10:00:00Z");
	const lines: LogEntry[] = [];
	const watch = createAddressWatch({
		logger: { log: (entry) => lines.push(entry) },
		now: () => now,
	});
	return {
		watch,
		lines,
		tick: (ms: number) => {
			now += ms;
		},
	};
}

const many = (
	watch: { observe(a: string): void },
	address: string,
	n: number,
) => {
	for (let i = 0; i < n; i++) watch.observe(address);
};

describe("the one-address warning", () => {
	it("is not raised with no events", () => {
		expect(setup().watch.state()).toEqual({ raised: false, looked: 0 });
	});

	it("is never raised below the minimum number of events", () => {
		const { watch, lines } = setup();
		many(watch, "172.18.0.1", 49);
		expect(watch.state()).toEqual({ raised: false, looked: 49 });
		expect(lines).toEqual([]);
	});

	it("is raised when the 50th event comes from the same address", () => {
		const { watch } = setup();
		many(watch, "172.18.0.1", 50);
		expect(watch.state()).toEqual({ raised: true, looked: 50 });
	});

	it("is raised at 95 percent and not at 94", () => {
		const a = setup();
		many(a.watch, "198.51.100.1", 5);
		many(a.watch, "172.18.0.1", 95);
		expect(a.watch.state().raised).toBe(true);
		const b = setup();
		many(b.watch, "198.51.100.1", 6);
		many(b.watch, "172.18.0.1", 94);
		expect(b.watch.state().raised).toBe(false);
	});

	it("is not raised when many addresses are seen", () => {
		const { watch } = setup();
		for (let i = 0; i < 200; i++) watch.observe(`198.51.100.${i % 100}`);
		expect(watch.state()).toEqual({ raised: false, looked: 200 });
	});

	it("looks at the last 200 events only, and clears when they stop", () => {
		const { watch } = setup();
		many(watch, "172.18.0.1", 200);
		expect(watch.state()).toEqual({ raised: true, looked: 200 });
		for (let i = 0; i < 10; i++) watch.observe(`203.0.113.${i}`);
		expect(watch.state()).toEqual({ raised: true, looked: 200 });
		for (let i = 10; i < 20; i++) watch.observe(`203.0.113.${i}`);
		expect(watch.state()).toEqual({ raised: false, looked: 200 });
	});

	it("forgets events older than ten minutes", () => {
		const { watch, tick } = setup();
		many(watch, "172.18.0.1", 60);
		expect(watch.state().raised).toBe(true);
		tick(10 * 60_000 + 1);
		expect(watch.state()).toEqual({ raised: false, looked: 0 });
		many(watch, "172.18.0.1", 10);
		expect(watch.state()).toEqual({ raised: false, looked: 10 });
	});

	it("logs one line for each change of state and nothing in between", () => {
		const { watch, lines } = setup();
		many(watch, "172.18.0.1", 120);
		expect(lines).toEqual([
			{ level: "warn", event: "one_address_raised", count: 50 },
		]);
		for (let i = 0; i < 100; i++) watch.observe(`203.0.113.${i}`);
		const last = lines.at(-1);
		expect(lines).toHaveLength(2);
		expect(last?.event).toBe("one_address_cleared");
		expect(last?.level).toBe("info");
		expect(typeof last?.count).toBe("number");
	});

	it("holds no address in what it logs or returns", () => {
		const { watch, lines } = setup();
		many(watch, "198.51.100.77", 60);
		const text = JSON.stringify([lines, watch.state()]);
		expect(text).not.toContain("198.51.100.77");
	});
});
