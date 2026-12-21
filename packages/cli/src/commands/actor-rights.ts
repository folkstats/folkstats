import { userIdSchema } from "@folkstats/core";
import { answer } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { printJson } from "../output.js";

async function apply(ctx: CommandContext, action: "delete" | "exclude") {
	const id = ctx.positionals[0] ?? "";
	if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
		throw new UsageError("Supply the site UUID.");
	const type = ctx.values.type;
	if (type !== "user" && type !== "visitor")
		throw new UsageError("Give --type user or --type visitor.");
	// Keep all significant spaces. Never guess which of several IDs to erase.
	const actor = (await ctx.input()).replace(/\r?\n$/, "");
	if (
		!userIdSchema.safeParse(actor).success ||
		actor.includes("\uFFFD") ||
		(type === "visitor" && !/^[a-f0-9]{32}$/.test(actor))
	)
		throw new UsageError("Supply one exact ID on standard input.");
	const body = { actor, type, confirm: true } as const;
	const params = { path: { id } };
	const api = ctx.api();
	const data = await answer(
		action === "delete"
			? api.POST("/v1/sites/{id}/actors/delete", { body, params })
			: api.POST("/v1/sites/{id}/actors/exclude", { body, params }),
	);
	if (ctx.json) return printJson(ctx.io, { outcome: data.outcome });
	ctx.io.out(
		action === "delete"
			? "History deleted. Accounting records remain."
			: "Exclusion saved. Existing history remains.",
	);
}
export const deleteActor = (ctx: CommandContext) => apply(ctx, "delete");
export const excludeActor = (ctx: CommandContext) => apply(ctx, "exclude");
