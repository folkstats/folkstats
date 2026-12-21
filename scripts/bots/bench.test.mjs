import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { loadRecordings, result } from "./bench.mjs";

const valid = {
	automation: [],
	pages: [
		[0, "/"],
		[4330, "/pricing"],
	],
};
function folder() {
	const dir = mkdtempSync(join(tmpdir(), "bench-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

it("reports missing recordings honestly and loads only numbered, bounded, sanitized sessions", () => {
	const dir = folder();
	expect(loadRecordings(dir)).toEqual([]);
	const file = join(dir, "session-001.json");
	writeFileSync(file, JSON.stringify(valid));
	expect(loadRecordings(dir)).toEqual([valid]);
	symlinkSync(file, join(dir, "session-002.json"));
	expect(() => loadRecordings(dir)).toThrow(/^Invalid recording$/);
});

it.each([
	{ ...valid, address: "private" },
	{ ...valid, automation: ["private"] },
	{ ...valid, pages: [[0, "/?private"]] },
	{
		...valid,
		pages: [
			[0, "/"],
			[50, "/"],
			[25, "/"],
		],
	},
	{ ...valid, pages: [] },
	{ ...valid, pages: Array(241).fill([0, "/"]) },
	{ ...valid, pages: [[0, "/", "private"]] },
	{
		...valid,
		pages: [
			[0, "/"],
			[1800000, "/"],
		],
	},
	"private",
	" ".repeat(16384) + JSON.stringify(valid),
])("rejects unsafe data without echoing input %#", (item) => {
	const file = folder();
	writeFileSync(
		join(file, "session-001.json"),
		typeof item === "string" ? item : JSON.stringify(item),
	);
	expect(() => loadRecordings(file)).toThrow(/^Invalid recording$/);
});
it("distinguishes known misses, lost detections and false positives", () => {
	expect(result("scripted", false)).toBe("missed");
	expect(result("scripted", true)).toBe("caught");
	for (const type of ["synthetic", "recorded"]) {
		expect(result(type, false)).toBe("clear");
		expect(result(type, true)).toBe("wrongly flagged");
	}
});
