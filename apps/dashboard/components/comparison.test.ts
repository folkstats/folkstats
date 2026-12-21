import { expect, it } from "vitest";
import { difference } from "./comparison";

it("rounds changes to two decimal places without hiding tiny nonzero movements", () => {
	expect(difference(4.057971)).toBe("+4.06 pp");
	expect(difference(-4.057971)).toBe("-4.06 pp");
	expect(difference(0.000001)).toBe("Up <0.01 pp");
	expect(difference(-0.009999)).toBe("Down <0.01 pp");
	expect(difference(0.01)).toBe("+0.01 pp");
	expect(difference(0)).toBe("0 pp");
	expect(difference(null)).toBe("—");
});
