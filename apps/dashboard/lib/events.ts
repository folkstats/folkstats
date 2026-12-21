import { serverApi } from "@/lib/api/owner";
import type { ApiClient, BreakdownAnswer } from "@/lib/api/server";
import {
	exceedsFilterLimit,
	type Kind,
	kindFilter,
	PAGE_SIZE,
	parseFilters,
	parseOffset,
	parseRangeChoice,
	selectedKinds,
} from "@/lib/query-state";

export function eventsView(params: URLSearchParams, defaults?: Kind[]) {
	const range = parseRangeChoice(params);
	const kinds = selectedKinds(params, defaults);
	const filters = parseFilters(params);
	const limited = exceedsFilterLimit(
		params,
		Boolean(defaults || params.has("kinds")),
	);
	const changed =
		kinds.join() !== selectedKinds(new URLSearchParams(), defaults).join();
	return {
		range,
		kinds,
		offset: parseOffset(params, "events"),
		count: filters.length + Number(changed),
		limited,
		filters: [
			...kindFilter(defaults || params.has("kinds") ? kinds : undefined),
			...filters,
		],
	};
}

// This is a site-wide counter for calendar dates in UTC. No name or actor
// survives a rejected request. Never fold these into the filtered counts.
async function capLoss(
	api: ApiClient,
	id: string,
	range: BreakdownAnswer["range"],
) {
	try {
		const { data } = await api.GET("/v1/sites/{id}/drops", {
			params: {
				path: { id },
				query: { from: range.from_date, to: range.to_date },
			},
		});
		if (!data) return null;
		return {
			count:
				data.reasons.find((item) => item.reason === "event_name_cap")?.count ??
				0,
			complete: data.counter?.complete === true,
		};
	} catch {
		return null;
	}
}

export async function loadEvents(
	id: string,
	extended: boolean,
	view: ReturnType<typeof eventsView>,
) {
	try {
		const api = await serverApi();
		if (!api) return null;
		const { range, filters, offset } = view;
		const { data, response } = await api.POST(
			"/v1/sites/{id}/query/breakdown",
			{
				params: { path: { id } },
				body: {
					dimension: "event_name",
					metrics: extended ? ["events"] : ["events", "visitors"],
					...(extended && { event_details: true }),
					filters,
					offset,
					limit: PAGE_SIZE,
					range:
						range.kind === "preset"
							? { preset: range.preset }
							: { from: range.from, to: range.to },
				},
			},
		);
		if (!data)
			return response.status === 403 && !extended ? "restricted" : null;
		return { data, loss: await capLoss(api, id, data.range) };
	} catch {
		return null;
	}
}
