import type { ApiClient, components } from "@folkstats/api-client";
import type { Statement } from "@folkstats/core";
import { answer } from "../client.js";
import type { DoctorContext, Site } from "../doctor/framework.js";
import { readStripeKey, type StripeMode } from "./keys.js";
import { type Period, providerStatement, Unseen } from "./provider.js";

type Connection = components["schemas"]["StripeConnection"];
export function connectionFor(api: ApiClient, id: string) {
	return answer(api.GET("/v1/sites/{id}/stripe", { params: { path: { id } } }));
}
export function compare(api: ApiClient, body: Statement) {
	return answer(
		api.POST("/v1/sites/{id}/query/revenue/reconcile", {
			params: { path: { id: body.site_id } },
			body,
		}),
	);
}
export async function automatic(
	context: Pick<DoctorContext, "env" | "stripe">,
	api: ApiClient,
	site: Site,
	connection: Connection,
	mode: StripeMode,
	period: Period,
	now: number,
) {
	const read = readStripeKey(context.env, mode);
	try {
		if (read.kind !== "ok")
			throw new Unseen("The mode's Stripe key is missing or refused.");
		const body = await providerStatement(
			{
				...context.stripe,
				key: read.key,
				livemode: read.livemode,
				version: connection.api_version,
			},
			site,
			connection,
			period,
			now,
		);
		return await compare(api, body);
	} catch (e) {
		return {
			status: "blind" as const,
			site_id: site.id,
			mode,
			...period,
			reason:
				e instanceof Unseen
					? e.message
					: "The provider or comparison read failed.",
		};
	}
}
