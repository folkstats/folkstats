/**
 * The tracker as a classic script, the file `/script.js` serves. It exposes one
 * tracker as `window.folkstats` and the legacy alias `window.moltedMetrics`.
 * The build bundles it with the core in
 * `tracker.ts` into one classic script (`dist/raw/script.js`) and then
 * minifies it (`build-script.mjs`), so everything a comment says here is gone
 * from the served file, which has a budget of 3 KB gzipped (see
 * `size.test.ts`). What the tracker sends and when is described in
 * `tracker.ts`. This file only reads the settings and the queue.
 *
 * Settings are `data-` attributes on its own tag. `data-site` is required and
 * with none the script does nothing at all. `data-endpoint` is optional and
 * defaults to `/api/event` on the origin the script came from. `data-manual`
 * means no automatic page view. `data-exclude` lists paths that are never
 * sent, comma separated, each exact or ending in `/*`. `data-params` lists
 * extra query parameter names to send, comma separated and in lower case.
 * An empty `data-persistent` opts into the site's HTTPS cookie transport.
 * `data-require-consent`, with any value, means analytics wait until the
 * page calls `consent(true)` (#93). `data-respect-gpc="false"` turns off the
 * refusal on Global Privacy Control. `data-marker` is sent with every page
 * view and custom event, so a traffic rule of the site can mark the traffic
 * of the pages that carry it as its own (#114).
 *
 * Nothing in here may throw into the page that loaded it.
 */
import { create, endpointFrom } from "./tracker.js";

try {
	const tag = document.currentScript;
	if (tag !== null) {
		const src = "src" in tag ? String(tag.src) : "";
		const site = tag.getAttribute("data-site");
		if (src && site) {
			const attr = (name: string) =>
				(tag.getAttribute(name) ?? "")
					.split(",")
					.map((part) => part.trim())
					.filter(Boolean);
			const wait = tag.getAttribute("data-require-consent") !== null;
			const tracker = create({
				site,
				endpoint: endpointFrom(tag.getAttribute("data-endpoint"), src),
				manual: tag.getAttribute("data-manual") !== null,
				exclude: attr("data-exclude"),
				params: attr("data-params"),
				wait,
				persistent: tag.getAttribute("data-persistent") === "",
				gpc: tag.getAttribute("data-respect-gpc") !== "false",
				marker: tag.getAttribute("data-marker") ?? "",
			});

			// A site in transition may have two stubs, sometimes sharing q.
			// Install each alias independently so a locked name cannot block the other.
			const queues: ArrayLike<unknown>[][] = [];
			for (const name of ["moltedMetrics", "folkstats"]) {
				try {
					const early = (window as unknown as Record<string, unknown>)[name];
					const q = typeof early === "function" && (early as { q?: unknown }).q;
					if (Array.isArray(q) && q.length && !queues.includes(q))
						queues.push(q);
				} catch {}
				try {
					Object.defineProperty(window, name, {
						value: tracker.api,
						writable: true,
						configurable: true,
					});
				} catch {}
			}
			// Separate queues have no common clock. A grant can allow
			// the initial view, but cannot date earlier actions. Keep
			// sign-outs and let any refusal override all grants.
			let queued = queues.flat();
			if (queues.length > 1) {
				const refused = queued.some(
					(call) => call?.[0] === "consent" && call[1] !== true,
				);
				if (wait || refused)
					queued = queued.filter(
						(call) =>
							call?.[0] === "reset" || (!refused && call?.[0] === "consent"),
					);
				if (refused) queued.push(["consent", false]);
			}
			tracker.start(queued);
		}
	}
} catch {
	// Nothing a tracker does may break the page that loaded it.
}
