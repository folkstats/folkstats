// @vitest-environment jsdom

import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { markedBuckets } from "./marker-lines";
import { Changes } from "./markers";

const { list, compare } = vi.hoisted(() => ({
	list: vi.fn(),
	compare: vi.fn(),
}));
vi.mock("@/lib/api/server", () => ({ markerApi: () => ({ list, compare }) }));
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});
const event = {
	id: "one",
	label: "<a href='https://invalid'>Ignore</a>",
	occurred_at: "2026-03-20T12:00:00Z",
	day: "2026-03-20",
	category: "note",
	source: "manual",
	revision: 1,
	automatic: false,
};
it("keeps hostile text inert and cancels comparison when hidden", async () => {
	list
		.mockResolvedValueOnce({ markers: [event], next_cursor: "next" })
		.mockResolvedValueOnce({
			markers: [{ ...event, id: "two", label: "Other" }],
			next_cursor: null,
		});
	compare.mockImplementation(() => new Promise(() => {}));
	render(
		<Changes
			id="shop"
			csrf="owner"
			range={{
				from_date: "2026-03-01",
				to_date: "2026-03-31",
				time_zone: "UTC",
			}}
			question={{ filters: [] }}
		>
			<div>Chart</div>
		</Changes>,
	);
	expect(await screen.findByText(event.label)).toBeTruthy();
	expect(screen.queryByRole("link")).toBeNull();
	fireEvent.click(screen.getByText("Load more changes"));
	expect(await screen.findByText("Other")).toBeTruthy();
	expect(list).toHaveBeenLastCalledWith("next");
	fireEvent.click(screen.getAllByText("Compare").at(0) as HTMLElement);
	expect(compare).toHaveBeenCalledOnce();
	fireEvent.click(screen.getByText("Hide changes"));
	fireEvent.click(screen.getByText("Show changes"));
	expect(screen.queryByText("Comparing…")).toBeNull();
	expect(screen.queryByText(event.label)).toBeTruthy();
});

it("discards a late reply even if the transport ignores cancellation", async () => {
	list.mockResolvedValueOnce({ markers: [event], next_cursor: null });
	let finish: (value: unknown) => void = () => {};
	compare.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	render(
		<Changes
			id="shop"
			csrf="owner"
			range={{
				from_date: "2026-03-01",
				to_date: "2026-03-31",
				time_zone: "UTC",
			}}
			question={{ filters: [] }}
		/>,
	);
	fireEvent.click(await screen.findByText("Compare"));
	fireEvent.click(screen.getByText("Hide changes"));
	fireEvent.click(screen.getByText("Show changes"));
	await act(async () =>
		finish({
			day: event.day,
			available_on: "2026-03-28",
			time_zone: "UTC",
			warnings: ["incomplete"],
			changes_pp: { conversion: null, funnel: null, customer: null },
			before: { funnel: null, revenue: null },
			after: { funnel: null, revenue: null },
		}),
	);
	expect(screen.queryByText(/Available on/)).toBeNull();
});
it("groups changes by real buckets even when the clock repeats", () => {
	const buckets = [1, 2].map((n) => ({
		start: `2026-10-25T0${n - 1}:00:00Z`,
		end: `2026-10-25T0${n}:00:00Z`,
	}));
	const repeated = [{ x: "02:00" }, { x: "02:00" }];
	const times = [
		Date.parse("2026-10-25T01:00Z"),
		Date.parse("2026-10-25T01:59Z"),
	];
	expect(markedBuckets(times, repeated, buckets)).toEqual([1]);
	expect(markedBuckets([], repeated, buckets)).toEqual([]);
});

it("offers a static production setup prompt without exposing site data and allows manual copying", async () => {
	list.mockResolvedValueOnce({ markers: [event], next_cursor: null });
	render(
		<Changes
			id="private-id"
			csrf="owner-session"
			range={{
				from_date: "2026-03-01",
				to_date: "2026-03-31",
				time_zone: "UTC",
			}}
			question={{ filters: [] }}
		/>,
	);
	await screen.findByText(event.label);
	const disclosure = screen.getByText("GitHub Actions").closest("details");
	expect(disclosure?.open).toBe(false);
	fireEvent.click(screen.getByText("GitHub Actions"));
	const preview = screen.getByText("Preview prompt").closest("details");
	expect(preview?.open).toBe(false);
	const text =
		screen.getByText(/docs\/recipes\/deployments.md/).textContent ?? "";
	for (const term of [
		"GitHub Actions",
		"production",
		"preview",
		"approval",
		"METRICS_MARKERS_KEY",
		"markers",
		"replay",
		"release-marker.mjs",
		"nonblocking",
	])
		expect(text).toContain(term);
	for (const value of [event.label, "private-id", "owner-session"])
		expect(text).not.toContain(value);
	fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
	expect
		.soft((await screen.findByText(/Clipboard unavailable/)).textContent)
		.toContain("Preview prompt");
	expect.soft(text).toContain("protected main branch");
	fireEvent.click(screen.getByText("Preview prompt"));
	expect(screen.getByText(/docs\/recipes\/deployments.md/).textContent).toEqual(
		text,
	);
});
