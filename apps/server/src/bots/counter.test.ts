import { describe, expect, it } from "vitest";
import { createLogger } from "../log.js";
import type { BotCountRow } from "../store/bot-count-store.js";
import { BOT_PATH_CAP, createBotCounter } from "./counter.js";

const SITE = "00000000-0000-4000-8000-0000000000b1";
const OTHER = "00000000-0000-4000-8000-0000000000b2";

function recorder() {
	const writes: { rows: BotCountRow[]; cap: number }[] = [];
	let failing = false;
	return {
		writes,
		setFailing: (value: boolean) => {
			failing = value;
		},
		store: {
			addBotCounts: async (rows: BotCountRow[], cap: number) => {
				if (failing) {
					throw Object.assign(new Error("down"), { code: "57P01" });
				}
				writes.push({ rows: rows.map((row) => ({ ...row })), cap });
			},
		},
	};
}

const sorted = (rows: BotCountRow[] | undefined) =>
	[...(rows ?? [])].sort((a, b) =>
		`${a.siteId}${a.day}${a.bot}${a.path}`.localeCompare(
			`${b.siteId}${b.day}${b.bot}${b.path}`,
		),
	);

describe("the bot counter (#57)", () => {
	it("adds a site's events by day, bot and path in memory and writes them in one statement", async () => {
		const { writes, store } = recorder();
		const lines: string[] = [];
		const counter = createBotCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => new Date("2026-12-10T23:59:59Z"),
		});
		counter.note(SITE, "GPTBot", "/pricing");
		counter.note(SITE, "GPTBot", "/pricing");
		counter.note(SITE, "Googlebot", "/pricing");
		counter.note(OTHER, "GPTBot", "/pricing");
		counter.note(SITE, "GPTBot", null);
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(writes[0]?.cap).toBe(BOT_PATH_CAP);
		const day = "2026-12-10";
		expect(sorted(writes[0]?.rows)).toEqual(
			sorted([
				{ siteId: SITE, day, bot: "GPTBot", path: "/pricing", count: 2 },
				{ siteId: SITE, day, bot: "Googlebot", path: "/pricing", count: 1 },
				{ siteId: OTHER, day, bot: "GPTBot", path: "/pricing", count: 1 },
				{ siteId: SITE, day, bot: "GPTBot", path: null, count: 1 },
			]),
		);
		await counter.flush();
		expect(writes).toHaveLength(1);
		expect(lines).toEqual([]);
		expect(counter.health().complete).toBe(true);
	});

	it("counts the paths past the cap of one bot on one site and day in its other row", async () => {
		const { writes, store } = recorder();
		const counter = createBotCounter({
			store,
			logger: createLogger(() => {}),
			now: () => new Date("2026-12-10T12:00:00Z"),
			pathCap: 2,
		});
		for (const path of ["/a", "/b", "/c", "/a", "/d", "/b"]) {
			counter.note(SITE, "GPTBot", path);
		}
		// Another bot and another site have caps of their own.
		counter.note(SITE, "ClaudeBot", "/c");
		counter.note(OTHER, "GPTBot", "/c");
		await counter.flush();
		const day = "2026-12-10";
		expect(writes[0]?.cap).toBe(2);
		expect(sorted(writes[0]?.rows)).toEqual(
			sorted([
				{ siteId: SITE, day, bot: "GPTBot", path: "/a", count: 2 },
				{ siteId: SITE, day, bot: "GPTBot", path: "/b", count: 2 },
				{ siteId: SITE, day, bot: "GPTBot", path: null, count: 2 },
				{ siteId: SITE, day, bot: "ClaudeBot", path: "/c", count: 1 },
				{ siteId: OTHER, day, bot: "GPTBot", path: "/c", count: 1 },
			]),
		);
	});

	it("starts the cap again on a new UTC day, and holds it after a write", async () => {
		const { writes, store } = recorder();
		let now = new Date("2026-12-10T23:59:59.999Z");
		const counter = createBotCounter({
			store,
			logger: createLogger(() => {}),
			now: () => now,
			pathCap: 1,
		});
		counter.note(SITE, "GPTBot", "/a");
		await counter.flush();
		// Still the same day: the cap is held after the write.
		counter.note(SITE, "GPTBot", "/b");
		now = new Date("2026-12-11T00:00:00Z");
		counter.note(SITE, "GPTBot", "/b");
		await counter.flush();
		expect(sorted(writes[1]?.rows)).toEqual(
			sorted([
				{
					siteId: SITE,
					day: "2026-12-10",
					bot: "GPTBot",
					path: null,
					count: 1,
				},
				{
					siteId: SITE,
					day: "2026-12-11",
					bot: "GPTBot",
					path: "/b",
					count: 1,
				},
			]),
		);
	});

	it("keeps the counts of a failed write for the next, says so in its health and logs no request data", async () => {
		const { writes, store, setFailing } = recorder();
		const lines: string[] = [];
		const counter = createBotCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
			now: () => new Date("2026-12-10T12:00:00Z"),
			maxRows: 1,
		});
		setFailing(true);
		counter.note(SITE, "GPTBot", "/secret-path");
		expect(await counter.flush()).toBe(false);
		expect(counter.health()).toMatchObject({
			complete: false,
			failing: true,
			failedWrites: 1,
			lost: 0,
		});
		// The one row it may hold is taken, so a new one is lost and said so.
		counter.note(SITE, "ClaudeBot", "/x");
		expect(counter.health().lost).toBe(1);
		setFailing(false);
		expect(await counter.flush()).toBe(true);
		expect(writes[0]?.rows).toEqual([
			{
				siteId: SITE,
				day: "2026-12-10",
				bot: "GPTBot",
				path: "/secret-path",
				count: 1,
			},
		]);
		expect(counter.health()).toMatchObject({ failing: false, complete: false });
		const events = lines.map((line) => JSON.parse(line).event);
		expect(events).toContain("bot_counts_failed");
		expect(events).toContain("bot_counts_full");
		for (const line of lines) {
			expect(line).not.toContain("secret-path");
			expect(line).not.toContain("GPTBot");
		}
	});

	it("says at shutdown what it could not write", async () => {
		const { store, setFailing } = recorder();
		const lines: string[] = [];
		const counter = createBotCounter({
			store,
			logger: createLogger((line) => lines.push(line)),
		});
		setFailing(true);
		counter.note(SITE, "GPTBot", "/a");
		counter.note(SITE, "GPTBot", "/a");
		await counter.drain();
		const last = JSON.parse(lines[lines.length - 1] ?? "{}");
		expect(last).toMatchObject({ event: "bot_counts_unwritten", count: 2 });
	});
});
