/** Shared by separately bundled copies, scoped to this document. */
const installed = Symbol.for("@folkstats/web/clicks");
const noop = () => {};

/**
 * Call once with the initialized tracker's track function and a fixed list
 * of public event names. The first caller owns the listener until cleanup.
 */
export function trackClicks(
	track: (name: string) => void,
	names: readonly string[],
): () => void {
	if (
		typeof document === "undefined" ||
		typeof track !== "function" ||
		!Array.isArray(names)
	)
		return noop;

	const page = document as Document & { [installed]?: EventListener };
	let allowed: Set<string>;
	try {
		if (page[installed] || !names.length) return noop;
		allowed = new Set(names);
	} catch {
		return noop;
	}
	let active = true;

	// Capture before a router can replace the source path. Never wait for
	// delivery or interfere with the site's handlers or default action.
	const click = (event: Event) => {
		try {
			if (!active || !event.isTrusted || !(event.target instanceof Element))
				return;
			const name = event.target
				.closest("[data-folkstats-event]")
				?.getAttribute("data-folkstats-event");
			if (name && allowed.has(name)) track(name);
		} catch {
			// A blocked tracker must not break the page.
		}
	};
	const stop = () => {
		if (!active) return;
		// Become inert even if the page blocks removal of listeners.
		active = false;
		try {
			delete page[installed];
			page.removeEventListener("click", click, true);
		} catch {}
	};
	try {
		page[installed] = click;
		page.addEventListener("click", click, { capture: true, passive: true });
		return stop;
	} catch {
		stop();
		return noop;
	}
}
