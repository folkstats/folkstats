import { expect, it } from "vitest";
import { currentSilence, silenceDecision } from "./silence-state.js";

const reference = {
	active: false,
	expected: true,
	history: true,
	open: false,
	returned: false,
};
it("separates overdue recovery from a new outage", () => {
	const later = { ...reference, open: true, returned: true };
	expect(silenceDecision(later)).toBe("recover");
	expect(currentSilence(later)).toBe("silent");
});
it("opens once and holds through quiet hours", () => {
	expect(silenceDecision(reference)).toBe("open");
	expect(silenceDecision({ ...reference, open: true, expected: false })).toBe(
		"hold",
	);
});
it("does not interpret a normal quiet night as an outage", () => {
	expect(silenceDecision({ ...reference, expected: false })).toBe("quiet");
});
it("keeps a short baseline blind", () => {
	expect(silenceDecision({ ...reference, history: false })).toBe(
		"not_enough_history",
	);
});
it("queues recovery even after the rolling comparison has gone quiet", () => {
	expect(
		silenceDecision({
			...reference,
			open: true,
			active: true,
			expected: false,
			returned: true,
		}),
	).toBe("recover");
});
