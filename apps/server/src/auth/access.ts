import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import type { Access } from "./keys.js";

/**
 * Who the gate let through (#55). The owner's session may do everything. A
 * key may do what its scopes allow, on its one site when it is restricted to
 * one. The gate sets this before any route under /v1 runs.
 */
export function accessOf(c: Context<AppEnv>): Access {
	const access = c.get("access");
	// The gate sets it for every request it lets through. A route that runs
	// without it was reached some other way, and answers 500 rather than
	// guess who is asking.
	if (access === undefined) throw new Error("The gate did not run.");
	return access;
}

/** The one site a key restricted to a site may reach, or null for every site. */
export function onlySiteOf(c: Context<AppEnv>): string | null {
	const access = accessOf(c);
	return access.kind === "key" ? access.siteId : null;
}
