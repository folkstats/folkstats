// The suite makes no request that leaves the machine. Every browser context
// gets a route that lets a request through only when it goes to loopback (the
// stack, and the suite's own servers on port 0), or is a data:, blob: or
// about: address that never touches the network. Anything else is answered
// with a failure by the browser before a name is looked up, so nothing leaves
// even when a page asks. The address is recorded, and the test that caused it
// fails when it ends.

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOCAL_SCHEMES = new Set(["data:", "blob:", "about:"]);

/** True for an address that stays on this machine. */
export function isLocal(address) {
	let url;
	try {
		url = new URL(address);
	} catch {
		return false;
	}
	if (LOCAL_SCHEMES.has(url.protocol)) return true;
	if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
	return LOOPBACK.has(url.hostname);
}

/** A context's route handler and the list of addresses it refused. */
export function createGuard() {
	const refused = [];
	return {
		refused,
		async attach(context) {
			await context.route("**/*", (route) => {
				const address = route.request().url();
				if (isLocal(address)) return route.fallback();
				refused.push(address);
				return route.abort("blockedbyclient");
			});
		},
		/** The refused addresses since the last call, and then none. */
		take() {
			return refused.splice(0, refused.length);
		},
	};
}
