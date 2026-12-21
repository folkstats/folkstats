import {
	cleanUrl,
	privacyPathAllowed,
	safeTerm,
	searchPropertyHost,
} from "@folkstats/core";
import { z } from "@hono/zod-openapi";
import {
	type FailureState,
	providerFailure,
	read,
	type Sender,
} from "./provider.js";

export const AI_START = "2026-05-18";
export type Scope = "overall" | "generativeAi";
export type Boundary = {
	property: string;
	hosts: string[];
	excluded: string[];
};
export type Metrics = {
	clicks: number | null;
	impressions: number | null;
	ctr: number | null;
	position: number | null;
};
export type Page = Metrics & { host: string; path: string };
export type Slice = {
	scope: Scope;
	aggregation: "byPage" | "byProperty";
	coverage: "reported" | "unreported" | "unavailable";
	total: Metrics | null;
	pages: Page[];
	redacted: number;
	capped: boolean;
};
export const PT = "America/Los_Angeles";
export const today = (date: Date) =>
	date.toLocaleDateString("sv-SE", { timeZone: PT });
export const shift = (day: string, n: number) =>
	new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
export class Refused extends Error {
	constructor(
		readonly reason: FailureState | "malformed" | "locked",
		readonly retry = 0,
	) {
		super("Search provider unavailable");
	}
}
const reject = () => {
	throw new Refused("malformed");
};
const row = z.object({
	keys: z.array(z.string()).length(1),
	clicks: z.number().int().nonnegative().nullish(),
	impressions: z.number().int().nonnegative().nullish(),
	ctr: z.number().min(0).max(1).nullish(),
	position: z.number().positive().nullish(),
});
const reply = z.object({
	responseAggregationType: z.string(),
	rows: z.array(row).optional(),
	metadata: z.unknown().optional(),
});
type Raw = z.infer<typeof row>;
function metrics(raw: Raw): Metrics {
	return {
		clicks: raw.clicks ?? null,
		impressions: raw.impressions ?? null,
		ctr: raw.ctr ?? null,
		position: raw.position ?? null,
	};
}
export function delay(header: string | null, now: Date) {
	if (!header) return 0;
	const value = /^\d+$/.test(header)
		? Number(header) * 1000
		: Date.parse(header) - now.getTime();
	return Number.isFinite(value) ? Math.max(value, 0) : 0;
}
function allowedHosts(b: Boundary) {
	const root = searchPropertyHost(b.property);
	if (!root || !b.hosts.includes(root)) throw new Refused("mismatch");
	return b.hosts.filter((h) => h === root || h.endsWith(`.${root}`));
}
// Domain totals are page-filtered. Never fall back to a property total.
function filter(b: Boundary) {
	const hosts = allowedHosts(b);
	if (!b.property.startsWith("sc-domain:")) return {};
	if (!hosts.every((h) => /^[a-z0-9.-]+$/.test(h)))
		throw new Refused("mismatch");
	const expression = `^https?://(${hosts.map((h) => h.replaceAll(".", "[.]")).join("|")})/`;
	if (expression.length > 4096) throw new Refused("mismatch");
	return {
		dimensionFilterGroups: [
			{
				groupType: "and",
				filters: [
					{ dimension: "page", operator: "includingRegex", expression },
				],
			},
		],
	};
}
export function publicPage(b: Boundary, value: string) {
	const match = /^(https?):\/\/([a-z0-9.-]+)(\/.*)$/.exec(value);
	const host = match?.[2],
		path = match?.[3];
	if (
		!host ||
		!path ||
		!allowedHosts(b).includes(host) ||
		(!b.property.startsWith("sc-domain:") && !value.startsWith(b.property))
	)
		throw new Refused("mismatch");
	if (
		!privacyPathAllowed(path) ||
		cleanUrl(value, { excludedPaths: b.excluded })?.excluded !== false
	)
		return null;
	return { host, path };
}
export function analytics(
	b: Boundary,
	send: Sender,
	token: string,
	now: () => Date,
) {
	const filtered = filter(b),
		domain = "dimensionFilterGroups" in filtered;
	const aggregation = domain ? ("byPage" as const) : ("byProperty" as const);
	const query = async (
		from: string,
		to: string,
		scope: Scope,
		dimension: "page" | "query" | "date",
		limit: number,
		startRow = 0,
	) => {
		const page = dimension === "page",
			group = page ? "byPage" : aggregation;
		const body = {
			startDate: from,
			endDate: to,
			type: "web",
			scope,
			dataState: "final",
			dimensions: [dimension],
			startRow,
			rowLimit: limit,
			aggregationType: page || domain ? "auto" : "byProperty",
			...filtered,
		};
		const response = await send(
			new Request(
				"https://www.googleapis.com/webmasters/v3/sites/" +
					encodeURIComponent(b.property) +
					"/searchAnalytics/query",
				{
					method: "POST",
					body: JSON.stringify(body),
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${token}`,
					},
					redirect: "error",
					signal: AbortSignal.timeout(6000),
				},
			),
		);
		const data = await read(response, 512 * 1024);
		if (!response.ok)
			throw new Refused(
				providerFailure(response.status, data),
				delay(response.headers.get("retry-after"), now()),
			);
		const parsed = reply.safeParse(data);
		if (!parsed.success || parsed.data.metadata != null) return reject();
		if (parsed.data.responseAggregationType !== group)
			throw new Refused("mismatch");
		const rows = parsed.data.rows ?? [];
		if (rows.length > limit) return reject();
		const unique = new Set<string>();
		for (const r of rows) {
			const key = r.keys[0];
			if (
				!key ||
				unique.has(key) ||
				(scope === "generativeAi" && r.position != null) ||
				(r.clicks == null && r.impressions == null)
			)
				return reject();
			if (
				dimension === "date" &&
				(!z.iso.date().safeParse(key).success || key < from || key > to)
			)
				return reject();
			unique.add(key);
		}
		return rows;
	};
	const dates = async (from: string, to: string, scope: Scope) => {
		if (scope === "generativeAi" && to < AI_START) return [];
		return (
			await query(
				scope === "generativeAi" && from < AI_START ? AI_START : from,
				to,
				scope,
				"date",
				486,
			)
		)
			.map((r) => r.keys[0] as string)
			.sort();
	};
	const slice = async (day: string, scope: Scope): Promise<Slice> => {
		const empty = {
			scope,
			aggregation,
			pages: [],
			total: null,
			redacted: 0,
			capped: false,
		};
		if (scope === "generativeAi" && day < AI_START)
			return { ...empty, coverage: "unavailable" };
		const raw = (await query(day, day, scope, "date", 1))[0];
		if (!raw) return { ...empty, coverage: "unreported" };
		const pages = new Map<string, Page | null>(),
			seen = new Set<string>();
		let count = 0,
			capped = false;
		for (let offset = 0; offset < 500; offset += 250) {
			const rows = await query(day, day, scope, "page", 250, offset);
			for (const r of rows) {
				const label = r.keys[0] as string;
				if (seen.has(label)) return reject();
				seen.add(label);
				count++;
				const page = publicPage(b, label);
				if (!page) continue;
				const key = page.host + page.path;
				pages.set(key, pages.has(key) ? null : { ...page, ...metrics(r) });
			}
			if (rows.length < 250) break;
			if (offset === 250) capped = true;
		}
		const safe = [...pages.values()].filter((p): p is Page => p !== null);
		return {
			scope,
			aggregation,
			coverage: "reported",
			total: metrics(raw),
			pages: safe,
			redacted: count - safe.length,
			capped,
		};
	};
	return {
		dates,
		slice,
		terms: async (from: string, to: string) => {
			const rows = await query(from, to, "overall", "query", 20);
			const terms = rows.flatMap((r) => {
				const term = r.keys[0] as string;
				return safeTerm(term) ? [{ term, ...metrics(r) }] : [];
			});
			return {
				aggregation,
				scope: "overall" as const,
				withheld: "unknown" as const,
				terms,
				redacted: rows.length - terms.length,
				capped: rows.length === 20,
			};
		},
	};
}
