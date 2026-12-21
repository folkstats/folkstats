import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	notFound: () => {
		throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
			digest: "NEXT_HTTP_ERROR_FALLBACK;404",
		});
	},
	usePathname: () => "/kit",
	useSearchParams: () => new URLSearchParams(),
}));

import KitPage from "./page";

afterEach(() => vi.unstubAllEnvs());

function notFoundDigest(fn: () => unknown): string | null {
	try {
		fn();
		return null;
	} catch (error) {
		return (error as { digest?: string }).digest ?? String(error);
	}
}

describe("the kit page", () => {
	it("renders in development", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).toContain("Kit");
		expect(html).toContain("Show as a table");
	});

	it("keeps card examples without tracker warnings", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).not.toMatch(
			/data-freshness|Freshness of a site|Last event|Stale/,
		);
		expect(html).toContain("Healthy zero");
	});

	it("shows the date range and the filter chips, which only it does", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).toContain('aria-label="Date range"');
	});

	it("answers not found without the development switch, in production and in development", () => {
		for (const mode of ["production", "development"]) {
			vi.stubEnv("NODE_ENV", mode);
			vi.stubEnv("METRICS_DEV_PAGES", "");
			expect(
				notFoundDigest(() => KitPage()),
				mode,
			).toContain("404");
			vi.stubEnv("METRICS_DEV_PAGES", "0");
			expect(
				notFoundDigest(() => KitPage()),
				mode,
			).toContain("404");
			vi.stubEnv("METRICS_DEV_PAGES", "true");
			expect(
				notFoundDigest(() => KitPage()),
				mode,
			).toContain("404");
		}
	});

	it("answers in production when the development switch is on", () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		expect(renderToStaticMarkup(<KitPage />)).toContain("Kit");
	});

	it("writes no style attribute and no style element into its HTML, which the content security policy refuses", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).not.toMatch(/\sstyle=/);
		expect(html).not.toContain("<style");
	});

	it("shows the parts of the Revenue page in every state, with fixed data", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).toContain('data-testid="test-money"');
		expect(html).toContain('data-testid="total-net-revenue"');
		expect(html).toContain("USD 1,863.00");
		expect(html).toContain('data-testid="chart-currency-note"');
		expect(html).toContain('data-slot="revenue-row"');
		expect(html.match(/data-slot="unexplained-row"/g)).toHaveLength(6);
		expect(html).toContain("No money in this range was credited to a visit.");
		expect(html).toContain("too large to show as an exact number");
		expect(html).toContain("This could not be read right now.");
		expect(html).toContain('data-card="revenue-none"');
		expect(html).toContain(">More<");
		// The list of recent money (#310), with rows, empty and failed.
		expect(html.match(/data-slot="money-row"/g)).toHaveLength(4);
		expect(html).toContain("-USD 19.00");
		expect(html).toContain("No money moved in this range.");
		expect(html).toMatch(/aria-label="Recent money pages"/);
		expect(html).toContain('data-testid="rows-settled-note"');
		expect(html).toContain('data-testid="rows-no-timeline-note"');
		expect(html).toContain('data-testid="rows-link-note"');
	});

	it("shows its hostile row as text", () => {
		vi.stubEnv("METRICS_DEV_PAGES", "1");
		const html = renderToStaticMarkup(<KitPage />);
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x");
	});
});
