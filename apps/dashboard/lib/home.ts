import { isSlug } from "@/lib/sites";
import { isDefaultView, type SitesView } from "@/lib/sites-view";

/** What the home page does with the sites it was given. */
export type HomeDecision =
	| { kind: "redirect"; slug: string }
	| { kind: "empty" }
	| { kind: "list" }
	| { kind: "unavailable" };

/**
 * The one decision of the home page, kept pure so each case is tested with
 * no server. `sites` is what the summary answered, or null when it could not
 * be read, which is not an empty install.
 *
 * An install with exactly one site that is not archived goes straight to that
 * site. An install with none shows how to add one. Both only hold for the
 * whole install, so a person who is searching or looking at archived sites is
 * never sent away and never told there are no sites. The slug comes from the
 * API and is checked against the server's rule again before it is trusted.
 */
export function decideHome(input: {
	sites: { slug: string; archived_at: string | null }[] | null;
	view: SitesView;
}): HomeDecision {
	if (input.sites === null) return { kind: "unavailable" };
	if (!isDefaultView(withoutOrder(input.view))) return { kind: "list" };
	const [only] = input.sites;
	if (
		!input.view.all &&
		input.sites.length === 1 &&
		only !== undefined &&
		only.archived_at === null &&
		isSlug(only.slug)
	) {
		return { kind: "redirect", slug: only.slug };
	}
	if (input.sites.length === 0) return { kind: "empty" };
	return { kind: "list" };
}

/** The sort changes the order and not which sites there are. */
function withoutOrder(view: SitesView): SitesView {
	return {
		q: view.q,
		archived: view.archived,
		sort: "visitors",
		direction: "desc",
	};
}
