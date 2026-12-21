/**
 * Whether Stripe can reach the webhook's address (#42). Stripe's webhooks
 * page says "Registered webhook endpoints must be publicly accessible HTTPS
 * URLs" (https://docs.stripe.com/webhooks, checked 2026-12-11), and HTTPS is
 * required in live mode. The command warns and goes on, so Stripe decides.
 */

const LOCAL_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".lan",
	".home.arpa",
	".test",
];

/** True for a host Stripe cannot reach from the internet. */
export function isLocalHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) {
		return true;
	}
	if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
		const [a = 0, b = 0] = host.split(".").map(Number);
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168)
		);
	}
	if (host.includes(":")) {
		return (
			host === "::1" ||
			host === "::" ||
			host.startsWith("fe80:") ||
			/^f[cd][0-9a-f]{0,2}:/.test(host) ||
			host.startsWith("::ffff:")
		);
	}
	// A single label, such as `server`, resolves only on a local network.
	return !host.includes(".");
}

/** The warnings about the webhook's address, each one sentence or two. */
export function addressWarnings(url: URL, livemode: boolean): string[] {
	const out: string[] = [];
	if (isLocalHost(url.hostname)) {
		out.push(
			`Warning. The webhook address ${url.origin} is a local address, so Stripe cannot deliver events to it, and Stripe may refuse to create the endpoint. Set METRICS_PUBLIC_URL on the server to the public HTTPS address it is reached at, then run the command again.`,
		);
	}
	if (livemode && url.protocol !== "https:") {
		out.push(
			"Warning. The webhook address is not HTTPS, and Stripe delivers live mode events to HTTPS addresses only.",
		);
	}
	return out;
}

/** True for a loopback host, where nothing crosses a network. */
export function isLoopbackHost(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "::1" ||
		/^127\.\d+\.\d+\.\d+$/.test(host)
	);
}
