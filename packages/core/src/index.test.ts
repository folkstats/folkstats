import { describe, expect, it } from "vitest";
import { name } from "./index.js";

describe("core", () => {
	it("exports its placeholder name", () => {
		expect(name).toBe("core");
	});
});
