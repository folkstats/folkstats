import { describe, expect, it } from "vitest";
import { createLogger } from "../log.js";
import type { TrafficCountRow } from "../store/traffic-count-store.js";
import { createTrafficCounter } from "./counter.js";

const SITE = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";

function recorder() {
	const writes: TrafficCountRow[][] = [];
	let failing = false;
	return {
		writes,
		setFailing: (value: boolean) => {
			failing = value;
		},
		store: {
			addTrafficCounts: async (rows: TrafficCountRow[]) => {
				if (failing) {
					throw Object.assign(new Error("down"), { code: "57P01" });
				}
				writes.push(rows.map((row) => ({ ...row })));
			},
		},
	};
}

const sorted = (rows: TrafficCountRow[] | undefined) =>
	[...(rows ?? [])].sort((a, b) =>
		`${a.siteId}${a.day}${a.rule}`.localeCompare(
			`${b.siteId}${b.day}${b.rule}`,
		),
	);

describe("the traffic counter (#114)", () => {
	it("adds a site's matches by day and rule in memory and writes them in one statement", async () => {
		const { writes, store } = recorder();
		const lines: string[] = [];
		let at = new Date("2026-12-10T23:59:59Z");
		const counter = createTrafficCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => at,
		});
		counter.note(SITE, "office");
		counter.note(SITE, "office");
		counter.note(SITE, "uptime");
		counter.note(OTHER, "office");
		at = new Date("2026-12-11T00:00:00Z");
		counter.note(SITE, "office");
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(sorted(writes[0])).toEqual(
			sorted([
				{ siteId: SITE, day: "2026-12-10", rule: "office", count: 2 },
				{ siteId: SITE, day: "2026-12-10", rule: "uptime", count: 1 },
				{ siteId: OTHER, day: "2026-12-10", rule: "office", count: 1 },
				{ siteId: SITE, day: "2026-12-11", rule: "office", count: 1 },
			]),
		);
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(lines).toEqual([]);
		expect(counter.health().complete).toBe(true);
	});

	it("keeps the counts of a failed write for the next one and says so in its health", async () => {
		const { writes, store, setFailing } = recorder();
		const lines: string[] = [];
		const at = new Date("2026-12-10T12:00:00Z");
		const counter = createTrafficCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => at,
		});
		setFailing(true);
		counter.note(SITE, "office");
		expect(await counter.flush()).toBe(false);
		expect(counter.health()).toMatchObject({
			complete: false,
			failing: true,
			failedWrites: 1,
			lastFailedAt: at,
			lost: 0,
		});
		const line = JSON.parse(lines[0] as string);
		expect(line).toMatchObject({
			level: "error",
			event: "traffic_counts_failed",
			count: 1,
			error_code: "57P01",
		});
		setFailing(false);
		counter.note(SITE, "office");
		expect(await counter.flush()).toBe(true);
		expect(writes).toEqual([
			[{ siteId: SITE, day: "2026-12-10", rule: "office", count: 2 }],
		]);
		expect(counter.health()).toMatchObject({ complete: true, failing: false });
	});

	it("loses what it cannot hold, counts it, and says what drain could not write", async () => {
		const { store, setFailing } = recorder();
		const lines: string[] = [];
		const counter = createTrafficCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => new Date("2026-12-10T12:00:00Z"),
			maxRows: 1,
		});
		counter.note(SITE, "office");
		counter.note(SITE, "uptime");
		counter.note(SITE, "uptime");
		expect(counter.health()).toMatchObject({ complete: false, lost: 2 });
		setFailing(true);
		await counter.drain();
		const events = lines.map((text) => JSON.parse(text).event);
		expect(events).toContain("traffic_counts_full");
		expect(events).toContain("traffic_counts_unwritten");
		for (const text of lines) {
			expect(text).not.toContain("office");
			expect(text).not.toContain(SITE);
		}
	});
});
