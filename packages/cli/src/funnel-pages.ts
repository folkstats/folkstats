import type { ApiClient, components } from "@folkstats/api-client";
import { funnelSlugSchema } from "@folkstats/core";
import { answer, Failure } from "./client.js";

/** A cursor must be the last returned slug and advance on each request. */
export async function* listFunnels(
	api: ApiClient,
	id: string,
	includeRevision = false,
): AsyncGenerator<components["schemas"]["ListedFunnel"]> {
	let after: string | undefined;
	for (;;) {
		const page = await answer(
			api.GET("/v1/sites/{id}/funnels", {
				params: {
					path: { id },
					query: {
						...(after ? { after } : {}),
						...(includeRevision ? { include_revision: "true" } : {}),
					},
				},
			}),
		);
		const next = page.next_after;
		if (
			next !== null &&
			(!funnelSlugSchema.safeParse(next).success ||
				next !== page.funnels.at(-1)?.slug ||
				next <= (after ?? ""))
		)
			throw new Failure("The server returned an invalid funnel cursor.");
		yield* page.funnels;
		if (next === null) return;
		after = next;
	}
}
