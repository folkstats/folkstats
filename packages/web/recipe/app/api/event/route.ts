// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this example runs outside turbo
import { isIP } from "node:net";

// The cookieless browser module needs only POST. Do not copy all request
// headers to the collector or return its headers, redirects or body.
export async function POST(request: Request) {
	const upstream = process.env.MM_EXAMPLE_METRICS_URL;
	const origin = process.env.MM_EXAMPLE_ORIGIN;
	if (
		!origin ||
		!upstream ||
		request.headers.get("origin") !== origin ||
		request.headers.has("sec-gpc")
	)
		return new Response(null, { status: 403 });
	const size = Number(request.headers.get("content-length"));
	if (!Number.isSafeInteger(size) || size <= 0 || size > 8192)
		return new Response(null, { status: 413 });
	const headers = new Headers({ "content-type": "text/plain", origin });
	const agent = request.headers.get("user-agent");
	if (agent) headers.set("user-agent", agent);
	// Accept a single address from a trusted front, never an incoming chain.
	const address = request.headers.get("x-real-ip");
	if (!address || !isIP(address)) return new Response(null, { status: 403 });
	headers.set("x-forwarded-for", address);
	const result = await fetch(new URL("/api/event", upstream), {
		method: "POST",
		headers,
		body: await request.arrayBuffer(),
		redirect: "error",
		signal: AbortSignal.timeout(2000),
	});
	return new Response(null, { status: result.status });
}
