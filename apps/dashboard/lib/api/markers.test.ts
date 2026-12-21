import { afterEach, expect, it, vi } from "vitest";
import { type Change, markerApi } from "./server";

const range = {
	from_date: "2026-03-01",
	to_date: "2026-03-31",
	time_zone: "UTC",
};
const item: Change = {
	id: "change",
	day: "2026-03-17",
	revision: 1,
	label: "Launch",
	occurred_at: "2026-03-17T01:00:00Z",
	category: "launch",
	source: "manual",
	automatic: false,
};
afterEach(() => vi.unstubAllGlobals());
it("checks owner scope, redirects, write projections and response identity (#450)", async () => {
	const seen: Request[] = [];
	vi.stubGlobal("window", { location: { origin: "https://studio.test" } });
	const list = {
		site_id: "shop",
		from: range.from_date,
		to: range.to_date,
		time_zone: "UTC",
		markers: [item],
		next_cursor: null,
	};
	const comparison = {
		site_id: "shop",
		marker_id: item.id,
		day: item.day,
		revision: 1,
		time_zone: "UTC",
		history: "native",
	};
	let data: object = list;
	vi.stubGlobal("fetch", async (r: Request) => {
		seen.push(r);
		return r.method === "DELETE"
			? new Response(null, { status: 204 })
			: Response.json(data);
	});
	const signal = new AbortController().signal;
	expect(() => markerApi("shop", range, "", signal)).toThrow();
	const api = markerApi("shop", range, "synthetic", signal);
	await api.list();
	data = { ...list, site_id: "other" };
	await expect(api.list()).rejects.toThrow();
	data = { ...list, to: "2026-03-30" };
	await expect(api.list()).rejects.toThrow();
	data = comparison;
	await api.compare(item, { filters: [] });
	for (const change of [
		{ site_id: "other" },
		{ marker_id: "other" },
		{ revision: 2 },
		{ time_zone: "Asia/Tokyo" },
		{ history: "combined" },
		{ revenue: { mode: "live", touch: "first" } },
	]) {
		data = { ...comparison, ...change };
		await expect(api.compare(item, { filters: [] })).rejects.toThrow();
	}
	data = { marker: item };
	await api.save(item, null, "unique");
	await api.save(item, item, "unique");
	await api.remove(item);
	for (const r of seen) {
		expect(r.headers.get("x-csrf-token")).toBe("synthetic");
		expect(r.credentials).toBe("same-origin");
		expect(r.redirect).toBe("error");
		expect(r.url.startsWith("https://studio.test/v1/sites/shop/")).toBe(true);
	}
	const fields = {
		label: item.label,
		occurred_at: item.occurred_at,
		category: item.category,
	};
	expect(await seen.at(-3)?.json()).toEqual({ ...fields, reference: "unique" });
	expect(await seen.at(-2)?.json()).toEqual({
		...fields,
		source: "manual",
		revision: 1,
	});
	expect(seen.at(-1)?.url).toMatch(/markers\/change\?revision=1$/);
});
