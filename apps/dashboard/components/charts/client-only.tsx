"use client";

import { type ReactNode, useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * Draws its children in the browser only. Recharts writes `style` attributes
 * into the HTML it renders on the server, and the content security policy
 * refuses a style attribute in the page's HTML. In the browser React sets a
 * style through the element's own style object, which the policy allows, so
 * the chart is drawn after the page has loaded. Until then the fallback holds
 * its place, and the table under the chart is already there.
 */
export function ClientOnly({
	children,
	fallback,
}: {
	children: ReactNode;
	fallback: ReactNode;
}) {
	const inBrowser = useSyncExternalStore(
		subscribe,
		() => true,
		() => false,
	);
	return inBrowser ? children : fallback;
}
