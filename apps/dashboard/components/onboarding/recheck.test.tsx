// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Recheck } from "./recheck";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
	refresh.mockReset();
});
it("pauses in a hidden tab, stops after two minutes, and allows manual rechecks", () => {
	vi.useFakeTimers();
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	render(<Recheck />);
	act(() => vi.advanceTimersByTime(20000));
	expect(refresh).not.toHaveBeenCalled();
	hidden.mockReturnValue(false);
	act(() => vi.advanceTimersByTime(10000));
	expect(refresh).toHaveBeenCalledTimes(1);
	act(() => vi.advanceTimersByTime(180000));
	expect(refresh).toHaveBeenCalledTimes(9);
	fireEvent.click(screen.getByRole("button", { name: "Check again" }));
	expect(refresh).toHaveBeenCalledTimes(10);
});
it("cancels checks on leaving setup", () => {
	vi.useFakeTimers();
	const view = render(<Recheck />);
	act(() => vi.advanceTimersByTime(10000));
	view.unmount();
	act(() => vi.advanceTimersByTime(60000));
	expect(refresh).toHaveBeenCalledTimes(1);
});
