import { z } from "zod";

// Deliberately narrow wire forms. URL parsing must not silently rewrite
// protocol, authority, default port, dot segments or escaped delimiters.
const host = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export function searchPropertyHost(property: string) {
	if (property.length > 512) return null;
	const domain = property.startsWith("sc-domain:");
	const value = domain
		? property.slice(10)
		: /^https?:\/\/([^/]+)\/(?:[A-Za-z0-9_-]+\/)*$/.exec(property)?.[1];
	if (
		!value ||
		value.length > 253 ||
		!host.test(value) ||
		(domain && value.startsWith("www."))
	)
		return null;
	return value;
}
export const searchPropertySchema = z
	.string()
	.max(512)
	.refine(
		(p) => !!searchPropertyHost(p),
		"Give an exact sc-domain: property or public HTTP(S) prefix ending in /.",
	);
export const searchConsoleSchema = z
	.object({
		property: searchPropertySchema,
		schedule: z
			.enum(["manual", "daily"])
			.optional()
			.describe("Default manual. Daily checks recent completed Pacific days."),
		refresh_days: z
			.number()
			.int()
			.min(1)
			.max(7)
			.optional()
			.describe("Completed Pacific days in each refresh. Default five."),
		coverage: z.enum(["url_prefix", "domain_and_children"]),
	})
	.strict()
	.refine(
		(v) =>
			v.property.startsWith("sc-domain:") ===
			(v.coverage === "domain_and_children"),
		"Coverage must match the property.",
	)
	.describe(
		"Nonsecret Search Console intent only. Exact URL prefix, or domain including its children. The owner approves the attached hosts independently. Disconnect before changing intent. Null clears intent.",
	);
export type SearchConsoleIntent = z.infer<typeof searchConsoleSchema>;
export const SEARCH_STATES = [
	"connected",
	"disconnected",
	"mismatch",
	"unreachable",
	"denied",
	"expired_or_revoked",
	"locked",
	"quota",
] as const;
