import { serverApi } from "@/lib/api/owner";
import {
	type Funnel,
	type FunnelQuery,
	type FunnelResult,
	getDefinition,
} from "./api/server";
import { FAILURE_WORDS } from "./overview";
import {
	type Kind,
	kindFilter,
	MAX_FILTERS,
	MAX_ROWS,
	parseFilters,
	parseRangeChoice,
	selectedKinds,
	shellParams,
} from "./query-state";
import { isSlug } from "./sites";

const dimensions = [
	["channel", "Channel"],
	["source", "Source"],
	["landing_page", "Entry page"],
	["exit_page", "Exit page"],
	["device", "Device"],
	["browser", "Browser"],
	["os", "OS"],
	["country", "Country"],
	["utm_campaign", "Campaign"],
] as const;
const SIZE = 4;
const invalid = "This funnel was not found.";
const changed =
	"The funnel changed or the report no longer matches. Reload to see the current steps.";
function error(status?: number, privacy = false) {
	if (status === 404) return invalid;
	if (status === 403 && privacy)
		return "This report is unavailable in Privacy mode. Check the step declarations and filters.";
	if (status === 503) return FAILURE_WORDS.busy;
	if (status === 504) return FAILURE_WORDS.timeout;
	return "The funnels could not be read. Try again.";
}

export function funnelView(
	query: URLSearchParams,
	privacy: boolean,
	defaults?: Kind[],
) {
	const choices = dimensions.filter(([d]) => !privacy || d !== "utm_campaign");
	const dimension = choices.find(([d]) => d === query.get("by"))?.[0];
	const raw = query.get("funnel_offset") ?? "";
	const skip = dimension && /^\d{1,4}$/.test(raw) ? Number(raw) : 0;
	const offset = skip % SIZE === 0 && skip + SIZE <= MAX_ROWS ? skip : 0;
	const slug = query.get("funnel");
	const after = query.get("after");
	const filters = parseFilters(query);
	const kinds = selectedKinds(query, defaults);
	const dates = parseRangeChoice(query);
	return {
		slug,
		after,
		choices,
		dimension,
		offset,
		privacy,
		kinds,
		filters,
		dates,
		listParams: (cursor?: string | null) => {
			const next = shellParams(query);
			if (cursor) next.set("after", cursor);
			return next;
		},
		detailParams: (name: string, by?: string, position = 0) => {
			const next = shellParams(query);
			next.set("funnel", name);
			if (after && isSlug(after)) next.set("after", after);
			if (by) next.set("by", by);
			if (position > 0) next.set("funnel_offset", String(position));
			return next;
		},
	};
}
export type FunnelView = ReturnType<typeof funnelView>;
type Index = { funnels: Funnel[]; next_after: string | null };
export async function listFunnels(
	id: string,
	after: string | null,
): Promise<Index | string> {
	if (after !== null && !isSlug(after)) return invalid;
	try {
		const api = await serverApi();
		if (!api) return error();
		const { data, response } = await api.GET("/v1/sites/{id}/funnels", {
			params: { path: { id }, query: after ? { after } : {} },
		});
		if (!data) return error(response.status);
		const { funnels, next_after } = data;
		if (
			funnels.some((f) => !isSlug(f.slug)) ||
			(next_after !== null &&
				(!isSlug(next_after) ||
					next_after <= (after ?? "") ||
					next_after !== funnels.at(-1)?.slug))
		)
			return error();
		return data;
	} catch {
		return error();
	}
}

// An owner can repair a saved definition even if the current tracking plan
// disallows its report. Never reuse counts from the failed query.
export async function editorDefinition(id: string, slug: string | null) {
	if (!slug || !isSlug(slug)) return null;
	try {
		const api = await serverApi();
		if (!api) return null;
		const { data } = await getDefinition(api, id, slug, true);
		return data?.slug === slug && data.revision ? data : null;
	} catch {
		return null;
	}
}

type Report = {
	definition: NonNullable<Awaited<ReturnType<typeof getDefinition>>["data"]>;
	result: FunnelResult;
};
export async function readFunnel(
	id: string,
	view: FunnelView,
	limit = SIZE,
): Promise<Report | string> {
	const { slug, dates, dimension, offset, filters, kinds, privacy } = view;
	if (!slug || !isSlug(slug)) return invalid;
	if (filters.length === MAX_FILTERS)
		return "Remove one filter to make room for the traffic selection.";

	try {
		const api = await serverApi();
		if (!api) return error();
		const before = await getDefinition(api, id, slug);
		if (!before.data) return error(before.response.status, privacy);
		const definition = before.data;
		const body: FunnelQuery = {
			slug,
			range:
				dates.kind === "dates"
					? { from: dates.from, to: dates.to }
					: { preset: dates.preset },
			filters: [...filters, ...kindFilter(kinds)],
			...(dimension && { dimension }),
			limit,
			offset,
		};
		const { data: result, response } = await api.POST(
			"/v1/sites/{id}/query/funnel",
			{ params: { path: { id } }, body },
		);
		if (!result) return error(response.status, privacy);
		// A revision changes even for an edit that is reversed during the
		// query. Require both reads and keep the result's row checks too.
		const after = await getDefinition(api, id, slug, true);
		if (
			!after.data ||
			!definition.revision ||
			JSON.stringify(after.data) !== JSON.stringify(definition) ||
			definition.slug !== slug ||
			result.slug !== slug ||
			result.site_id !== id ||
			result.counting_unit !== (privacy ? "session" : "actor") ||
			result.dimension !== (dimension ?? null) ||
			result.offset !== offset ||
			result.limit !== limit ||
			result.steps.length !== definition.steps.length ||
			result.rows.some((row) => row.steps.length !== definition.steps.length)
		)
			return changed;
		return { definition, result };
	} catch {
		return error();
	}
}
