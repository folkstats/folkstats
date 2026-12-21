import { describe, expect, it } from "vitest";
import { scriptFile } from "./index.js";

describe("web", () => {
	it("names the built script next to the module", () => {
		expect(scriptFile.pathname.endsWith("/script.js")).toBe(true);
	});
});
