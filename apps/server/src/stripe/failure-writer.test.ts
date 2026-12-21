import { describe, expect, it } from "vitest";
import { captureLogger, fakeStripeSecretStore } from "../test-helpers.js";
import { createStripeFailureWriter } from "./failure-writer.js";

/**
 * The time of a signature that matched no held secret, written beside the
 * webhook's answer and drained at shutdown (review of #42), as the key's
 * last-used time is (#165).
 */
describe("the failed-signature writer", () => {
	it("lets the shutdown hook wait for a write still in flight", async () => {
		const secrets = fakeStripeSecretStore();
		let finish: () => void = () => {};
		let written = false;
		secrets.markFailed = () =>
			new Promise<void>((resolve) => {
				finish = () => {
					written = true;
					resolve();
				};
			});
		const writer = createStripeFailureWriter({
			secrets,
			logger: captureLogger().logger,
		});
		writer.mark("00000000-0000-4000-8000-000000000001", new Date());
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

	it("logs a failed write once, by its class and code, with nothing from the request", async () => {
		const secrets = fakeStripeSecretStore();
		const siteId = "00000000-0000-4000-8000-0000000000ab";
		class DriverError extends Error {
			code = "57P01";
		}
		secrets.markFailed = async () => {
			throw new DriverError(`write ${siteId}`);
		};
		const { logger, lines } = captureLogger();
		const writer = createStripeFailureWriter({ secrets, logger });
		writer.mark(siteId, new Date());
		await writer.drain();
		const parsed = lines.map((line) => JSON.parse(line));
		expect(parsed.map((e) => e.event)).toEqual(["stripe_failure_write_failed"]);
		expect(parsed[0]).toMatchObject({
			level: "warn",
			error_class: "DriverError",
			error_code: "57P01",
		});
		expect(lines.join("\n")).not.toContain(siteId);
		await writer.drain();
	});
});
