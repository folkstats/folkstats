import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { question, type Site } from "@/lib/founder";
import { Buyers, PageContext } from "./conversion-context";
import { DailyResults } from "./daily-results";

const post = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/owner", () => ({ serverApi: async () => ({ POST: post }) }));
const site: Site = {
	status: "found",
	analyticsMode: "extended",
	id: "demo",
	timeZone: "UTC",
	site: { name: "Demo", slug: "demo" },
};
const dates = "from=2026-11-02&to=2026-11-29";
it("limits first purchase paths to sitewide Extended traffic and quotes untrusted paths", async () => {
	for (const [settings, extra] of [
		[site, "&filter=channel:eq:search"],
		[site, "&kinds=bot"],
		[{ ...site, analyticsMode: "privacy" }, ""],
	] as const) {
		expect(
			await Buyers({
				q: question(settings, new URLSearchParams(dates + extra)),
			}),
		).toBeNull();
	}
	expect(post).not.toHaveBeenCalled();
	const q = question(site, new URLSearchParams(dates));
	const data = {
		site_id: "demo",
		range: { from_date: q.dates.from, to_date: q.dates.to, time_zone: "UTC" },
		buyers: 5,
		without_pages: 1,
		rows: [{ pages: ["/", "/<b>sale</b>"], buyers: 4, truncated: 2 }],
	};
	post.mockResolvedValueOnce({ data });
	const html = renderToStaticMarkup(await Buyers({ q }));
	expect(html).toContain("5 first buyers");
	expect(html).toContain("1 without a linked page");
	expect(html).toContain("/&lt;b&gt;sale&lt;/b&gt;");
	post.mockResolvedValueOnce({ data: { ...data, site_id: "another" } });
	expect(renderToStaticMarkup(await Buyers({ q }))).not.toContain("sale");
});

it("labels prior and current values, keeps zero and quotes exit paths (#672)", async () => {
	const q = question(site, new URLSearchParams(dates));
	for (const period of [q.dates, q.prior]) {
		for (const dimension of ["device", "exit_page"]) {
			const rows =
				dimension === "device"
					? [
							{
								value: "desktop",
								metrics: { pageviews: period === q.dates ? 7 : 5, visitors: 2 },
							},
						]
					: period === q.dates
						? [{ value: "/<b>sale</b>", metrics: { visitors: 0 } }]
						: [];
			post.mockResolvedValueOnce({
				data: {
					site_id: site.id,
					range: {
						from_date: period.from,
						to_date: period.to,
						time_zone: "UTC",
					},
					dimension,
					rows,
				},
			});
		}
	}
	const html = renderToStaticMarkup(await PageContext({ q }));
	expect(html).toContain("Page views per visitor");
	expect(html).toContain("Visitors by exit page");
	expect(html.match(/scope="col"/g)).toHaveLength(6);
	expect(html).toMatch(/desktop.*>2\.5<.*>3\.5</);
	expect(html).toMatch(/\/&lt;b&gt;sale&lt;\/b&gt;.*>–<.*>0</);
	expect(html).not.toContain("→");
});

it("labels the two lines and keeps exact dates for release comparisons (#672)", () => {
	const render = (showDates: boolean) =>
		renderToStaticMarkup(
			<DailyResults
				showDates={showDates}
				boundary={showDates ? "2026-11-15 excluded" : "Period start"}
				days={["2026-11-13", "2026-11-14", "2026-11-16", "2026-11-17"]}
				metrics={[
					{ name: "Visitors", earlier: 2, later: 5, values: [1, 1, 2, 3] },
				]}
			/>,
		);
	expect(render(false)).toContain("Dashed · Prior");
	expect(render(false)).toContain("Solid · Current");
	expect(render(true)).toContain("Dashed · 2026-11-13 to 2026-11-14");
	expect(render(true)).toContain("Solid · 2026-11-16 to 2026-11-17");
});
