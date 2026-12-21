import { createHash } from "node:crypto";
import type { ApiClient, components } from "@folkstats/api-client";
import { isTimeZone } from "@folkstats/core";
import { ApiError, answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { loadCredentials } from "../credentials.js";
import { fields, printJson } from "../output.js";
import { prepareHistory } from "../plausible/bridge.js";
import { options } from "../plausible/options.js";
import { readPlausiblePlan } from "../plausible/plan.js";
import { count, day } from "../plausible/reports.js";

type Status = components["schemas"]["HistoricalStatus"];
const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLAN = /^[0-9a-f]{64}$/;
function identifier(context: CommandContext, name: string) {
	const value = context.values[name];
	if (typeof value !== "string" || !UUID.test(value))
		throw new UsageError(`Supply a lowercase UUID with --${name}.`);
	return value;
}
function selection(context: CommandContext) {
	return {
		id: identifier(context, "target-id"),
		import_id: identifier(context, "import-id"),
	};
}
type Path = ReturnType<typeof selection>;

// Error bodies may quote fields from a submitted chunk. Keep only the status.
async function accepted<T>(
	call: Promise<{ data?: T; error?: unknown; response: Response }>,
) {
	try {
		return await answer(call);
	} catch (error) {
		if (error instanceof ApiError) throw new ApiError(error.status, null);
		throw error;
	}
}
function output(
	context: CommandContext,
	value: Record<string, string | number | boolean | null>,
) {
	if (context.json) printJson(context.io, value);
	else
		context.io.out(
			fields(
				Object.entries(value).map(([name, v]) => [
					name.replaceAll("_", " "),
					v === null ? "none" : String(v),
				]),
			),
		);
}
const invalid = () =>
	new Failure(
		"Unexpected history response. Check the import status before retrying.",
	);
async function status(
	api: ApiClient,
	path: Path | { id: string; plan: string },
) {
	const s =
		"plan" in path
			? await accepted(
					api.GET("/v1/sites/{id}/history", {
						params: { path: { id: path.id }, query: { plan: path.plan } },
					}),
				)
			: await accepted(
					api.GET("/v1/sites/{id}/history/{import_id}", { params: { path } }),
				);
	if (
		!UUID.test(s.id) ||
		("plan" in path ? s.plan !== path.plan : s.id !== path.import_id) ||
		s.site_id !== path.id ||
		!PLAN.test(s.plan) ||
		!PLAN.test(s.manifest_hash) ||
		!["ready", "active", "staging", "inactive", "stale"].includes(s.state) ||
		(s.active_id !== null && !UUID.test(s.active_id)) ||
		(s.state === "active") !== (s.active_id === s.id) ||
		!day(s.from) ||
		!day(s.to) ||
		!day(s.cutoff) ||
		!isTimeZone(s.zone) ||
		!count(s.stored) ||
		!count(s.expected) ||
		s.stored > s.expected ||
		typeof s.matches !== "boolean" ||
		typeof s.generation !== "string" ||
		!PLAN.test(s.generation)
	)
		throw invalid();
	return s;
}
function summary(s: Status) {
	const {
		site_id,
		id,
		active_id,
		plan,
		state,
		from,
		to,
		zone,
		cutoff,
		expected,
		stored,
		matches,
	} = s;
	return {
		site_id,
		id,
		active_id,
		plan,
		state,
		from,
		to,
		zone,
		cutoff,
		expected,
		stored,
		matches,
	};
}

async function verified(context: CommandContext) {
	const id = identifier(context, "target-id");
	const plan = context.values.plan;
	if (typeof plan !== "string" || !PLAN.test(plan))
		throw new UsageError("Supply the plan fingerprint with --plan.");
	const { base, key } = options(context);
	const credentials = loadCredentials(context.env, {
		key: true,
		required: true,
	});
	if (
		credentials.url?.origin === base ||
		credentials.apiKey === key ||
		id === key
	)
		throw new UsageError(
			"Use separate Plausible and Folkstats origins and credentials.",
		);
	const api = context.api();
	const preview = await readPlausiblePlan(context);
	const batch = prepareHistory(preview, plan);
	const site = await accepted(
		api.GET("/v1/sites/{id}", { params: { path: { id } } }),
	);
	if (
		site.id !== id ||
		site.slug !== batch.manifest.target ||
		site.time_zone !== batch.manifest.zone ||
		site.archived_at !== null
	)
		throw new Failure(
			"Check the destination site, reporting zone and archive state.",
		);
	return { api, id, ...batch };
}
async function revision(
	v: Awaited<ReturnType<typeof verified>>,
	path: Path,
	staging = false,
) {
	const s = await status(v.api, path);
	const m = v.manifest;
	if (
		!s.matches ||
		s.target !== m.target ||
		s.source !== m.source ||
		s.zone !== m.zone ||
		s.api !== m.api ||
		s.from !== m.from ||
		s.to !== m.to ||
		s.cutoff !== m.cutoff ||
		s.plan !== m.plan ||
		s.manifest_hash !== v.manifestHash ||
		(!staging && s.stored !== v.expected) ||
		s.expected !== v.expected ||
		(s.state !== "ready" &&
			s.state !== "active" &&
			!(staging && s.state === "staging"))
	)
		throw new Failure(
			"The import is incomplete, stale or does not match the confirmed plan.",
		);
	return s;
}
export async function applyPlausible(context: CommandContext) {
	const batch = await verified(context);
	const { api, id, manifest, chunks } = batch;
	const result = await accepted(
		api.POST("/v1/sites/{id}/history", {
			params: { path: { id } },
			body: manifest,
		}),
	);
	if (!UUID.test(result.id)) throw invalid();
	const path = { id, import_id: result.id };
	let duplicates = 0;
	try {
		await revision(batch, path, true);
		for (const body of chunks) {
			const { outcome } = await accepted(
				api.POST("/v1/sites/{id}/history/{import_id}/chunks", {
					params: { path },
					body,
				}),
			);
			if (outcome === "duplicate") duplicates++;
			else if (outcome !== "stored") throw invalid();
		}
		const s = await revision(batch, path);
		output(context, {
			...summary(s),
			chunks: chunks.length,
			duplicates,
			mixed_goal_days: batch.mixed_goal_days,
		});
	} catch (error) {
		// A lost response after commit can leave a complete revision. Give the
		// operator its id without exposing source labels or the transport error.
		output(context, { site_id: id, id: result.id, status: "check_import" });
		throw error;
	}
}
export async function activatePlausible(context: CommandContext) {
	const path = selection(context);
	const batch = await verified(context);
	const current = await revision(batch, path);
	const { target, plan } = batch.manifest;
	const result = await accepted(
		batch.api.POST("/v1/sites/{id}/history/{import_id}/activate", {
			params: { path },
			body: { target, plan, manifest_hash: batch.manifestHash, confirm: true },
		}),
	);
	if (result.id !== path.import_id) throw invalid();
	output(context, {
		site_id: path.id,
		id: result.id,
		state: "active",
		mixed_goal_days: batch.mixed_goal_days,
		from: current.from,
		to: current.to,
		cutoff: current.cutoff,
		zone: current.zone,
	});
}
export async function statusPlausible(context: CommandContext) {
	const plan = context.values.plan;
	if (
		plan !== undefined &&
		(context.values["import-id"] !== undefined ||
			typeof plan !== "string" ||
			!PLAN.test(plan))
	)
		throw new UsageError(
			"Supply either --import-id or a plan fingerprint with --plan.",
		);
	const path =
		plan === undefined
			? selection(context)
			: { id: identifier(context, "target-id"), plan };
	output(context, summary(await status(context.api(), path)));
}
// The operator reviews a particular import, row count and target. The server
// also checks the generation in the write transaction after this re-read.
function impact(
	context: CommandContext,
	action: "rollback" | "remove",
	current: Status,
	prior: Status | null,
) {
	const preview = createHash("sha256")
		.update(
			JSON.stringify([
				action,
				current.generation,
				summary(current),
				prior && summary(prior),
			]),
		)
		.digest("hex");
	const confirmed = context.values.confirm === true;
	const supplied = context.values.preview;
	if (confirmed && (typeof supplied !== "string" || !PLAN.test(supplied)))
		throw new UsageError(
			"Preview the change first and pass its digest with --preview and --confirm.",
		);
	if (supplied !== undefined && supplied !== preview)
		throw new Failure("The impact has changed. Preview the change again.");
	return { confirmed, preview };
}

export async function rollbackPlausible(context: CommandContext) {
	const path = selection(context);
	const native = context.values.native === true;
	if (native === (context.values.restore !== undefined))
		throw new UsageError(
			"Choose --native or --restore with a previously active import id.",
		);
	const target = native ? null : identifier(context, "restore");
	if (target === path.import_id)
		throw new UsageError("Choose a different import to restore.");
	const api = context.api();
	const current = await status(api, path);
	if (current.state !== "active")
		throw new Failure("Only the active import can be rolled back.");
	const prior = target
		? await status(api, { id: path.id, import_id: target })
		: null;
	if (
		prior &&
		(!prior.matches ||
			prior.state !== "inactive" ||
			prior.active_id !== current.id)
	)
		throw new Failure(
			"The selected revision cannot be restored. Check both imports.",
		);
	const { confirmed, preview } = impact(context, "rollback", current, prior);
	if (confirmed) {
		const result = await accepted(
			api.POST("/v1/sites/{id}/history/{import_id}/rollback", {
				params: { path },
				body: { target, generation: current.generation, confirm: true },
			}),
		);
		if (result.id !== target) throw invalid();
	}
	output(context, {
		...summary(current),
		action: "rollback",
		preview,
		state: confirmed ? "inactive" : current.state,
		active_id: confirmed ? target : current.active_id,
		confirmed,
		restore: target,
		restore_cutoff: prior?.cutoff ?? null,
		restore_rows: prior?.stored ?? 0,
		impact: target
			? "Restore the earlier revision and keep the current import."
			: "Use native history only and keep the current import.",
	});
}
export async function removePlausible(context: CommandContext) {
	const path = selection(context);
	const api = context.api();
	const current = await status(api, path);
	if (current.state === "active")
		throw new Failure("Roll back the active import before removing it.");
	const { confirmed, preview } = impact(context, "remove", current, null);
	if (confirmed) {
		const result = await accepted(
			api.DELETE("/v1/sites/{id}/history/{import_id}", {
				params: { path },
				body: { confirm: true, generation: current.generation },
			}),
		);
		if (result.id !== path.import_id) throw invalid();
	}
	output(context, {
		...summary(current),
		action: "remove",
		preview,
		state: confirmed ? "removed" : current.state,
		confirmed,
		impact:
			"Permanently remove this import and its rollback option. Keep native rows and all other imports.",
	});
}
