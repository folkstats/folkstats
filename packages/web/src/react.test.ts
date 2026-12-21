/// <reference lib="dom" />
// @vitest-environment jsdom
import {
	act,
	type ComponentType,
	createElement,
	StrictMode,
	useEffect,
} from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

function Probe({ mounted }: { mounted: () => void }) {
	useEffect(() => {
		mounted();
	}, [mounted]);
	return null;
}

it("sends one manual view per committed pathname through Strict Mode effect replay (#389)", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const sent: string[] = [];
	const beacon = Object.defineProperty(navigator, "sendBeacon", {
		configurable: true,
		value: (_: string, body: string) => {
			sent.push(body);
			return true;
		},
	});
	const root = createRoot(document.createElement("div"));
	try {
		const { PageView, Folkstats, MoltedMetrics } = (await import(
			"../dist/" + "react.js"
		)) as Record<string, ComponentType<Record<string, unknown>>>;
		expect(Folkstats).toBe(MoltedMetrics);
		if (!PageView || !Folkstats) throw new Error("Missing React tracker");
		const mounted = vi.fn();
		const render = async (path: string, page_id: string) =>
			act(() =>
				root.render(
					createElement(
						StrictMode,
						null,
						createElement(Probe, { mounted }),
						createElement(Folkstats, { site: "mm_k", manual: true }),
						createElement(PageView, { path, properties: { page_id } }),
					),
				),
			);
		history.replaceState(null, "", "/first");
		await render("/first", "p_01");
		expect(mounted).toHaveBeenCalledTimes(2);
		history.pushState(null, "", "/first?tab=x");
		await render("/first", "p_01");
		history.pushState(null, "", "/second");
		await render("/superseded", "p_03");
		await render("/second", "p_02");
		expect(sent.map((body) => JSON.parse(body).properties.page_id)).toEqual([
			"p_01",
			"p_02",
		]);
	} finally {
		await act(() => root.unmount());
		Reflect.deleteProperty(beacon, "sendBeacon");
		vi.unstubAllGlobals();
	}
});
