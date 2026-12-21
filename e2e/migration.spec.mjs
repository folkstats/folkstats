import { expect, test } from "./fixtures.mjs";
import { rehearse } from "./migration.mjs";

test("preserves renamed pages and links through offline reporting and rollback (#403)", async ({
	stack,
	page,
}) => {
	test.setTimeout(300_000);
	const result = await rehearse(stack, page);
	expect(result).toEqual({
		sampleViews: 2,
		sampleClicks: 2,
		missingDays: 1,
		rejectedPartial: true,
		rejectedOldMapping: true,
		replayed: 3,
		stable: true,
		mappedPages: 2,
		mappedLinks: 2,
		offlineViews: 12,
		offlineClicks: 5,
		dashboardViews: 12,
		nativeAfterRollback: 0,
		removalPreviewOnly: true,
	});
});
