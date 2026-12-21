import { describe, expect, it } from "vitest";
import { captureLogger, fakeKeyStore } from "../test-helpers.js";
import { createKeyUseWriter } from "./key-use.js";

/** The last-used write beside the request, and its drain at shutdown (#165). */
describe("the last-used writer", () => {
	it("lets the shutdown hook wait for a write still in flight", async () => {
		const keys = fakeKeyStore();
		let finish: () => void = () => {};
		let written = false;
		keys.markKeyUsed = () =>
			new Promise<void>((resolve) => {
				finish = () => {
					written = true;
					resolve();
				};
			});
		const writer = createKeyUseWriter({ keys, logger: captureLogger().logger });
		writer.mark("abcdefghijkl", new Date());
		let drained = false;
		const draining = writer.drain().then(() => {
			drained = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(drained).toBe(false);
		finish();
		await draining;
		expect(written).toBe(true);
	});

	it("drains a write that failed, and logs it once", async () => {
		const keys = fakeKeyStore();
		keys.markKeyUsed = async () => {
			throw new TypeError("down");
		};
		const { logger, lines } = captureLogger();
		const writer = createKeyUseWriter({ keys, logger });
		writer.mark("abcdefghijkl", new Date());
		await writer.drain();
		expect(lines.map((line) => JSON.parse(line).event)).toEqual([
			"key_used_write_failed",
		]);
		await writer.drain();
	});
});
