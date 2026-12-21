"use client";

import { track } from "@folkstats/web/browser";

// The browser test clicks this after a flow, and waits for the event, so it
// knows every request the flow made has arrived before it counts them.
export function Marker() {
	return (
		<button id="marker" type="button" onClick={() => track("marker")}>
			Marker
		</button>
	);
}
