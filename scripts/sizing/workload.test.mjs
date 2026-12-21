import { expect, it } from "vitest";
import { marks } from "./score.mjs";
import { reports } from "./workload.mjs";

it("keeps all five marks and rejects empty reports even on HTTP 200", async () => {
	const requests = [];
	const { queries } = reports(
		{ id: "test", actors: 121500 },
		"2026-12-13",
		async (req) => {
			requests.push(req);
			return {};
		},
	);
	expect(marks.target).toEqual({
		overview: 2000,
		funnel: 2000,
		revenue: 1000,
		journey: 1000,
		sites: 1000,
	});
	expect(marks.tenfold).toEqual({
		overview: 5000,
		funnel: 5000,
		revenue: 3000,
		journey: 1000,
		sites: 2000,
	});
	expect(Object.keys(queries)).toEqual(Object.keys(marks.target));
	for (const query of Object.values(queries)) expect(await query()).toBe(false);
	expect(requests).toHaveLength(9);
	expect(requests.filter((r) => r.body?.range)).toHaveLength(6);
	for (const { body } of requests)
		if (body?.range)
			expect(body.range).toEqual({ from: "2026-11-13", to: "2026-12-12" });
});
