// @vitest-environment jsdom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PrivacyControls } from "./privacy-controls";

const { read, save } = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/api/server", () => ({
	privacyApi: () => ({ read, save }),
	PermissionError: class extends Error {},
}));
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});
const settings = {
	analytics_mode: "extended",
	require_consent: null,
	respect_gpc: true,
	identity_mode: "cookieless",
	cookie_lifetime: "P13M",
};
const draft = {
	short: "Current banner",
	long: "Current notice",
	review: ["Check operator"],
	settings,
	capabilities: {},
	cookie: null,
};
function result(name?: string) {
	return {
		version: 1,
		draft: true,
		evidence: { browser: "unknown" },
		live: draft,
		proposal: name
			? {
					changed: ["respect_gpc"],
					draft: {
						...draft,
						settings: { ...settings, respect_gpc: false },
						short: name,
					},
				}
			: null,
	};
}
const controls = () =>
	render(<PrivacyControls id="id" slug="shop" extended csrf="fake" />);
it("discards a delayed preview after editing even when the previous request ignores cancellation (#408)", async () => {
	let finish!: (value: unknown) => void;
	const delayed = new Promise<unknown>((resolve) => {
		finish = resolve;
	});
	read.mockResolvedValueOnce(result()).mockReturnValueOnce(delayed);
	controls();
	await screen.findByText("Current banner");
	fireEvent.click(screen.getByLabelText("Respect Global Privacy Control"));
	fireEvent.click(screen.getByText("Preview changes"));
	expect(read).toHaveBeenCalledTimes(2);
	fireEvent.change(screen.getByLabelText("Consent before collection"), {
		target: { value: "required" },
	});
	await act(async () => {
		finish(result("Discarded banner"));
		await delayed;
	});
	expect(screen.queryByText("Discarded banner")).toBeNull();
	expect((screen.getByText("Save changes") as HTMLButtonElement).disabled).toBe(
		true,
	);
});
it("requires a matching fresh read before an explicit save (#408)", async () => {
	const changed = result("Updated proposal");
	changed.live = { ...draft, short: "Updated elsewhere" };
	read
		.mockResolvedValueOnce(result())
		.mockResolvedValueOnce(result("Proposed banner"))
		.mockResolvedValueOnce(changed);
	controls();
	await screen.findByText("Current banner");
	fireEvent.click(screen.getByLabelText("Respect Global Privacy Control"));
	fireEvent.click(screen.getByText("Preview changes"));
	await screen.findByText("Proposed banner");
	fireEvent.click(screen.getByText("Save changes"));
	await screen.findByRole("alert");
	expect(save).not.toHaveBeenCalled();
	expect(screen.queryByText("Proposed banner")).toBeNull();
});

it("keeps review questions and evidence limits visible when the observations are folded (#527)", async () => {
	read.mockResolvedValueOnce(result());
	controls();
	await screen.findByText("Current banner");
	expect(screen.getByText("Check operator").closest("details")).toBeNull();
	expect(
		screen.getByText(/Retained records cannot prove/).closest("details"),
	).toBeNull();
	const evidence = screen.getByText("Tracker").closest("details");
	expect(evidence?.open).toBe(false);
	expect(evidence?.querySelector("summary")?.textContent).toBe("Live evidence");
});
