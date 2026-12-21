import { cache } from "react";
import { serverApi } from "@/lib/api/owner";

/**
 * The strangers' text of the demo data, read through the query API. It is for
 * the harness page only. It asks every site for five breakdowns over one range
 * and keeps each distinct value once. A site that cannot be read adds nothing.
 */
export const DIMENSIONS = [
	"referrer_host",
	"page_path",
	"utm_campaign",
	"event_name",
	"event_property",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type Found = Record<Dimension, string[]>;

/** The property the demo data puts its hostile text in. */
export const PROPERTY_KEY = "message";
const ROWS = 100;
const AT_ONCE = 6;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A date in the address as `YYYY-MM-DD`, or null. */
export function dateOf(value: string | string[] | undefined): string | null {
	const text = Array.isArray(value) ? value[0] : value;
	return text !== undefined && DATE.test(text) ? text : null;
}

const empty = (): Found => ({
	referrer_host: [],
	page_path: [],
	utm_campaign: [],
	event_name: [],
	event_property: [],
});

async function breakdown(
	id: string,
	dimension: Dimension,
	from: string,
	to: string,
): Promise<string[]> {
	try {
		const api = await serverApi();
		if (api === null) return [];
		const session =
			dimension === "referrer_host" || dimension === "utm_campaign";
		const { data } = await api.POST("/v1/sites/{id}/query/breakdown", {
			params: { path: { id } },
			body: {
				range: { from, to },
				metrics: [session ? "sessions" : "events"],
				dimension,
				...(dimension === "event_property"
					? { property_key: PROPERTY_KEY }
					: {}),
				filters: [],
				sort_by: "value",
				direction: "asc",
				limit: ROWS,
				offset: 0,
			},
		});
		return (data?.rows ?? []).flatMap((row) =>
			typeof row.value === "string" ? [row.value] : [],
		);
	} catch {
		return [];
	}
}

/** Every distinct value of each dimension over all sites, in byte order. */
export const loadHostile = cache(
	async (from: string, to: string): Promise<Found | null> => {
		const api = await serverApi();
		if (api === null) return null;
		const { data } = await api.GET("/v1/sites", {
			params: { query: { limit: 500 } },
		});
		if (!data || !Array.isArray(data.sites)) return null;
		const ids = data.sites.map((site) => String(site.id));
		const sets: Record<Dimension, Set<string>> = {
			referrer_host: new Set(),
			page_path: new Set(),
			utm_campaign: new Set(),
			event_name: new Set(),
			event_property: new Set(),
		};
		for (let i = 0; i < ids.length; i += AT_ONCE) {
			const chunk = ids.slice(i, i + AT_ONCE);
			const answers = await Promise.all(
				chunk.flatMap((id) =>
					DIMENSIONS.map(async (dimension) => ({
						dimension,
						values: await breakdown(id, dimension, from, to),
					})),
				),
			);
			for (const { dimension, values } of answers)
				for (const value of values) sets[dimension].add(value);
		}
		const found = empty();
		for (const dimension of DIMENSIONS)
			found[dimension] = [...sets[dimension]].sort();
		return found;
	},
);
