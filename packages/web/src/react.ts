"use client";
/**
 * The React component (#86), `@folkstats/web/react`, for the Next.js
 * App Router and other React apps. `<Folkstats site="..." />` starts the
 * tracker of `@folkstats/web/browser` once, with its props as the
 * options of `init`, and renders nothing. Put it in the root layout.
 *
 * It needs nothing from Next.js. In automatic mode the tracker sends a page
 * view on load and whenever the History API or the back button changes the
 * path, and not when only the search parameters or the fragment change. That
 * the App Router moves this way was shown on Next.js 16.5.0 by
 * e2e/next-app.spec.mjs on 2026-12-10. It imports the module rather than a
 * copy of it, so `track` imported anywhere in the app reaches this tracker.
 *
 * It is an assumption, not checked here, that a layout that is a server
 * component cannot pass it a function such as `beforeSend`. A site that
 * wants one can render it from its own client component.
 */
import { useEffect, useRef } from "react";
import { type InitOptions, init, page, type TrackerEvent } from "./browser.js";

export type FolkstatsProps = InitOptions;
export type MoltedMetricsProps = FolkstatsProps;
export { Folkstats as MoltedMetrics };

export function Folkstats(props: FolkstatsProps): null {
	// biome-ignore lint/correctness/useExhaustiveDependencies: init runs once per page, and a later change of the props changes nothing
	useEffect(() => {
		init(props);
	}, []);
	return null;
}

/** Render alongside a manual tracker in a persistent layout. Pass the
 * committed pathname without a query or fragment and that route's data. */
export function PageView({
	path,
	properties,
}: {
	path: string;
	properties?: TrackerEvent["properties"];
}): null {
	const last = useRef<string | null>(null);
	useEffect(() => {
		// Strict Mode replays effects. A new properties object or a query
		// change is not a new page. Skip superseded renders on navigation.
		if (path !== location.pathname || last.current === path) return;
		last.current = path;
		page(properties);
	}, [path, properties]);
	return null;
}
