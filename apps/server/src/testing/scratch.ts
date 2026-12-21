import { afterAll, beforeAll, inject } from "vitest";
import { createScratch, type Scratch } from "./harness.js";

/**
 * Gives the calling test file its own empty scratch database.
 * Use it at the top of a `describe` or of the file. The database is created
 * before the file's tests and dropped after them.
 */
export function useScratchDatabase(): () => Scratch {
	let scratch: Scratch | undefined;
	beforeAll(async () => {
		scratch = await createScratch(inject("adminUrl"), inject("scratchPrefix"));
	});
	afterAll(async () => {
		await scratch?.dispose();
	});
	return () => {
		if (scratch === undefined)
			throw new Error("The scratch database is not ready.");
		return scratch;
	};
}
