/**
 * The Host a request may name (#164). Without this check a page on a name the
 * attacker controls could point that name at this machine (DNS rebinding),
 * and the browser would then send that name as the Host and as the Origin,
 * which the form check would read as the same origin.
 *
 * A request to /v1 or to a dashboard path must name one of these:
 *
 * - a loopback name, `localhost`, `127.0.0.1` or `[::1]`, with any port;
 * - `server`, with any port, the compose service the dashboard reaches the
 *   server by (`METRICS_API_URL` is `http://server:3210` in
 *   docker-compose.yml). It has no dot, so no public DNS record can make a
 *   browser send it;
 * - the host and port of `METRICS_PUBLIC_URL`.
 *
 * Ingest, the tracker and the health probe take any Host, because a site
 * anywhere sends events and loads the script. The ids of a page,
 * `GET /api/event` (#54), are a read about one person, so that route applies
 * this check itself, after its limits, and counts a refusal (`ids-route.ts`).
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** The compose service name of the server. See docker-compose.yml. */
const COMPOSE_SERVICE = "server";
const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/;
const DEFAULT_PORT: Record<string, string> = { "http:": "80", "https:": "443" };

export function createHostCheck(
	publicUrl: string | undefined,
): (host: string | undefined) => boolean {
	let publicName: string | null = null;
	let publicPort = "";
	let defaultPort = "";
	if (publicUrl !== undefined && publicUrl !== "") {
		const url = new URL(publicUrl);
		publicName = url.hostname.toLowerCase();
		defaultPort = DEFAULT_PORT[url.protocol] ?? "";
		publicPort = url.port === "" ? defaultPort : url.port;
	}
	return (host) => {
		if (host === undefined) return false;
		const match = HOST.exec(host.toLowerCase());
		if (match === null) return false;
		const name = match[1] as string;
		if (LOOPBACK.has(name) || name === COMPOSE_SERVICE) return true;
		if (publicName === null || name !== publicName) return false;
		// A Host with no port names the default port of the public scheme.
		return (match[2] ?? defaultPort) === publicPort;
	};
}

const ANY_HOST = ["/api/event", "/script.js", "/health"];

/**
 * False for ingest, the tracker and the health probe, which take any Host.
 * The ids of a page on `GET /api/event` check it in their route (#54).
 */
export function needsHostCheck(target: string): boolean {
	const end = target.search(/[?#]/);
	const pathname = end === -1 ? target : target.slice(0, end);
	return !ANY_HOST.some(
		(prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
	);
}
