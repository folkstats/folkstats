import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DailySalesCard } from "./daily-sales";

it.each([1, 2])(
	"labels %i reported days and movements in Privacy totals (#406)",
	(n) => {
		const day = "2026-03-29";
		const html = renderToStaticMarkup(
			<DailySalesCard
				report={{
					source: "site",
					from: day,
					to: n === 1 ? day : "2026-03-30",
					days: n,
					open_days: 0,
					time_zone: "Europe/Oslo",
					currencies: [
						{
							currency: "JPY",
							reported_days: n,
							other_zone_days: [],
							minor_unit_digits: 0,
							sales: n,
							refunds: n,
							gross_minor: 50,
							refunded_minor: 60,
							net_minor: -10,
							rows: [],
						},
					],
				}}
			/>,
		);
		const suffix = n === 1 ? "" : "s";
		expect.soft(html).toContain(`${n} of ${n} day${suffix} reported`);
		expect.soft(html).toContain(`${n} sale${suffix} · 50 gross`);
		expect.soft(html).toContain(`${n} refund${suffix} · 60 refunded`);
	},
);
