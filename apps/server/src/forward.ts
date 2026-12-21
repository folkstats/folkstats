import {
	Agent,
	type IncomingMessage,
	request,
	type ServerResponse,
} from "node:http";
import { pipeline } from "node:stream";
import { errorBody } from "@folkstats/core";
import { dashboardPolicy, makeNonce } from "./csp.js";
import { MESSAGES } from "./errors.js";

/**
 * The forwarder passes a request to the dashboard and the answer back. It
 * works on raw bytes and raw headers, with node:http, and not with fetch.
 * A fetch based forwarder asks the dashboard for gzip on its own, decodes
 * the body, keeps the Content-Encoding header and so hands every client a
 * page it cannot read. Here the client's own Accept-Encoding goes through,
 * the compressed bytes come back untouched and nothing is buffered, so a
 * streamed page keeps streaming.
 *
 * Everything in the request line and the headers was written by a stranger.
 * The upstream is fixed by configuration and never read from the request.
 */

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/**
 * Headers that carry, or claim to carry, a client address or a hop chain.
 * The forwarder adds none of them and drops the ones a client sends, so the
 * dashboard cannot be told an address by a stranger either.
 */
const ADDRESS_HEADERS = new Set([
	"forwarded",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-port",
	"x-forwarded-proto",
	"x-real-ip",
	"x-client-ip",
	"x-cluster-client-ip",
	"true-client-ip",
	"cf-connecting-ip",
	"fastly-client-ip",
	"via",
]);

/** The id is made by the server. One a client or the dashboard sends is dropped. */
const REQUEST_ID = "x-request-id";

/**
 * The policy headers belong to the server. A client never chooses one, and the
 * dashboard's answer never keeps its own, so a visitor cannot pick the nonce
 * and a page cannot weaken the policy. See csp.ts.
 */
const POLICY_HEADERS = new Set([
	"content-security-policy",
	"content-security-policy-report-only",
]);
const RESPONSE_OWNED = new Set([
	...POLICY_HEADERS,
	"x-content-type-options",
	"referrer-policy",
]);

/** The headers the server sets on every answer it gives for the dashboard. */
function securityHeaders(policy: string): string[] {
	return [
		"content-security-policy",
		policy,
		"x-content-type-options",
		"nosniff",
		"referrer-policy",
		"same-origin",
	];
}

const UPSTREAM_IDLE_MS = 60_000;

/**
 * The path and query to send upstream, or null when the request target is
 * not a plain path. An absolute-form target, a leading double slash and a
 * backslash are the shapes a URL parser may read as another host, and a dot
 * segment is one it reads as another path, so they are refused and never
 * repaired.
 */
export function upstreamPath(target: string | undefined): string | null {
	if (target === undefined) return null;
	if (!target.startsWith("/")) return null;
	if (target.startsWith("//")) return null;
	if (target.includes("\\")) return null;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
	if (/[\u0000- \u007f]/.test(target)) return null;
	if (hasDotSegment(target)) return null;
	return target;
}

/**
 * True when the path holds a `.` or `..` segment, also written as `%2e`. The
 * URL the router works on resolves them, so `/health/../v1/sites` is routed to
 * `/v1/sites` while its text starts with `/health`. Every decision made on the
 * text (the Host check, the reserved prefixes, the open dashboard paths) would
 * then be made on another path than the one served (#164). A browser never
 * sends one, so such a target is refused and never repaired.
 */
function hasDotSegment(target: string): boolean {
	const end = target.search(/[?#]/);
	const pathname = end === -1 ? target : target.slice(0, end);
	return pathname.split("/").some((segment) => {
		const plain = segment.replace(/%2e/gi, ".");
		return plain === "." || plain === "..";
	});
}

function connectionTokens(value: string | undefined): string[] {
	if (value === undefined) return [];
	return value
		.split(",")
		.map((token) => token.trim().toLowerCase())
		.filter((token) => token !== "");
}

/** Flat [name, value, ...] pairs with the headers that must not cross removed. */
function filterHeaders(raw: string[], extraDrop: Set<string>): string[] {
	const out: string[] = [];
	for (let i = 0; i + 1 < raw.length; i += 2) {
		const name = raw[i] as string;
		const lower = name.toLowerCase();
		if (HOP_BY_HOP.has(lower) || extraDrop.has(lower)) continue;
		out.push(name, raw[i + 1] as string);
	}
	return out;
}

function dropList(connection: string | undefined, drop: Set<string>) {
	return new Set([...drop, ...connectionTokens(connection)]);
}

export type Forward = (
	incoming: IncomingMessage,
	outgoing: ServerResponse,
	path: string,
	requestId: string,
) => Promise<void>;

/** `origin` comes from validated configuration, for example http://dashboard:3000. */
export function createForwarder(origin: string): Forward {
	const url = new URL(origin);
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
	if (url.protocol !== "http:") {
		throw new Error("The dashboard address must use http.");
	}
	const agent = new Agent({ keepAlive: true });

	return (incoming, outgoing, path, requestId) =>
		new Promise<void>((resolve) => {
			// A new nonce for each request, made here and nowhere else.
			const policy = dashboardPolicy(makeNonce());
			const requestDrop = dropList(
				incoming.headers.connection,
				new Set([...ADDRESS_HEADERS, REQUEST_ID, ...POLICY_HEADERS]),
			);
			const upstream = request({
				agent,
				host: hostname,
				port,
				method: incoming.method,
				path,
				headers: [
					...filterHeaders(incoming.rawHeaders, requestDrop),
					"content-security-policy",
					policy,
				],
			});
			upstream.setTimeout(UPSTREAM_IDLE_MS, () => upstream.destroy());

			const finish = () => resolve();
			outgoing.once("close", () => {
				if (!outgoing.writableFinished) upstream.destroy();
				finish();
			});

			upstream.on("error", () => {
				// The cause is not shown to the client, and nothing about the
				// request is logged.
				if (!outgoing.headersSent) {
					outgoing.writeHead(502, [
						"content-type",
						"application/json",
						REQUEST_ID,
						requestId,
						...securityHeaders(policy),
					]);
					outgoing.end(
						JSON.stringify(
							errorBody("bad_gateway", MESSAGES.bad_gateway, requestId),
						),
					);
				} else {
					outgoing.destroy();
				}
			});

			upstream.on("response", (reply) => {
				const responseDrop = dropList(
					reply.headers.connection,
					new Set([REQUEST_ID, ...RESPONSE_OWNED]),
				);
				outgoing.writeHead(reply.statusCode ?? 502, [
					...filterHeaders(reply.rawHeaders, responseDrop),
					REQUEST_ID,
					requestId,
					...securityHeaders(policy),
				]);
				pipeline(reply, outgoing, () => {});
			});

			pipeline(incoming, upstream, () => {});
		});
}
