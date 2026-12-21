import {
	SITE_METADATA_KEY,
	stripeApi,
	type WebhookEndpoint,
} from "../stripe/api.js";
import { readStripeKey, type StripeMode } from "../stripe/keys.js";
import {
	blind,
	type CheckSpec,
	type DoctorContext,
	fail,
	inBatches,
	type Outcome,
	pass,
	type Site,
	type StripeConnection,
	skip,
} from "./framework.js";

type Connected = { site: Site; connection: StripeConnection };

/** An untagged checkout has no lines. An invoice can name any product or
 * price on any line. Neither is accepted by a site requiring the tag. */
function collisions(sites: Site[]): Site[] {
	const untagged = sites.filter((s) => !s.settings.stripe.require_site_tag);
	if (untagged.length < 2) return [];
	if (untagged.some((s) => s.settings.stripe.products.length === 0))
		return untagged;
	const owner = new Map<string, Site>();
	const overlap = new Set<Site>();
	for (const site of untagged) {
		for (const id of site.settings.stripe.products) {
			const first = owner.get(id);
			if (first && first !== site) {
				overlap.add(first);
				overlap.add(site);
			} else owner.set(id, site);
		}
	}
	return [...overlap];
}

async function checkMode(
	context: DoctorContext,
	mode: StripeMode,
	held: Connected[],
	incomplete: boolean,
): Promise<Outcome[]> {
	const first = held[0];
	if (!first) return [];
	const key = readStripeKey(context.env, mode);
	const label = mode === "test" ? "Test mode" : "Live mode";
	if (key.kind !== "ok")
		return [
			{
				data: { mode },
				...blind(
					`${label}. The account's endpoints cannot be listed without a valid ${key.variable}.`,
					`Set ${key.variable} to a restricted key that can list webhook endpoints.`,
				),
			},
		];
	const endpoints: WebhookEndpoint[] = [];
	let listFailed = false;
	try {
		await stripeApi({
			key: key.key,
			livemode: key.livemode,
			version: first.connection.api_version,
			...context.stripe,
		}).list((page) => endpoints.push(...page));
	} catch {
		listFailed = true;
	}
	// The account may include sites outside this caller's view. Never print
	// endpoint data or use its metadata to ask the server about another site.
	const matched = new Set<Site>();
	for (const endpoint of endpoints) {
		const named = endpoint.metadata[SITE_METADATA_KEY]?.toLowerCase();
		const found = held.find(
			({ connection }) => connection.modes[mode].endpoint_id === endpoint.id,
		);
		if (!found) {
			if (named || endpoint.url.includes("/v1/integrations/stripe/"))
				incomplete = true;
			continue;
		}
		if (
			named !== found.site.id.toLowerCase() ||
			endpoint.url !== found.connection.webhook_url ||
			matched.has(found.site)
		) {
			incomplete = true;
			continue;
		}
		matched.add(found.site);
	}
	const out: Outcome[] = [];
	const conflict = collisions([...matched]);
	if (conflict.length > 0) {
		const names = conflict.map((s) => s.slug).sort();
		const money =
			conflict.filter((s) => !s.settings.stripe.products.length).length > 1
				? "an untagged checkout or invoice"
				: "an untagged invoice";
		out.push(
			fail(
				`${label} sites ${names.join(", ")} can count ${money} more than once, so change stripe.require_site_tag or stripe.products.`,
				"Tag checkouts and subscriptions and require the tag, or give sites separate invoice filters with no unfiltered site alongside them.",
				null,
				{ mode, sites: names },
			),
		);
	}
	if (listFailed || incomplete || matched.size !== held.length) {
		out.push({
			...blind(
				`${label}. ${listFailed ? "Stripe's list of endpoints could not be read in full." : "The site connections, held endpoint ids, site metadata and webhook addresses could not all be matched."}`,
				"Run doctor without --site with read access to all sites and the account's endpoint list. Check each connection with stripe show.",
			),
			data: { mode },
		});
	}
	if (!out.length)
		out.push(
			pass(
				`${label}. No overlapping untagged rules were found on the listed account. Separate filters can still match multiple lines or a product and its price on one invoice.`,
				null,
				{ mode },
			),
		);
	return out;
}

export const stripeSharedCheck: CheckSpec = {
	id: "stripe_shared",
	summary:
		"Check sites sharing a Stripe account for overlapping untagged checkout and invoice rules.",
	needs: ["server"],
	run: async (context) => {
		const selected = await context.sites();
		const sites = selected.filter(
			(site) => site.settings.analytics_mode !== "privacy",
		);
		if (selected.length && !sites.length)
			return [skip("Stripe sharing is unavailable in Privacy mode.")];
		const reads = await inBatches(sites, 4, async (site) => {
			try {
				const connection = await context.stripeConnection(site);
				if (
					connection.site_id === site.id &&
					typeof connection.modes.test.secret_held === "boolean" &&
					typeof connection.modes.live.secret_held === "boolean"
				)
					return { site, connection };
			} catch {
				// A failed read leaves the other sites available for comparison.
			}
			return null;
		});
		const connected = reads.filter((r) => r !== null);
		const incomplete = connected.length !== sites.length;
		const out: Outcome[] = [];
		for (const mode of ["test", "live"] as const) {
			const held = connected.filter(
				(r) => r.connection.modes[mode].secret_held,
			);
			out.push(...(await checkMode(context, mode, held, incomplete)));
		}
		if (out.length) return out;
		return [
			incomplete
				? blind(
						"Some Stripe connections could not be read.",
						"Check read access to each site and run doctor again.",
					)
				: skip("No selected site holds a Stripe signing secret."),
		];
	},
};
