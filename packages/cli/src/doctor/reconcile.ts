import { automatic } from "../stripe/compare.js";
import {
	blind,
	type CheckSpec,
	fail,
	type Outcome,
	pass,
	skip,
} from "./framework.js";

export const reconcileCheck: CheckSpec = {
	id: "reconcile",
	summary:
		"Compare seven days of Stripe movements with each connected site's revenue.",
	needs: ["server"],
	run: async (context) => {
		const results: Outcome[] = [];
		const now = Date.now(),
			period = {
				since: new Date(now - 7 * 86400000).toISOString(),
				until: new Date(now).toISOString(),
			};
		for (const site of await context.sites()) {
			if (site.settings.analytics_mode === "privacy") {
				results.push(
					skip(
						"Stripe reconciliation is unavailable in Privacy mode.",
						site.slug,
					),
				);
				continue;
			}
			let connection: Awaited<ReturnType<typeof context.stripeConnection>>;
			try {
				connection = await context.stripeConnection(site);
			} catch {
				results.push(
					blind(
						"Cannot read the Stripe connection for reconciliation.",
						"Check read access.",
						site.slug,
					),
				);
				continue;
			}
			for (const mode of ["test", "live"] as const) {
				if (!connection.modes[mode].secret_held) continue;
				const report = await automatic(
					context,
					context.api,
					site,
					connection,
					mode,
					period,
					now,
				);
				const label = `Stripe ${mode}, last seven days`;
				if (report.status === "blind")
					results.push(
						blind(
							`${label}. ${report.reason}`,
							"Check Stripe read permissions or supply a complete statement.",
							site.slug,
						),
					);
				else if (report.status === "difference")
					results.push(
						fail(
							`${label}. ${report.missing_locally.length} missing locally, ${report.missing_upstream.length} missing upstream, ${report.mismatched.length} changed.`,
							"Run reconcile with --json and inspect the movements before backfilling.",
							site.slug,
							report,
						),
					);
				else if (!report.currencies.length)
					results.push(
						skip(`${label}. Neither side has movements.`, site.slug),
					);
				else
					results.push(
						pass(
							`${label}. Site movements match under current settings. This does not check settlements.`,
							site.slug,
							report,
						),
					);
			}
		}
		return results.length
			? results
			: [skip("No connected Stripe mode to reconcile.")];
	},
};
