import { describe, expect, it } from "vitest";
import * as harness from "./stack/harness.mjs";

describe("the image tag of a stack run", () => {
	it("is provided by the harness", () => {
		expect(typeof harness.imageTag).toBe("function");
	});

	it("differs for two project names and repeats for one", () => {
		const a = harness.imageTag("mm21stack");
		const b = harness.imageTag("mm27e2e");
		expect(a).not.toBe(b);
		expect(harness.imageTag("mm21stack")).toBe(a);
		expect(a).toBe("folkstats:mm21stack");
	});

	it("refuses a project name outside the safe pattern", () => {
		for (const bad of [
			"",
			"Upper",
			"a b",
			"a/b",
			"a:b",
			"-x",
			"a;rm",
			"x".repeat(41),
			"a$(b)",
			"a\nb",
		]) {
			expect(() => harness.imageTag(bad), JSON.stringify(bad)).toThrow(
				/project name/,
			);
		}
		expect(() => harness.imageTag("mm-stack-test")).not.toThrow();
	});
});
