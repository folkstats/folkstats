// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import EmailPage from "./page";

const { lookupSite } = vi.hoisted(() => ({ lookupSite: vi.fn() }));
vi.mock("@/lib/sites", () => ({ lookupSite }));
vi.mock("@/lib/api/owner", () => ({
	ownerSession: async () => ({ csrf_token: "fake" }),
}));
afterEach(cleanup);

async function show({
	digest = false,
	silence = false,
	recipientCount = 2,
	sales = "off",
} = {}) {
	lookupSite.mockResolvedValueOnce({
		status: "found",
		analyticsMode: sales === "off" ? "privacy" : "extended",
		site: { name: "Studio", hostnames: ["studio.test"] },
		email: {
			recipientCount,
			sales,
			digest,
			silence,
			mode: "combined",
			weekday: 3,
		},
	});
	render(await EmailPage({ params: Promise.resolve({ slug: "studio" }) }));
}

it("distinguishes selected recipients from delivery when alerts are off (#527)", async () => {
	await show();
	expect(screen.getByText("2 recipients selected")).toBeTruthy();
	expect(screen.queryByText("Reports and alerts off")).toBeNull();
	expect(screen.getAllByText("Off")).toHaveLength(2);
});

it("keeps combined report timing and delivery limits visible (#527)", async () => {
	await show({ digest: true });
	expect(screen.getByText("Delivery unverified")).toBeTruthy();
	expect(screen.getByText("Wednesday")).toBeTruthy();
	expect(
		screen.getByText(/Combined reports wait/).closest("[hidden]"),
	).toBeNull();
});

it("shows delivery uncertainty for alerts without reports (#527)", async () => {
	await show({ silence: true });
	expect(screen.getByText("Delivery unverified")).toBeTruthy();
	expect(screen.queryByText("Sales alerts")).toBeNull();
});

it("distinguishes a selected schedule with no recipients from unverified delivery (#527)", async () => {
	await show({ digest: true, recipientCount: 0 });
	expect(screen.getByText("No recipients selected")).toBeTruthy();
	expect(screen.getByText("No delivery without recipients")).toBeTruthy();
	expect(screen.getByText("Wednesday")).toBeTruthy();
});

it("includes sales alerts in the Extended delivery state (#527)", async () => {
	await show({ sales: "every" });
	expect(screen.getByText("Delivery unverified")).toBeTruthy();
	expect(screen.getByText("Every sale")).toBeTruthy();
});
