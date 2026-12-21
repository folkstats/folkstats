// The existing controls stand in for the site's own preference tool.
// One example app per origin. Only the purpose choice lasts in this tab.
import { connectConsent } from "./consent.js";

const key = "example.analytics.v1";
let changed = () => {};
let blocked = false;
const tool = {
	read: () => ({ analytics: blocked ? null : sessionStorage.getItem(key) }),
	subscribe: (notify) => {
		changed = notify;
	},
};
function choose(value) {
	try {
		// On a failed write, a reload must not revive an earlier grant.
		sessionStorage.removeItem(key);
		sessionStorage.setItem(key, value);
		blocked = false;
	} catch {
		blocked = true;
	}
	changed();
}
document.querySelector("#give").onclick = () => choose("allow");
document.querySelector("#deny").onclick = () => choose("deny");

// Keep the controls and router usable even if the SDK is blocked.
const { site, endpoint } = document.querySelector(
	'meta[name="metrics"]',
).dataset;
import("./browser.js")
	.then(({ consent, init }) => {
		init({
			site,
			endpoint,
			requireConsent: true,
			respectGpc: true,
			exclude: ["/private/*"],
		});
		connectConsent(tool, consent);
	})
	.catch(() => {});

// No analytics calls in the router. The SDK follows the History API.
function render() {
	document.querySelector("#page").textContent =
		location.pathname === "/private/area"
			? "Private"
			: location.pathname === "/finish"
				? "Finish"
				: "Start";
}
for (const link of document.querySelectorAll("a")) {
	link.onclick = (event) => {
		if (
			event.button ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			event.altKey
		)
			return;
		event.preventDefault();
		history.pushState(null, "", link.href);
		render();
	};
}
addEventListener("popstate", render);
render();
