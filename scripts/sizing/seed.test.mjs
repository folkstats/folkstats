import { expect, it } from "vitest";
import { planSites, seedRng } from "../../apps/server/src/demo/plan.ts";
import { buildSession } from "../../apps/server/src/demo/session.ts";
import { batches, sitesFor } from "./seed.mjs";

const end = new Date("2026-12-13T00:00:00Z");
it.each([1, 10])("sets the exact quotas for #101 at %ix", (scale) => {
	const sites = sitesFor(planSites, end, scale);
	expect(new Set(sites.map((s) => s.id)).size).toBe(20);
	expect(sites.map((s) => s.events)).toEqual([
		405000 * scale,
		...Array.from({ length: 19 }, (_, i) => (i + 1) * 500 * scale),
	]);
	expect(sites.reduce((n, s) => n + s.events, 0)).toEqual(scale * 500000);
	expect(sites.reduce((n, s) => n + s.actors, 0)).toEqual(scale * 150000);
});
it("fills exact quotas with complete deterministic #19 sessions", () => {
	const site = sitesFor(planSites, end, 1)[0];
	const sample = () =>
		[
			...batches(
				buildSession,
				seedRng,
				{ ...site, events: 2500, actors: 750 },
				end,
			),
		].flat();
	const rows = sample();
	expect(rows).toHaveLength(2500);
	expect(rows.map((r) => r.sessionId)).toEqual(
		sample().map((r) => r.sessionId),
	);
	expect(new Set(rows.map((r) => r.visitorId.toString("hex"))).size).toBe(750);
	expect(
		[...new Set(rows.map((r) => r.session))].reduce((n, s) => n + s.events, 0),
	).toBe(rows.length);
	expect(
		rows.every(
			(r) => r.receivedAt < end && r.receivedAt >= new Date("2026-11-13"),
		),
	).toBe(true);
});
