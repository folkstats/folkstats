import { serverApi } from "@/lib/api/owner";
import type { Decision } from "@/lib/api/server";
import type { Kind, View } from "@/lib/query-state";
import type { TimelineActor } from "@/lib/timeline-view";

export async function decisionFor(
	id: string,
	actor: TimelineActor,
): Promise<Decision | null | undefined> {
	try {
		const api = await serverApi();
		if (!api) return;
		const { data } = await api.POST("/v1/sites/{id}/traffic-override", {
			params: { path: { id } },
			body: { type: actor.type, actor: actor.actor },
		});
		return data?.override;
	} catch {
		return;
	}
}
export async function loadTraffic(id: string, view: View, kinds: Kind[]) {
	const range =
		view.range.kind === "preset"
			? { preset: view.range.preset }
			: { from: view.range.from, to: view.range.to };
	try {
		const api = await serverApi();
		if (!api) return null;
		const { data } = await api.POST("/v1/sites/{id}/query/traffic", {
			params: { path: { id } },
			body: { range, kinds },
		});
		if (!data) return null;
		if (!kinds.includes("crawler")) return { data, bots: undefined };
		try {
			const declared = await api.GET("/v1/sites/{id}/bots", {
				params: {
					path: { id },
					query: { from: data.from, to: data.to, limit: "1" },
				},
			});
			return { data, bots: declared.data?.bots.slice(0, 5) ?? null };
		} catch {
			return { data, bots: null };
		}
	} catch {
		return null;
	}
}
