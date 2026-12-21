import {
	type HistoryLabel,
	isHistoryLabel,
	privacyValueAllowed,
	siteSlugSchema,
} from "@folkstats/core";
import { z } from "@hono/zod-openapi";

// Plausible contract version 1. Each row has an independent distinct
// visitor count. Visits are the source's visits. Never re-label them as
// native sessions or infer a bounce count from a rounded percentage.
export const dimensions = {
	total: [],
	day: [],
	page: ["page"],
	source: ["source"],
	country: ["country"],
	device: ["device"],
	campaign: ["campaign"],
	page_source: ["page", "source"],
	page_country: ["page", "country"],
	page_device: ["page", "device"],
	page_campaign: ["page", "campaign"],
	goal: ["goal"],
	page_destination: ["page", "destination"],
} as const satisfies Record<string, readonly HistoryLabel[]>;
export const CHUNK_SIZE = 500;
const maxRows = 100000;
export const chunkIndex = z
	.int()
	.min(0)
	.max(maxRows / CHUNK_SIZE - 1);
export class HistoryError extends Error {
	constructor(
		readonly reason:
			| "missing"
			| "zone"
			| "conflict"
			| "invalid"
			| "incomplete"
			| "unavailable",
	) {
		super(`History ${reason}`);
	}
}

export function checked<S extends z.ZodType>(
	schema: S,
	input: unknown,
): z.output<S> {
	const result = schema.safeParse(input);
	if (!result.success) throw new HistoryError("invalid");
	return result.data;
}

const day = z.iso
	.date()
	.min(10)
	.max(10)
	.refine((v) => v >= "2000-01-01");
const key = {
	report: z.enum(
		Object.keys(dimensions) as [
			keyof typeof dimensions,
			...(keyof typeof dimensions)[],
		],
	),
	day: day.nullable(),
};
function grain(value: { report: keyof typeof dimensions; day: string | null }) {
	return (value.report === "total") === (value.day === null);
}
export const historyKey = z.strictObject(key).refine(grain);
const count = z.int().nonnegative();
const common = { labels: z.array(z.string().max(256)).max(2), visitors: count };
const page_id = z
	.string()
	.refine((value) => privacyValueAllowed("page_id", value))
	.optional();
const link_id = z
	.string()
	.refine((value) => privacyValueAllowed("link_id", value))
	.optional();
const traffic = z.strictObject({
	...common,
	visits: count,
	pageviews: count,
	page_id,
});
const action = z.strictObject({ ...common, events: count, page_id, link_id });
export const historyChunk = z
	.strictObject({
		...key,
		index: chunkIndex,
		rows: z
			.array(z.union([traffic, action]))
			.min(1)
			.max(CHUNK_SIZE),
	})
	.refine(grain)
	.refine((value) => {
		const labels = dimensions[value.report];
		const actions =
			value.report === "goal" || value.report === "page_destination";
		return value.rows.every(
			(row) =>
				"events" in row === actions &&
				(row.page_id === undefined || labels[0] === "page") &&
				(!("link_id" in row) ||
					row.link_id === undefined ||
					(row.page_id !== undefined && value.report === "page_destination")) &&
				row.labels.length === labels.length &&
				labels.every((kind, i) => isHistoryLabel(kind, row.labels[i] ?? "")),
		);
	});
export const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
export const historyManifest = z
	.strictObject({
		source: z
			.string()
			.min(1)
			.max(253)
			.refine(
				(v) => !v.includes("/") && isHistoryLabel("destination", `${v}/`),
			),
		api: z.enum(["v1", "v2"]),
		zone: z.string().min(1).max(128),
		from: day,
		to: day,
		cutoff: day,
		plan: fingerprint,
		slices: z
			.array(
				z
					.strictObject({
						...key,
						coverage: z.enum(["complete", "empty", "partial", "missing"]),
						rows: z.int().min(0).max(maxRows),
						imports: z.enum(["included", "excluded", "unknown"]),
					})
					.refine(grain),
			)
			.min(1)
			.max(50000),
	})
	.refine((m) => {
		if (
			m.from > m.to ||
			m.to >= m.cutoff ||
			Date.parse(m.to) - Date.parse(m.from) >= 3660 * 86400000
		)
			return false;
		const seen = new Set<string>();
		let rows = 0;
		for (const slice of m.slices) {
			const k = `${slice.report}/${slice.day}`;
			if (
				seen.has(k) ||
				(slice.day !== null && (slice.day < m.from || slice.day > m.to))
			)
				return false;
			seen.add(k);
			if (!dimensions[slice.report].length && slice.rows > 1) return false;
			if (
				slice.coverage !== "partial" &&
				(slice.coverage === "complete") !== slice.rows > 0
			)
				return false;
			rows += slice.rows;
		}
		return rows <= 2000000;
	});

const submissionSlice = historyManifest.shape.slices.element
	.safeExtend({
		coverage: z.enum(["empty", "complete", "missing"]),
		digests: z.array(fingerprint).max(maxRows / CHUNK_SIZE),
	})
	.refine(
		(slice) => slice.digests.length === Math.ceil(slice.rows / CHUNK_SIZE),
	);
export const historySubmission = historyManifest
	.safeExtend({
		target: siteSlugSchema,
		slices: z.array(submissionSlice).min(1).max(50000),
	})
	.refine((m) => m.slices.some((s) => s.coverage !== "missing"));
export const generation = fingerprint.describe(
	"Opaque revision preview. Use the generation returned for this import.",
);
export const historyStatus = z.object({
	site_id: z.uuid(),
	id: z.uuid(),
	target: siteSlugSchema,
	source: z.string(),
	api: z.enum(["v1", "v2"]),
	plan: fingerprint,
	manifest_hash: fingerprint,
	zone: z.string(),
	from: day,
	to: day,
	cutoff: day,
	state: z.enum(["staging", "ready", "active", "inactive", "stale"]),
	matches: z
		.boolean()
		.describe("The original site slug and reporting zone still match."),
	expected: z.int().nonnegative(),
	stored: z.int().nonnegative(),
	generation,
	active_id: z.uuid().nullable(),
});
export const verificationSchema = z.object({
	status: historyStatus,
	mapping_valid: z
		.boolean()
		.describe(
			"All present allocations remain consistent and declared in the destination tracking plan.",
		),
	slices: z
		.array(
			z.object({
				...key,
				coverage: z.enum(["empty", "complete", "partial", "missing"]),
				imports: z.enum(["included", "excluded", "unknown"]),
				expected: count,
				rows: count,
				digest: fingerprint,
			}),
		)
		.max(5000),
});
export type HistoryVerification = z.infer<typeof verificationSchema>;
export type HistoryStatus = z.infer<typeof historyStatus>;

export type HistoryManifest = z.infer<typeof historyManifest>;
export type HistoryChunk = z.infer<typeof historyChunk>;
export type HistoryDataset = Omit<HistoryManifest, "slices"> & {
	id: string;
	version: 1;
};
export interface HistorySlice {
	coverage: HistoryManifest["slices"][number]["coverage"];
	imports: HistoryManifest["slices"][number]["imports"];
	expected: number;
	rows: HistoryChunk["rows"];
}

/** Preview reads always name the exact revision. Public writes require
 * the extra target and digests enforced by historySubmission. */
export interface HistoryStore {
	verify(siteId: string, id: string): Promise<HistoryVerification>;
	begin(siteId: string, manifest: unknown): Promise<string>;
	stage(
		siteId: string,
		id: string,
		chunk: unknown,
	): Promise<"stored" | "duplicate">;
	status(siteId: string, id: string): Promise<HistoryStatus>;
	statusByPlan(siteId: string, plan: string): Promise<HistoryStatus>;
	activate(
		siteId: string,
		id: string,
		plan: string,
		target?: string,
		manifestHash?: string,
	): Promise<void>;
	active(siteId: string): Promise<HistoryDataset | null>;
	read(
		siteId: string,
		id: string,
		key: unknown,
		index?: number,
	): Promise<HistorySlice>;
	rollback(
		siteId: string,
		current: string,
		target: string | null,
		generation?: string,
	): Promise<void>;
	remove(siteId: string, id: string, generation?: string): Promise<void>;
}
