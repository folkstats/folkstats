// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: this example runs outside turbo

import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { after, type NextRequest, NextResponse } from "next/server";
import { createClient } from "../../node/dist/index.js";

// Only this server-rendered, public path is measured without the browser.
// The trusted front must overwrite both headers and block direct access.
function report(request: NextRequest) {
	const h = request.headers;
	if (
		request.method !== "GET" ||
		request.nextUrl.pathname !== "/text" ||
		h.has("rsc") ||
		h.has("sec-gpc") ||
		h.get("x-site-analytics") !== "yes" ||
		!isIP(h.get("x-real-ip") ?? "")
	)
		return;
	const origin = process.env.MM_EXAMPLE_ORIGIN;
	const url = process.env.MM_EXAMPLE_METRICS_URL;
	const apiKey = process.env.MM_EXAMPLE_INGEST_KEY;
	const site = process.env.MM_EXAMPLE_SITE;
	if (!origin || !url || !apiKey || !site) return;
	// No visitor query, referrer, authorization or cookies on the report.
	const headers = new Headers();
	for (const name of [
		"x-real-ip",
		"user-agent",
		"purpose",
		"sec-purpose",
		"next-router-prefetch",
	]) {
		const value = h.get(name);
		if (value !== null) headers.set(name, value);
	}
	const page = new Request(new URL("/text", origin), { headers });
	after(async () => {
		await createClient({ url, apiKey, site }).pageRequest(page, {
			addressHeader: "x-real-ip",
			consent: true,
		});
	});
}

export function proxy(request: NextRequest) {
	const nonce = randomBytes(18).toString("base64");
	const policy = [
		"default-src 'none'",
		`script-src 'self' 'nonce-${nonce}'`,
		"connect-src 'self'",
		"img-src 'self'",
		"style-src 'self'",
		"font-src 'self'",
		"base-uri 'none'",
		"frame-ancestors 'none'",
		"form-action 'self'",
	].join("; ");
	const headers = new Headers(request.headers);
	headers.set("Content-Security-Policy", policy);
	const response = NextResponse.next({ request: { headers } });
	response.headers.set("Content-Security-Policy", policy);
	response.headers.set("Referrer-Policy", "same-origin");
	report(request);
	return response;
}
export const config = { matcher: ["/((?!_next/|api/|favicon\\.ico$).*)"] };
