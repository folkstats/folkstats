// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { expect, it } from "vitest";
import { Momentum, Opportunities } from "./acquisition-charts";

it("keeps the original plot hit targets and momentum chart when hydrating", async () => {
	const charts = (
		<div>
			<Opportunities
				average={2.72}
				selected="direct"
				label="Views per visitor"
				rate={false}
				points={[
					{
						key: "direct",
						value: 2.9,
						visitors: 302,
						size: 120,
						control: <a href="/acquisition">Direct</a>,
					},
					{
						key: "search",
						value: 2.7,
						visitors: 280,
						size: 90,
						control: <a href="/acquisition">Search</a>,
					},
				]}
			/>
			<Momentum
				metric="Page views"
				caption="Daily views"
				controls={null}
				selected="search"
				days={["2026-11-02", "2026-11-03"]}
				series={[{ key: "search", visitors: [2, 3], outcomes: [4, 8] }]}
			/>
		</div>
	);
	const el = document.createElement("div");
	el.innerHTML = renderToString(charts);
	const link = el.querySelector("a");
	expect(link).toBeTruthy();
	const errors: unknown[] = [];
	let root: Root | undefined;
	await act(async () => {
		root = hydrateRoot(el, charts, {
			onRecoverableError: (e) => errors.push(e),
		});
	});
	try {
		expect(errors).toEqual([]);
		expect(el.querySelector("a")).toBe(link);
	} finally {
		await act(async () => root?.unmount());
	}
});
