import { describe, expect, it } from "vitest";
import { BOOT_MONTHS_AHEAD, reportPartitions } from "./partition-check.js";
import { monthLabel, monthsFrom, partitionName } from "./store/partitions.js";
import { captureLogger, fakeStore } from "./test-helpers.js";

describe("the partition month helpers", () => {
	it("lists the month of now and the months after it, in UTC", () => {
		const now = new Date(Date.UTC(2026, 10, 30, 23, 59, 59));
		expect(monthsFrom(now, 3).map(monthLabel)).toEqual([
			"2026-11",
			"2026-12",
			"2027-01",
			"2027-02",
		]);
		expect(monthsFrom(now, 0).map(partitionName)).toEqual(["events_2026_11"]);
		expect(monthsFrom(now, -4)).toHaveLength(1);
		expect(monthsFrom(now, 1.9)).toHaveLength(2);
	});

	it("names a partition so the month is readable", () => {
		expect(partitionName(new Date(Date.UTC(2027, 0, 1)))).toBe(
			"events_2027_01",
		);
	});
});

describe("the boot partition check", () => {
	it("asks for the current month and the next three", async () => {
		const store = fakeStore();
		let asked: [Date, number] | undefined;
		store.checkPartitions = async (now, ahead) => {
			asked = [now, ahead];
			return { missingMonths: [], defaultPartitionRows: 0 };
		};
		const now = new Date();
		const { logger, lines } = captureLogger();
		await reportPartitions(store, logger, now);
		expect(asked).toEqual([now, BOOT_MONTHS_AHEAD]);
		expect(BOOT_MONTHS_AHEAD).toBe(3);
		expect(lines).toEqual([]);
	});

	it("warns once for each missing month and once for the strays", async () => {
		const store = fakeStore();
		store.checkPartitions = async () => ({
			missingMonths: ["2027-01", "2027-02"],
			defaultPartitionRows: 4,
		});
		const { logger, lines } = captureLogger();
		const result = await reportPartitions(store, logger, new Date());
		expect(result?.missingMonths).toHaveLength(2);
		const entries = lines.map((line) => JSON.parse(line));
		expect(entries.map((e) => `${e.level} ${e.event}`)).toEqual([
			"warn partitions_missing",
			"warn partitions_missing",
			"warn partitions_strays",
		]);
		expect(entries[0].message).toContain("2027-01");
		expect(entries[2].count).toBe(4);
	});

	it("never throws and says that it could not run", async () => {
		const store = fakeStore();
		store.checkPartitions = async () => {
			throw new Error("secret text that must not be logged");
		};
		const { logger, lines } = captureLogger();
		expect(await reportPartitions(store, logger, new Date())).toBeNull();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("partitions_check_failed");
		expect(lines[0]).not.toContain("secret text");
	});
});
