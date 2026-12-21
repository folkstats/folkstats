import { describe, expect, it } from "vitest";
import { name } from "./index.js";

describe("server", () => {
	it("exports its placeholder name", () => {
		expect(name).toBe("server");
	});
});
