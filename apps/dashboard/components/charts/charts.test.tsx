// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

// Records what each Recharts chart is given, then draws it as usual.
const given = vi.hoisted(() => ({ data: [] as unknown[][] }));
vi.mock("recharts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("recharts")>();
	const record = <P extends { data?: unknown[] }>(
		Chart: React.ComponentType<P>,
	) =>
		function Recorded(props: P) {
			given.data.push(props.data ?? []);
			return <Chart {...props} />;
		};
	return {
		...actual,
		ComposedChart: record(actual.ComposedChart as never),
		BarChart: record(actual.BarChart as never),
	};
});

beforeAll(() => {
	// See vitest.setup.ts. Recharts keeps its initial size without one.
	vi.stubGlobal("ResizeObserver", undefined);
});

import { BarList } from "./bar-list";
import { FunnelBars } from "./funnel-bars";
import { TimeSeriesChart } from "./time-series";

const HOSTILE = [
	'<img src=x onerror="alert(1)">',
	"<script>alert(2)</script>",
	"javascript:alert(3)",
];

function tableRows(root: HTMLElement): string[][] {
	return [...root.querySelectorAll("tbody tr")].map((tr) =>
		[...tr.querySelectorAll("td,th")].map((cell) => cell.textContent ?? ""),
	);
}

describe("TimeSeriesChart", () => {
	const series = [
		{ key: "people", label: "People" },
		{ key: "before", label: "Before" },
	];
	const rows = [
		{ x: "Mon", people: 10, before: 7 },
		{ x: "Tue", people: 14, before: 9 },
		{ x: "Wed", people: 12, before: 11 },
	];

	it("has a table with the same numbers as the chart is given", () => {
		given.data.length = 0;
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={rows}
				variant="line"
			/>,
		);
		expect(given.data.at(-1)).toEqual(rows);
		expect(container.querySelector("details summary")?.textContent).toBe(
			"Show as a table",
		);
		expect(tableRows(container)).toEqual([
			["Mon", "10", "7"],
			["Tue", "14", "9"],
			["Wed", "12", "11"],
		]);
		const headers = [...container.querySelectorAll("thead th")].map(
			(th) => th.textContent,
		);
		expect(headers).toEqual(["Day", "People", "Before"]);
	});

	it("keeps the screen reader table complete without hidden controls or scrolling containers", () => {
		const long = '<img src=x onerror="alert(1)">';
		const { container } = render(
			<TimeSeriesChart
				title="Visitors over time"
				series={[{ key: "current", label: "Visitors" }]}
				xLabel="Date and time in Coordinated Universal Time"
				rows={[
					{ x: long, current: 1234 },
					{ x: "\u200b", current: Number.NaN },
				]}
				variant="line"
				screenReaderTableOnly
			/>,
		);
		expect(container.querySelector("details, summary")).toBeNull();
		const table = screen.getByRole("table", { name: "Visitors over time" });
		expect(table.parentElement?.className).toBe("sr-only");
		expect(table.querySelector("button, a, [tabindex], img")).toBeNull();
		expect(table.textContent).toContain(
			"Date and time in Coordinated Universal Time",
		);
		expect(tableRows(table)).toEqual([
			[long, "1,234"],
			["1 character, U+200B x 1.", "–No value"],
		]);
	});

	it("shows a value that was never read as missing, in the table and as a gap in the chart", () => {
		given.data.length = 0;
		const gappy = [
			{ x: "Mon", people: 10, before: 7 },
			{ x: "Tue", people: 14 },
			{ x: "Wed", people: "twelve", before: 11 },
			{ x: "Thu", people: Number.NaN, before: 3 },
		] as never;
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={gappy}
				variant="line"
			/>,
		);
		const cells = tableRows(container);
		expect(cells.map((row) => row[0])).toEqual(["Mon", "Tue", "Wed", "Thu"]);
		// A dash for the eye and "No value" for a screen reader, never 0 or NaN.
		expect(cells[1]).toEqual(["Tue", "14", "–No value"]);
		expect(cells[2]).toEqual(["Wed", "–No value", "11"]);
		expect(cells[3]).toEqual(["Thu", "–No value", "3"]);
		expect(container.textContent).not.toContain("NaN");
		expect(given.data.at(-1)).toEqual([
			{ x: "Mon", people: 10, before: 7 },
			{ x: "Tue", people: 14, before: null },
			{ x: "Wed", people: null, before: 11 },
			{ x: "Thu", people: null, before: 3 },
		]);
	});

	it("shows a series that is in no row as a column of missing values, not zeros", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={
					[
						{ x: "Mon", people: 1 },
						{ x: "Tue", people: 2 },
					] as never
				}
				variant="line"
			/>,
		);
		expect(tableRows(container)).toEqual([
			["Mon", "1", "–No value"],
			["Tue", "2", "–No value"],
		]);
	});

	it("shows an empty state, not empty axes, for no rows", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={[]}
				variant="line"
			/>,
		);
		expect(container.textContent).toContain("No data yet.");
		expect(container.querySelector("svg.recharts-surface")).toBeNull();
		expect(container.querySelector("table")).toBeNull();
	});

	it("takes no tab stop and has no application role inside its picture", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={rows}
				variant="line"
			/>,
		);
		expect(container.querySelector('[role="application"]')).toBeNull();
		expect(
			container.querySelector('[tabindex]:not([tabindex="-1"])'),
		).toBeNull();
	});

	it("draws the dotted series with round caps", () => {
		const three = [...series, { key: "views", label: "Views" }];
		const { container } = render(
			<TimeSeriesChart
				title="t"
				series={three}
				rows={rows.map((r) => ({ ...r, views: 5 }))}
				variant="line"
			/>,
		);
		const caps = [
			...container.querySelectorAll("path.recharts-line-curve"),
		].map((l) => l.getAttribute("stroke-linecap"));
		expect(caps[2]).toBe("round");
	});

	it("draws one line per series with a different weight and dash", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={rows}
				variant="line"
			/>,
		);
		const lines = [...container.querySelectorAll("path.recharts-line-curve")];
		expect(lines).toHaveLength(2);
		const widths = lines.map((l) => l.getAttribute("stroke-width"));
		const dashes = lines.map((l) => l.getAttribute("stroke-dasharray"));
		expect(new Set(widths).size).toBe(2);
		expect(new Set(dashes).size).toBe(2);
		for (const line of lines) {
			expect(line.getAttribute("stroke")).toMatch(/^var\(--chart-/);
		}
	});

	it("draws areas with different fills when asked for an area", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={rows}
				variant="area"
			/>,
		);
		const fills = [
			...container.querySelectorAll("path.recharts-area-area"),
		].map((p) => p.getAttribute("fill"));
		expect(fills).toHaveLength(2);
		expect(new Set(fills).size).toBe(2);
	});

	it("names the chart for assistive technology", () => {
		render(
			<TimeSeriesChart
				title="People per day"
				series={series}
				rows={rows}
				variant="line"
			/>,
		);
		expect(screen.getByRole("img", { name: /People per day/ })).toBeTruthy();
	});

	it("shows hostile strings as text in the axis, the legend and the table", () => {
		const hostileRows = HOSTILE.map((x, i) => ({
			x,
			people: i + 1,
			before: i,
		}));
		const hostileSeries = [
			{ key: "people", label: HOSTILE[0] as string },
			{ key: "before", label: HOSTILE[1] as string },
		];
		const { container } = render(
			<TimeSeriesChart
				title={HOSTILE[2] as string}
				series={hostileSeries}
				rows={hostileRows}
				variant="line"
			/>,
		);
		expectOnlyText(container);
		expect(container.textContent).toContain(HOSTILE[0] as string);
		expect(container.textContent).toContain(HOSTILE[1] as string);
	});

	it("shows a hostile label in the tooltip as text", () => {
		const { container } = render(
			<TimeSeriesChart
				title="People per day"
				series={[{ key: "people", label: HOSTILE[0] as string }]}
				rows={HOSTILE.map((x, i) => ({ x, people: i + 1 }))}
				variant="line"
				tooltipPreview={1}
			/>,
		);
		const tooltip = container.querySelector(
			'[data-slot="chart-tooltip"]',
		) as HTMLElement;
		expect(tooltip).not.toBeNull();
		expect(tooltip.textContent).toContain(HOSTILE[1] as string);
		expect(tooltip.textContent).toContain(HOSTILE[0] as string);
		expectOnlyText(container);
	});
});

describe("BarList", () => {
	const rows = [
		{ label: "/pricing", value: 40 },
		{ label: "/", value: 100 },
		{ label: "/blog", value: 0 },
	];
	it("shows each number in the list and in a table, in the same order", () => {
		const { container } = render(
			<BarList title="Pages" valueLabel="Views" rows={rows} />,
		);
		const items = [
			...container.querySelectorAll('[data-slot="bar-list-item"]'),
		].map((li) => li.textContent);
		expect(items).toEqual(["/pricing40", "/100", "/blog0"]);
		expect(tableRows(container)).toEqual([
			["/pricing", "40"],
			["/", "100"],
			["/blog", "0"],
		]);
	});
	it("sizes a bar by its share of the largest value", () => {
		const { container } = render(
			<BarList title="Pages" valueLabel="Views" rows={rows} />,
		);
		const widths = [
			...container.querySelectorAll('[data-slot="bar-list-bar"] rect'),
		].map((bar) => bar.getAttribute("width"));
		expect(widths).toEqual(["40%", "100%", "0%"]);
		// The policy refuses a style attribute in the page's HTML.
		expect(container.querySelector("[style]")).toBeNull();
	});
	it("says there is nothing to show for no rows, and no zero", () => {
		const { container } = render(
			<BarList title="Pages" valueLabel="Views" rows={[]} />,
		);
		expect(container.textContent).toContain("No data yet.");
		expect(container.textContent).not.toContain("0");
	});
	it("shows hostile labels as text, with the whole value one press away and in no title", () => {
		const { container } = render(
			<BarList
				title="Referrers"
				valueLabel="Views"
				rows={HOSTILE.map((label, i) => ({ label, value: i + 1 }))}
			/>,
		);
		expectOnlyText(container);
		const labels = [
			...container.querySelectorAll('[data-slot="bar-list-label"]'),
		];
		expect(container.querySelectorAll("[title]")).toHaveLength(0);
		expect(labels.map((l) => l.textContent)).toEqual(HOSTILE);
	});
});

describe("FunnelBars", () => {
	const steps = [
		{ label: "Visited", count: 200 },
		{ label: "Signed up", count: 80 },
		{ label: "Paid", count: 20 },
	];
	it("has a table with the same numbers as the chart is given", () => {
		given.data.length = 0;
		const { container } = render(
			<FunnelBars title="Signup funnel" steps={steps} />,
		);
		const data = given.data.at(-1) as {
			label: string;
			count: number;
			lost: number;
		}[];
		expect(data.map((d) => [d.label, d.count, d.lost])).toEqual([
			["Visited", 200, 0],
			["Signed up", 80, 120],
			["Paid", 20, 60],
		]);
		expect(tableRows(container)).toEqual([
			["Visited", "200", "0"],
			["Signed up", "80", "120"],
			["Paid", "20", "60"],
		]);
	});
	it("shows an empty state, not empty axes, for no steps", () => {
		const { container } = render(
			<FunnelBars title="Signup funnel" steps={[]} />,
		);
		expect(container.textContent).toContain("No data yet.");
		expect(container.querySelector("svg.recharts-surface")).toBeNull();
	});

	it("has no focusable chart element", () => {
		const { container } = render(
			<FunnelBars title="Signup funnel" steps={steps} />,
		);
		expect(container.querySelector('[role="application"]')).toBeNull();
		expect(
			container.querySelector('[tabindex]:not([tabindex="-1"])'),
		).toBeNull();
	});

	it("shows hostile step names as text", () => {
		const { container } = render(
			<FunnelBars
				title={HOSTILE[2] as string}
				steps={HOSTILE.map((label, i) => ({ label, count: 10 - i }))}
			/>,
		);
		expectOnlyText(container);
		expect(container.textContent).toContain(HOSTILE[0] as string);
	});
	it("uses a different fill for people who left, so greyscale still tells them apart", () => {
		const { container } = render(
			<FunnelBars title="Signup funnel" steps={steps} />,
		);
		const fills = new Set(
			[...container.querySelectorAll(".recharts-bar-rectangle path")].map((p) =>
				p.getAttribute("fill"),
			),
		);
		expect(fills.size).toBeGreaterThanOrEqual(2);
	});
});

/** No element or attribute the strings could have made. */
function expectOnlyText(container: HTMLElement) {
	expect(container.querySelector("img")).toBeNull();
	expect(container.querySelector("script")).toBeNull();
	expect(container.innerHTML).not.toMatch(/<img|<script/i);
	for (const el of container.querySelectorAll("*")) {
		for (const attr of el.attributes) {
			expect(attr.name, el.tagName).not.toMatch(/^on/i);
		}
	}
	expect(container.querySelector('a[href^="javascript:" i]')).toBeNull();
	within(container);
}

it("labels Privacy bars and the accessible table in sessions", () => {
	const { container } = render(
		<FunnelBars
			title="Joined"
			unit="Sessions"
			steps={[
				{ label: "Step 1", count: 3 },
				{ label: "Step 2", count: 2 },
			]}
		/>,
	);
	expect(container.querySelector("th:nth-child(2)")?.textContent).toBe(
		"Sessions",
	);
	expect(container.textContent).not.toContain("People");
});
