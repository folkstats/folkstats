import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { question } from "@/lib/founder";
import { Results } from "./changes";

vi.mock("@/lib/founder-period", () => ({
	loadPeriod: async () => ({
		data: { metrics: { visitors: 0 } },
		points: [],
		net: { currency: "GBP", digits: 2, total: 1750, others: false },
		business: { purchases: 1, customers: 1, gross: 1750, refunds: 0 },
	}),
}));

it("keeps verified payments visible even when neither period had a visitor", async () => {
	const q = question(
		{
			status: "found",
			analyticsMode: "extended",
			id: "demo",
			timeZone: "UTC",
			site: { name: "Demo", slug: "demo" },
		},
		new URLSearchParams(),
	);
	const html = renderToStaticMarkup(await Results({ q, comparison: null }));
	expect(html).toContain("No visitors");
	expect(html).toContain("Business outcomes");
	expect(html).toContain("£17.50");
	expect(html).not.toMatch(
		/first touch|payment dates?|payments can relate to earlier visits/i,
	);
});

it("keeps a direct path to Overview when visits and release history are empty", async () => {
	const q = question(
		{
			status: "found",
			analyticsMode: "extended",
			id: "demo",
			timeZone: "UTC",
			site: { name: "Demo", slug: "demo" },
		},
		new URLSearchParams("range=7d&filter=device:eq:mobile&movement=channel"),
	);
	const html = renderToStaticMarkup(
		await Results({ q, comparison: null, emptyHistory: true }),
	);
	expect(html).toContain("No visitors");
	expect(html).toContain("No site changes recorded for this period.");
	expect(html).toContain("Add change in Overview");
	expect(html).toContain(
		"/s/demo?range=7d&amp;filter=device%3Aeq%3Amobile#site-changes",
	);
	expect(html).not.toContain("movement=");
});
