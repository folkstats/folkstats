// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: the example runs outside turbo
import { after, type NextFetchEvent, type NextRequest } from "next/server.js";
import { createClient } from "../../node/dist/index.js";

const metrics = createClient({
	url: process.env.MM_EXAMPLE_METRICS_URL ?? "",
	apiKey: process.env.MM_EXAMPLE_INGEST_KEY ?? "",
	site: "mm_e2e_site",
});

// The matcher sees the raw path. Check escaped names and separators too.
function excluded(url: string) {
	try {
		const path = new URL(url).pathname.replace(/;[^/]*/g, "");
		const clean = new URL(`https://example.test${path}`).pathname;
		return /^\/+(?:private|consent|profiles)(?:\/|$)/.test(
			decodeURIComponent(clean),
		);
	} catch {
		return true;
	}
}

// A public page can still name an excluded page as its referrer.
function withoutPrivateReferrer(request: NextRequest): Request {
	const referrer = request.headers.get("referer");
	if (!referrer || !excluded(referrer)) return request;
	const headers = new Headers(request.headers);
	headers.delete("referer");
	return new Request(request.url, { headers });
}

export function proxy(request: NextRequest, event: NextFetchEvent) {
	if (request.method !== "GET" || excluded(request.url)) return;
	// Wait for Next to close the proxy response. The page need not wait for us.
	const closed = new Promise<void>((resolve) => after(resolve));
	event.waitUntil(
		closed.then(() =>
			metrics.pageRequest(withoutPrivateReferrer(request), {
				addressHeader: "x-real-ip",
				url:
					process.env.MM_EXAMPLE_ORIGIN +
					request.nextUrl.pathname +
					request.nextUrl.search,
			}),
		),
	);
}

export const config = {
	matcher: [
		{
			source:
				"/((?!(?:api|private|consent|profiles)(?:/|$)|_next/static(?:/|$)|_next/image(?:/|$)|sample\\.txt$|script\\.js$|favicon\\.ico$).*)",
			missing: [
				{ type: "header", key: "sec-gpc", value: "1" },
				{ type: "header", key: "next-router-prefetch" },
				{ type: "header", key: "purpose", value: "prefetch" },
				{ type: "header", key: "sec-purpose", value: "prefetch" },
			],
		},
	],
};
