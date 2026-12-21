// The site's own tool subscribes to initialization, changes and
// withdrawal. Re-read its current snapshot instead of trusting an old
// callback. Only one purpose is wired to this cookieless page tracker.
export function connectConsent(
	tool,
	consent,
	events = window,
	gpc = () => navigator.globalPrivacyControl === true,
) {
	let connected = false;
	function sync() {
		if (!connected) return;
		let grant = false;
		try {
			grant = !gpc() && tool.read()?.analytics === "allow";
		} catch {
			// A missing choice, blocked storage or failed lookup keeps tracking off.
		}
		consent(grant);
	}
	try {
		tool.subscribe(sync);
		connected = true;
	} catch {
		consent(false);
		return;
	}
	events.addEventListener("pageshow", (event) => {
		if (event.persisted) sync();
	});
	sync();
}
