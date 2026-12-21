import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/**
 * False while React hydrates the HTML the server sent, and true from the
 * render right after. React does not patch an attribute that differs while it
 * hydrates, so a component that reads the address and can hydrate after a
 * navigation (one inside a Suspense boundary of a layout, which stays on the
 * page across pages) keys its output on this. It then draws itself afresh
 * once hydrated, from the address the browser is on (#80).
 */
export function useHydrated(): boolean {
	return useSyncExternalStore(
		subscribe,
		() => true,
		() => false,
	);
}
