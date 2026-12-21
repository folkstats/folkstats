import {
	aroundAll,
	aroundEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

/**
 * The self-test of the check of raised limits (#218). It raises one limit of
 * each kind `limits-setup.ts` reads: a test, a `beforeAll`, a `beforeEach`,
 * an `aroundAll` and an `aroundEach`. The check fails this file when it did
 * not see all five, so a reader that went blind says so. Nothing here waits,
 * and it makes no database.
 */
const RAISED = 31_000;

describe("the check of raised limits sees its own raises", () => {
	let order: string[] = [];
	beforeAll(() => {
		order = ["beforeAll"];
	}, RAISED);
	aroundAll(async (run) => {
		await run();
	}, RAISED);
	beforeEach(() => {
		order.push("beforeEach");
	}, RAISED);
	aroundEach(async (run) => {
		await run();
	}, RAISED);

	it("runs, with every hook", { timeout: RAISED }, () => {
		expect(order).toEqual(["beforeAll", "beforeEach"]);
	});
});
