import { describe, expect, it } from "vitest";
import type { FreshnessBlock } from "./api/server";
import { ageWords, awaitingFirstEvent } from "./freshness";

const AS_OF = "2026-12-07T12:00:00.000Z";
const ago = (minutes: number) =>
	new Date(Date.parse(AS_OF) - minutes * 60_000).toISOString();

const block = (
	state: FreshnessBlock["state"],
	lastEventAt: string | null,
	over: Partial<FreshnessBlock> = {},
): FreshnessBlock => ({
	state,
	as_of: AS_OF,
	stale_after_minutes: 60,
	last_event_at: lastEventAt,
	last_test_event_at: null,
	kinds: {
		browser: { state, last_event_at: lastEventAt },
		server: { state: "never", last_event_at: null },
		request: { state: "never", last_event_at: null },
	},
	...over,
});

describe("report setup and relative times", () => {
	it("formats elapsed time for payment receipts", () => {
		const cases: [number, string][] = [
			[0, "just now"],
			[1, "1 minute ago"],
			[2, "2 minutes ago"],
			[59, "59 minutes ago"],
			[60, "1 hour ago"],
			[180, "3 hours ago"],
			[24 * 60, "1 day ago"],
			[3 * 24 * 60, "3 days ago"],
		];
		for (const [minutes, text] of cases) {
			expect(ageWords(ago(minutes), AS_OF), String(minutes)).toBe(text);
		}
		expect(ageWords(ago(-5), AS_OF)).toBe("just now");
		expect(ageWords("invalid", AS_OF)).toBeNull();
	});

	it("preserves setup until a real event exists, regardless of its age", () => {
		expect(
			awaitingFirstEvent(block("never", null, { last_test_event_at: ago(1) })),
		).toBe(true);
		expect(awaitingFirstEvent(block("fresh", null))).toBe(true);
		expect(awaitingFirstEvent(block("fresh", ago(2)))).toBe(false);
		expect(awaitingFirstEvent(block("stale", ago(5000)))).toBe(false);
	});
});
