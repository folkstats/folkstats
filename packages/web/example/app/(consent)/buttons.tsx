"use client";

import { consent, track } from "@folkstats/web/browser";

// A plain import of the module, as a site's consent tool or a button would
// use it. It reaches the tracker the component started.
export function Buttons() {
	return (
		<p>
			<button id="give" type="button" onClick={() => consent(true)}>
				Accept
			</button>{" "}
			<button id="track" type="button" onClick={() => track("clicked")}>
				Click
			</button>
		</p>
	);
}
