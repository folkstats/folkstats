import { z } from "zod";
import { isHistoryLabel } from "./history.js";
import { privacyPathAllowed, privacyValueAllowed } from "./privacy.js";

/** Only this public tuple can be compared to source evidence. Never
 * request the URL, follow redirects or pass query and fragment to storage. */
export function historicalDestination(value: string) {
	// Validate the original path byte for byte. A WHATWG URL parser
	// would silently remove controls, spaces and dot segments, turning
	// malformed evidence into a match for a different button.
	const raw = value.split(/[?#]/, 1)[0] ?? "";
	const match =
		/^(https?):\/\/([a-z0-9.-]+)(?::([0-9]+))?(\/[a-z0-9._~/-]*)?$/i.exec(raw);
	if (!match || match[0] !== raw) return;
	const [, scheme, host, port, path] = match;
	if (
		!host ||
		(port && port !== (scheme?.toLowerCase() === "https" ? "443" : "80"))
	)
		return;
	const label = host.toLowerCase() + (path ?? "/");
	return isHistoryLabel("destination", label) ? label : undefined;
}

const instant = z
	.string()
	.refine(
		(value) =>
			z.iso.date().safeParse(value.slice(0, 10)).success &&
			(value.length === 10 ||
				/^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value.slice(10))),
	)
	.transform((value) => (value.length === 10 ? `${value}T00:00:00` : value));

const interval = { from: instant.optional(), until: instant.optional() };
function increasing(span: {
	from?: string | undefined;
	until?: string | undefined;
}) {
	return !span.from || !span.until || span.from < span.until;
}

const link = z
	.strictObject({
		...interval,
		state: z.enum(["live", "deleted", "redirect"]),
		link_id: z.string().refine((v) => privacyValueAllowed("link_id", v)),
		destination: z
			.string()
			.max(2048)
			.transform((v) => historicalDestination(v) ?? "")
			.refine((v) => v !== "" && privacyPathAllowed(v.slice(v.indexOf("/")))),
	})
	.refine(increasing);
const page = z
	.strictObject({
		...interval,
		state: z.enum(["direct", "redirect"]),
		page_id: z.string().refine((v) => privacyValueAllowed("page_id", v)),
		owner: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
		path: z.string().refine(privacyPathAllowed),
		links: z.array(link).max(200).default([]),
	})
	.refine(increasing);

/** This document stays local to the operator. Owner is an opaque,
 * site-local reference used solely to detect a reused page code. */
export const historyMappingSchema = z.strictObject({
	version: z.literal(1),
	site_id: z.uuid(),
	source: z.string(),
	target: z.string(),
	zone: z.string(),
	pages: z.array(page).min(1).max(5000),
});
export type HistoryMapping = z.infer<typeof historyMappingSchema>;
