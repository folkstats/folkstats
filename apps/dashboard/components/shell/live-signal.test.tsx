// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveSignal } from "./live-signal";

const read = vi.fn();
const answer = (visitors: number, site_id = "one") => {
	const now = Date.now();
	return Response.json({
		visitors,
		site_id,
		since: new Date(now - 300000).toISOString(),
		until: new Date(now).toISOString(),
		window_seconds: 300,
	});
};
const advance = async (ms: number) => {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
};
beforeEach(() => {
	vi.useFakeTimers();
	read.mockReset().mockImplementation(() => Promise.resolve(answer(0)));
	vi.stubGlobal("fetch", read);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});
it("asks the active Live view for a reading after the rail subscribes", () => {
	const ready = () =>
		window.dispatchEvent(
			new CustomEvent("folkstats:live-count", {
				detail: { id: "one", visitors: 23 },
			}),
		);
	window.addEventListener("folkstats:live-ready", ready);
	try {
		render(<LiveSignal id="one" onLive />);
		expect(screen.getByText("23")).toBeTruthy();
		expect(read).not.toHaveBeenCalled();
	} finally {
		window.removeEventListener("folkstats:live-ready", ready);
	}
});
it("draws the rail sparkline from fresh samples only", async () => {
	read
		.mockResolvedValueOnce(answer(3))
		.mockResolvedValueOnce(answer(7))
		.mockRejectedValueOnce(new Error("offline"));
	const view = render(<LiveSignal id="one" onLive={false} />);
	await advance(0);
	expect(view.container.querySelector("polyline")).toBeNull();
	await advance(30000);
	expect(
		view.container
			.querySelector("polyline")
			?.getAttribute("points")
			?.split(" "),
	).toHaveLength(2);
	expect(view.container.querySelector("svg title")?.textContent).toContain(
		"3, 7",
	);
	await advance(30000);
	expect(view.container.querySelector("polyline")).toBeNull();
});
it("keeps the rail signal site-local, clears a failed count and reuses Live updates", async () => {
	read
		.mockResolvedValueOnce(answer(7))
		.mockRejectedValueOnce(new Error("offline"));
	const view = render(<LiveSignal id="one" onLive={false} />);
	await advance(0);
	expect(screen.getByText("7")).toBeTruthy();
	await advance(30000);
	expect(screen.queryByText("7")).toBeNull();
	view.rerender(<LiveSignal id="two" onLive />);
	const send = (id: string) =>
		fireEvent(
			window,
			new CustomEvent("folkstats:live-count", { detail: { id, visitors: 31 } }),
		);
	send("one");
	expect(screen.queryByText("31")).toBeNull();
	send("two");
	expect(screen.getByText("31")).toBeTruthy();
	await advance(40000);
	expect(read).toHaveBeenCalledTimes(2);
	expect(screen.queryByText("31")).toBeNull();
});
