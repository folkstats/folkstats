"use client";
import { consent } from "@folkstats/web/browser";
export function Choices() {
	return (
		<>
			<p>Count visits on public pages?</p>
			<button id="give" type="button" onClick={() => consent(true)}>
				Allow analytics
			</button>{" "}
			<button id="deny" type="button" onClick={() => consent(false)}>
				Decline analytics
			</button>
		</>
	);
}
