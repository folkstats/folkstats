// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FunnelEditor } from "./funnel-editor";

const save = vi.fn();
const primary = vi.fn();
const replace = vi.fn();
const refresh = vi.fn();
vi.mock("@/lib/api/server", () => ({
	funnelApi: () => ({ save, primary }),
	PermissionError: class extends Error {},
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace, refresh }) }));
afterEach(() => vi.resetAllMocks());
const common = {
	id: "id",
	csrf: "test",
	siteSlug: "shop",
	privacy: false,
	query: "range=30d",
};
const definition = {
	slug: "join",
	name: "Join",
	window_days: 7,
	steps: [{ path: "/" }, { event: "join" }],
	managed_by: "dashboard" as const,
	revision: "e92673a3-f289-47b6-af73-3a4cb6c8c0c6",
};
const click = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
const change = (name: string, value: string) =>
	fireEvent.change(screen.getByLabelText(name), { target: { value } });
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

it("keeps literal property types and order through reordering, add, remove and a retry", async () => {
	render(<FunnelEditor {...common} definition={definition} />);
	click("Edit funnel");
	click("Add step");
	change("Event name 3", "view");
	click("Move step 3 up");
	click("Remove step 3");
	click("Add filter to step 2");
	change("Property 2.1", "pro");
	change("Type 2.1", "boolean");
	change("Value 2.1", "false");
	click("Add filter to step 2");
	change("Property 2.2", "tier");
	change("Value 2.2", "2");
	save.mockResolvedValueOnce("The funnel changed.").mockResolvedValueOnce(null);
	click("Save changes");
	expect((await screen.findByRole("alert")).textContent).toContain("changed");
	expect(refresh).not.toHaveBeenCalled();
	expect(input("Event name 2").value).toBe("view");
	fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
	await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
	expect(save).toHaveBeenLastCalledWith(
		{
			slug: "join",
			name: "Join",
			window_days: 7,
			steps: [
				{ path: "/" },
				{
					event: "view",
					filters: [
						{ key: "pro", value: false },
						{ key: "tier", value: "2" },
					],
				},
			],
		},
		definition,
	);
});

it("validates the draft before sending it, preserves user choices and cancels without writing", () => {
	render(<FunnelEditor {...common} />);
	change("Name", "A trial");
	expect(input("Slug").value).toBe("a-trial");
	change("Slug", "not ok");
	change("Name", "Trial");
	click("Create funnel");
	expect(screen.getByRole("alert").textContent).toMatch(/slug/i);
	change("Slug", "trial");
	change("Window in days", "91");
	click("Create funnel");
	expect(screen.getByRole("alert").textContent).toMatch(/90/);
	change("Window in days", "3");
	change("Page path 1", "/private?q=1");
	change("Event name 2", "start");
	click("Create funnel");
	expect(screen.getByRole("alert").textContent).toMatch(/Step 1/);
	change("Page path 1", "/pricing");
	click("Add filter to step 1");
	change("Property 1.1", "count");
	change("Type 1.1", "number");
	click("Create funnel");
	expect(screen.getByRole("alert").textContent).toMatch(/number/);
	change("Value 1.1", "42");
	click("Add filter to step 1");
	change("Property 1.2", "count");
	click("Create funnel");
	expect(screen.getByRole("alert").textContent).toMatch(/once/);
	click("Remove filter 1.2");
	click("Cancel");
	expect(save).not.toHaveBeenCalled();
	expect(replace).toHaveBeenCalledWith("/s/shop/funnels?range=30d");
});

it("offers only public Privacy filters and explains refused undeclared events", async () => {
	render(<FunnelEditor {...common} privacy />);
	change("Name", "Join");
	change("Page path 1", "/pricing");
	change("Event name 2", "joined");
	click("Add filter to step 1");
	expect(input("Property 1.1").value).toBe("page_id");
	expect(screen.queryByLabelText("Type 1.1")).toBeNull();
	change("Value 1.1", "customer");
	click("Create funnel");
	expect(save).not.toHaveBeenCalled();
	change("Value 1.1", "p_1");
	save.mockResolvedValueOnce("Check declared events and properties.");
	click("Create funnel");
	await waitFor(() =>
		expect(screen.getByRole("alert").textContent).toContain("declared"),
	);
	expect(save).toHaveBeenCalledOnce();
	expect(replace).not.toHaveBeenCalled();
});

it("can replace the primary with a config-owned funnel without offering to edit its steps", async () => {
	render(
		<FunnelEditor
			{...common}
			primarySlug="other"
			definition={{ ...definition, managed_by: "config" }}
		/>,
	);
	expect(screen.queryByText("Edit funnel")).toBeNull();
	primary.mockResolvedValueOnce(null);
	click("Replace primary");
	await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
	expect(primary).toHaveBeenCalledWith("join");
	expect(save).not.toHaveBeenCalled();
});

it("keeps the original revision if the server-rendered definition changes mid-edit", async () => {
	const { rerender } = render(
		<FunnelEditor {...common} definition={definition} />,
	);
	click("Edit funnel");
	change("Name", "Open draft");
	rerender(
		<FunnelEditor
			{...common}
			definition={{
				...definition,
				revision: crypto.randomUUID(),
				name: "Another save",
			}}
		/>,
	);
	expect(input("Name").value).toBe("Open draft");
	save.mockResolvedValueOnce("This funnel changed.");
	click("Save changes");
	await screen.findByRole("alert");
	expect(save).toHaveBeenCalledWith(
		expect.objectContaining({ name: "Open draft" }),
		definition,
	);
	click("Cancel");
	click("Edit funnel");
	expect(input("Name").value).toBe("Another save");
});

it("can clear an unavailable primary from the list without opening its report", async () => {
	primary.mockResolvedValueOnce(null);
	render(<FunnelEditor {...common} primarySlug="missing" listOnly />);
	click("Clear primary");
	await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
	expect(primary).toHaveBeenCalledWith(null);
	expect(screen.queryByRole("button", { name: "Create funnel" })).toBeNull();
});

it("keeps only compatible Privacy filters when changing an event to a page", () => {
	render(<FunnelEditor {...common} privacy definition={definition} />);
	click("Edit funnel");
	click("Add filter to step 2");
	change("Property 2.1", "link_type");
	click("Add filter to step 2");
	change("Value 2.2", "p_1");
	change("Step type 2", "path");
	expect(input("Property 2.1").value).toBe("page_id");
	expect(input("Value 2.1").value).toBe("p_1");
	expect(screen.queryByLabelText("Property 2.2")).toBeNull();
});
