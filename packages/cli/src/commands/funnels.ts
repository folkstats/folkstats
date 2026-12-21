import type { components } from "@folkstats/api-client";
import {
	funnelRevisionSchema,
	funnelSchema,
	funnelSlugSchema,
} from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { listFunnels } from "../funnel-pages.js";
import { printJson, table } from "../output.js";
import { findSite } from "./sites.js";

type Funnel = components["schemas"]["ListedFunnel"];

function display(
	context: CommandContext,
	data: Funnel | { funnels: Funnel[] },
) {
	const full = context.values["include-untrusted"];
	const revisions = context.values["include-revision"];
	const summary = ({
		slug,
		window_days,
		managed_by,
		purpose,
		revision,
	}: Funnel) => ({
		slug,
		window_days,
		managed_by,
		purpose,
		...(revisions && { revision }),
	});
	if (context.json) {
		printJson(
			context.io,
			full
				? data
				: "funnels" in data
					? { funnels: data.funnels.map(summary) }
					: summary(data),
		);
		return;
	}
	const items = "funnels" in data ? data.funnels : [data];
	context.io.out(
		table(
			[
				"slug",
				"days",
				"managed by",
				"purpose",
				"steps",
				...(revisions ? ["revision"] : []),
				...(full ? ["name", "definition"] : []),
			],
			items.map((f) => [
				f.slug,
				String(f.window_days),
				f.managed_by,
				f.purpose ?? "generic",
				String(f.steps.length),
				...(revisions ? [f.revision ?? "unavailable"] : []),
				...(full ? [f.name, JSON.stringify(f.steps)] : []),
			]),
		),
	);
}

async function connection(context: CommandContext) {
	const api = context.api();
	const { id } = await findSite(api, context.positionals[0] ?? "", "The site");
	return { api, id };
}

async function item(context: CommandContext) {
	const parsed = funnelSlugSchema.safeParse(context.positionals[1]);
	if (!parsed.success) throw new UsageError("Supply the funnel slug.");
	const { api, id } = await connection(context);
	return { api, path: { id, slug: parsed.data } };
}

async function definition(context: CommandContext) {
	const raw = await context.input();
	let value: unknown;
	try {
		if (Buffer.byteLength(raw) <= 2097152) value = JSON.parse(raw);
	} catch {
		// Never print the input or the parser's message.
	}
	const parsed = funnelSchema.safeParse(value);
	if (!parsed.success)
		throw new UsageError(
			"Supply one valid funnel as JSON on standard input, up to 2 MiB.",
		);
	return parsed.data;
}

export async function funnelsList(context: CommandContext) {
	const { api, id } = await connection(context);
	const funnels: Funnel[] = [];
	for await (const funnel of listFunnels(
		api,
		id,
		context.values["include-revision"] === true,
	))
		funnels.push(funnel);
	display(context, { funnels });
}

export async function funnelsShow(context: CommandContext) {
	const { api, path } = await item(context);
	display(
		context,
		await answer(
			api.GET("/v1/sites/{id}/funnels/{slug}", {
				params: {
					path,
					...(context.values["include-revision"] && {
						query: { include_revision: "true" },
					}),
				},
			}),
		),
	);
}

export async function funnelsCreate(context: CommandContext) {
	const body = await definition(context);
	const { api, id } = await connection(context);
	display(
		context,
		await answer(
			api.POST("/v1/sites/{id}/funnels", { params: { path: { id } }, body }),
		),
	);
}

export async function funnelsUpdate(context: CommandContext) {
	const revision = funnelRevisionSchema
		.optional()
		.safeParse(context.values["if-revision"]);
	if (!revision.success)
		throw new UsageError("Use the UUID from funnels show --include-revision.");
	const body = await definition(context);
	const { api, id } = await connection(context);
	display(
		context,
		await answer(
			api.PUT("/v1/sites/{id}/funnels/{slug}", {
				params: {
					path: { id, slug: body.slug },
					...(revision.data && { query: { if_revision: revision.data } }),
				},
				body,
			}),
		),
	);
}

export async function funnelsDelete(context: CommandContext) {
	const { api, path } = await item(context);
	const result = await answer(
		api.DELETE("/v1/sites/{id}/funnels/{slug}", { params: { path } }),
	);
	if (context.json) printJson(context.io, result);
	else context.io.out("Deleted the funnel.");
}
