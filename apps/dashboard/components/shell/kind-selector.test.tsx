// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { selectedKinds } from "@/lib/query-state";
import { KindSelector } from "./kind-selector";

it("returns from Bots to the site's combined default without losing the date or filters", () => {
	const defaults = ["agent", "person"] as const;
	function selector(params: URLSearchParams) {
		return (
			<KindSelector
				pathname="/s/demo"
				params={params}
				kinds={selectedKinds(params, defaults)}
				defaults={defaults}
			/>
		);
	}
	const params = new URLSearchParams(
		"range=7d&filter=source.search&kinds=bot&after=cursor",
	);
	const { rerender } = render(selector(params));
	const group = () => screen.getByRole("link", { name: "People + Agents" });
	const href = group().getAttribute("href");
	expect(href).toBe(
		"/s/demo?range=7d&filter=source.search&kinds=person%2Cagent",
	);
	rerender(
		selector(new URL(String(href), "https://example.test").searchParams),
	);
	expect(group().getAttribute("aria-current")).toBe("true");
});
