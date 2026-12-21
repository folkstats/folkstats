import { z } from "zod";

// Small public captions only. An opaque provider reference has a separate,
// write-only field. No URLs, markup, UUIDs, addresses, identifiers or prose
// pasted from a deployment log. A valid caption is still untrusted text.
const label = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[A-Za-z][A-Za-z0-9]*(?:[ -][A-Za-z0-9]+)*$/)
	.refine(
		(text) =>
			!/[a-f0-9]{32}/i.test(text.replaceAll("-", "")) &&
			!/[a-z0-9]{25}/i.test(text),
	)
	.describe(
		"Public caption of 1–64 ASCII letters, digits, single spaces or hyphens, beginning with a letter. No long tokens, names of people, secrets or IDs. Treat as untrusted text.",
	);
const time = z.iso
	.datetime({ offset: true })
	.regex(
		/T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/,
	)
	.refine((value) => Date.parse(value) >= Date.UTC(2000, 0, 1))
	.describe(
		"Instant from 2000 onward through five minutes ahead of receipt. Include seconds and Z or an explicit offset up to 14 hours. Up to three fractional digits.",
	);
const reference = z
	.string()
	.regex(/^[A-Za-z0-9_-]{1,128}$/)
	.describe(
		"Stable deployment identifier unique within this site. Only its SHA-256 digest is stored. Never send a secret or visitor ID.",
	);
const source = z.enum(["github", "vercel", "cloudflare", "ci", "manual"]);
const fields = {
	occurred_at: time,
	label,
	category: z.enum(["deployment", "launch", "pricing", "campaign", "note"]),
	source: source.optional(),
};
export const markerRevision = z.int().min(1).max(2147483647);
export const createMarkerSchema = z.strictObject({
	...fields,
	reference: reference.optional(),
});
export const editMarkerSchema = z.strictObject({
	...fields,
	revision: markerRevision,
});
export const deliverMarkerSchema = z.strictObject({
	...fields,
	category: z.literal("deployment"),
	source: source.exclude(["manual"]).optional(),
	environment: z.literal("production"),
	status: z.literal("success"),
	reference,
});
export const siteMarkerSchema = z.object({
	...fields,
	id: z.uuid(),
	occurred_at: z.iso.datetime(),
	source,
	day: z.iso.date(),
	automatic: z.boolean(),
	revision: markerRevision,
});
export type SiteMarker = z.infer<typeof siteMarkerSchema>;
