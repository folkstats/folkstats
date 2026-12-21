import { answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { loadCredentials } from "../credentials.js";
import { fields, printJson } from "../output.js";
import { polarSummary } from "../polar-connection.js";
import { isLoopbackHost } from "../stripe/address.js";
import { findSite } from "./sites.js";

type Mode = "test" | "live";
function modeOf({ values: { mode } }: CommandContext): Mode {
	if (mode !== "test" && mode !== "live")
		throw new UsageError("Choose --mode test or live.");
	return mode;
}

function secretFor(context: CommandContext, mode: Mode) {
	const name =
		mode === "test"
			? "METRICS_POLAR_TEST_WEBHOOK_SECRET"
			: "METRICS_POLAR_LIVE_WEBHOOK_SECRET";
	const secret = context.env[name] ?? "";
	const value = secret.slice(6);
	const decoded = Buffer.from(value, "base64");
	if (
		!secret.startsWith("whsec_") ||
		secret.length > 255 ||
		decoded.length < 16 ||
		decoded.toString("base64") !== value
	)
		throw new UsageError(
			"Supply the dedicated endpoint's signing secret privately in " +
				name +
				".",
		);
	return secret;
}

async function lifecycle(
	context: CommandContext,
	action: "preview" | "show" | "connect" | "disconnect",
) {
	const mode = action === "show" ? null : modeOf(context);
	const secret = action === "connect" && mode ? secretFor(context, mode) : null;
	const url = loadCredentials(context.env, { key: false, required: true }).url;
	if (!url || (url.protocol !== "https:" && !isLoopbackHost(url.hostname)))
		throw new Failure("Reach Folkstats over HTTPS or loopback.");
	const api = context.api();
	const { id } = await findSite(api, context.positionals[0] ?? "", "The site");
	const raw = await answer(
		api.GET("/v1/sites/{id}/polar", { params: { path: { id } } }),
	);
	let state = polarSummary(raw, id);
	if (mode) {
		const params = { path: { id, mode } };
		const revision = raw[mode].revision;
		const { webhook_url } = state[mode];
		const settings = state.settings;
		if (action !== "disconnect" && (!settings || !webhook_url))
			throw new Failure(
				"Configure Polar on the Extended site and set the server's public address before connecting.",
			);
		if (action === "connect" && secret && settings && webhook_url) {
			try {
				state = polarSummary(
					await answer(
						api.PUT("/v1/sites/{id}/polar/{mode}", {
							params,
							body: { confirm: true, revision, webhook_url, settings, secret },
						}),
					),
					id,
				);
			} catch {
				throw new Failure(
					"Could not confirm the Polar connection. Check site permissions and run polar show before retrying.",
				);
			}
			if (!state[mode].secret_held || !state[mode].secret_opens)
				throw new Failure(
					"The server could not verify the stored Polar secret.",
				);
		}
		if (action === "disconnect" && state[mode].secret_held) {
			if (!revision)
				throw new Failure(
					"Missing connection revision. Check polar show before retrying.",
				);
			state = polarSummary(
				await answer(
					api.DELETE("/v1/sites/{id}/polar/{mode}", {
						params,
						body: { confirm: true, revision },
					}),
				),
				id,
			);
			if (state[mode].secret_held)
				throw new Failure("The local Polar connection is still present.");
		}
	}
	if (context.json) return printJson(context.io, { action, mode, ...state });
	const rows: [string, string][] = [
		["Organization", state.settings?.organization_id ?? "not configured"],
		[
			"Products",
			state.settings?.product_ids.join(", ") ||
				(state.settings ? "all" : "none"),
		],
		["Require site tag", String(state.settings?.require_site_tag ?? false)],
		[
			"Trust external ID",
			String(state.settings?.trust_external_customer_id ?? false),
		],
		["API version", state.api_version],
		["Events", state.event_types.join(", ")],
	];
	for (const m of mode ? [mode] : (["test", "live"] as const)) {
		const h = state[m];
		rows.push(
			[`${m} webhook`, h.webhook_url ?? "no public address"],
			[
				`${m} secret`,
				!h.secret_held ? "absent" : h.secret_opens ? "readable" : "unreadable",
			],
			[`${m} verified`, h.last_verified_at ?? "never"],
			[`${m} result`, h.last_result ?? "none"],
			[
				`${m} last problem`,
				h.last_problem ? `${h.last_problem} at ${h.last_problem_at}` : "none",
			],
		);
	}
	context.io.out(fields(rows));
	context.io.out(
		"Only local settings are shown. The owner manages the dedicated endpoint in Polar.",
	);
}

export const polarPreview = (context: CommandContext) =>
	lifecycle(context, "preview");
export const polarConnect = (context: CommandContext) =>
	lifecycle(context, "connect");
export const polarShow = (context: CommandContext) =>
	lifecycle(context, "show");
export const polarDisconnect = (context: CommandContext) =>
	lifecycle(context, "disconnect");
