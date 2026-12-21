import { expect, it, vi } from "vitest";
import { exclusions } from "./exclusions.js";

it("bounds authenticated exclusions and forgets them on expiry or a revision change", () => {
	vi.useFakeTimers();
	try {
		const cache = exclusions();
		for (let i = 0; i < 4097; i++) cache.note("connection", String(i));
		expect(cache.has("connection", "0")).toBe(false);
		expect(cache.has("connection", "1")).toBe(true);
		expect(cache.has("rotation", "1")).toBe(false);
		vi.advanceTimersByTime(4 * 60 * 60 * 1000);
		expect(cache.has("connection", "4096")).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});
