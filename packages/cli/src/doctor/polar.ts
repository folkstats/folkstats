import { isDeepStrictEqual } from "node:util";
import { answer } from "../client.js";
import { polarSummary } from "../polar-connection.js";
import { polarComparison } from "../polar-provider.js";
import {
	blind,
	blindFrom,
	type CheckSpec,
	fail,
	type Outcome,
	pass,
	skip,
	warn,
} from "./framework.js";

const fix =
	"Run polar show and check the dedicated endpoint, mode, version, current signing secret and product selection with the owner.";
const week = 7 * 86400000;
export const polarCheck: CheckSpec = {
	id: "polar",
	needs: ["server"],
	summary:
		"Check Polar delivery evidence and compare the last seven days against independent orders and refunds.",
	run: async (context) => {
		const results: Outcome[] = [];
		const now = Date.now();
		const period = {
			since: new Date(now - week).toISOString(),
			until: new Date(now).toISOString(),
		};
		for (const site of await context.sites()) {
			if (!site.settings.polar) continue;
			if (
				site.settings.analytics_mode !== "extended" ||
				site.archived_at !== null
			) {
				results.push(skip("Polar needs an active Extended site.", site.slug));
				continue;
			}
			try {
				const raw = await answer(
					context.api.GET("/v1/sites/{id}/polar", {
						params: { path: { id: site.id } },
					}),
				);
				const state = polarSummary(raw, site.id);
				if (!isDeepStrictEqual(state.settings, site.settings.polar)) {
					results.push(
						blind("Polar settings changed during the check.", fix, site.slug),
					);
					continue;
				}
				if (!state.test.secret_held && !state.live.secret_held)
					results.push(skip("No local Polar mode is connected.", site.slug));
				for (const mode of ["test", "live"] as const) {
					const h = state[mode],
						label = `Polar ${mode}`;
					if (!h.secret_held) continue;
					const last = h.last_verified_at
						? Date.parse(h.last_verified_at)
						: NaN;
					if (
						!h.secret_opens ||
						!h.webhook_url ||
						h.last_result === "unsupported"
					) {
						results.push(
							fail(
								label +
									" has an unreadable secret, no webhook address or an unsupported last delivery.",
								fix,
								site.slug,
							),
						);
					} else if (
						!Number.isFinite(last) ||
						last > now ||
						now - last > week ||
						!h.last_result
					) {
						results.push(
							blind(
								`${label} has no verified delivery in the last seven days.`,
								fix,
								site.slug,
							),
						);
					} else if (h.last_problem) {
						results.push(
							warn(
								`${label} recorded a ${h.last_problem} delivery at ${h.last_problem_at}. A later success cannot confirm that this problem was resolved.`,
								fix,
								site.slug,
							),
						);
					} else if (
						h.last_result === "pending" ||
						h.last_result === "foreign" ||
						h.last_result === "ignored"
					) {
						results.push(
							warn(
								label +
									" verified a delivery without recording a movement. Shared organizations and pending refunds can cause this.",
								fix,
								site.slug,
							),
						);
					} else {
						results.push(
							pass(
								label +
									" recently verified a signed delivery. This cannot verify remote settings or full coverage.",
								site.slug,
							),
						);
					}
					const report = await polarComparison(
						context,
						context.api,
						site,
						mode,
						period,
					);
					const comparison = `${label} comparison for seven days.`;
					if (report.status === "blind")
						results.push(
							blind(
								`${comparison} ${report.reason}`,
								"Check the Polar read token or supply a complete statement.",
								site.slug,
							),
						);
					else if (report.status === "difference")
						results.push(
							fail(
								comparison +
									" " +
									report.missing_locally.length +
									" missing locally, " +
									report.missing_upstream.length +
									" missing upstream, " +
									report.mismatched.length +
									" changed.",
								"Inspect reconcile --provider polar before correcting records.",
								site.slug,
							),
						);
					else if (!report.currencies.length)
						results.push(
							skip(`${comparison} Neither side has movements.`, site.slug),
						);
					else
						results.push(
							pass(
								comparison +
									" Matched under current settings. Payouts were not checked.",
								site.slug,
							),
						);
				}
			} catch (error) {
				results.push(blindFrom(error, site.slug));
			}
		}
		return results;
	},
};
