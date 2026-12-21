// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AddSite } from "./add-site";

const refresh = vi.fn();
const { send, push } = vi.hoisted(() => ({ send: vi.fn(), push: vi.fn() }));
vi.mock("@/lib/api/server", () => ({
	createSiteApi: send,
	PermissionError: class extends Error {},
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));
afterEach(() => vi.clearAllMocks());

function click(name: string) {
	fireEvent.click(screen.getByRole("button", { name }));
}
function change(name: string, value: string) {
	fireEvent.change(screen.getByLabelText(name), { target: { value } });
}
function start() {
	render(<AddSite csrfToken="synthetic" />);
	click("Add site");
	change("Domain", "Shop.test");
}

it("preserves owner edits and asks about consent before creating a Privacy site", async () => {
	start();
	expect(screen.getByText("Name and slug").closest("details")?.open).toBe(
		false,
	);
	expect((screen.getByLabelText("Site name") as HTMLInputElement).value).toBe(
		"shop.test",
	);
	expect((screen.getByLabelText("Slug") as HTMLInputElement).value).toBe(
		"shop-test",
	);
	change("Site name", "My shop");
	change("Slug", "shop");
	change("Domain", "shop.example");
	change("Time zone", "Europe/Stockholm");
	click("Create site");
	expect(send).not.toHaveBeenCalled();
	fireEvent.click(screen.getByLabelText("Wait for consent"));
	send.mockResolvedValueOnce("created");
	click("Create site");
	click("Create site");
	await waitFor(() => expect(push).toHaveBeenCalledWith("/setup/shop"));
	expect(refresh).toHaveBeenCalledOnce();
	expect(send).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledWith("synthetic", {
		hostname: "shop.example",
		name: "My shop",
		slug: "shop",
		time_zone: "Europe/Stockholm",
		analytics_mode: "privacy",
		require_consent: true,
		respect_gpc: true,
	});
});

it("keeps all choices after a slug conflict and never navigates on failure", async () => {
	start();
	for (const label of [
		"Extended",
		"Count immediately",
		"Respect Global Privacy Control",
	]) {
		fireEvent.click(screen.getByLabelText(label));
	}
	send.mockResolvedValueOnce("slug");
	click("Create site");
	expect((await screen.findByRole("alert")).textContent).toMatch(/slug/i);
	expect(screen.getByText("Name and slug").closest("details")?.open).toBe(true);
	change("Slug", "new-shop");
	send.mockRejectedValueOnce(new Error("untrusted"));
	click("Create site");
	await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
	expect(send).toHaveBeenLastCalledWith(
		"synthetic",
		expect.objectContaining({
			slug: "new-shop",
			analytics_mode: "extended",
			require_consent: false,
			respect_gpc: false,
		}),
	);
	expect((await screen.findByRole("alert")).textContent).not.toContain(
		"untrusted",
	);
	expect(push).not.toHaveBeenCalled();
});

it("clears the draft on cancel and makes no request for a URL", async () => {
	start();
	change("Domain", "https://shop.test");
	fireEvent.click(screen.getByLabelText("Wait for consent"));
	click("Create site");
	expect((await screen.findByRole("alert")).textContent).toMatch(/domain/i);
	click("Cancel");
	click("Add site");
	expect((screen.getByLabelText("Domain") as HTMLInputElement).value).toBe("");
	expect(send).not.toHaveBeenCalled();
});
