import { createHash } from "node:crypto";
import { type HistoryMapping, historyMappingSchema } from "@folkstats/core";
import { UsageError } from "../command.js";
import type { HistoricalReport } from "./plan.js";

type Page = HistoryMapping["pages"][number];
type Link = Page["links"][number];

// JSON.parse keeps the last value of a duplicate member. For ownership
// input that could silently discard a conflicting claim. Scan only after
// successful parsing. Decode names so escaped spellings also collide.
function repeatedField(text: string) {
	const scopes: Set<string>[] = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "{") scopes.push(new Set());
		if (text[i] === "}") scopes.pop();
		if (text[i] !== '"') continue;
		const start = i;
		while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
		let after = i + 1;
		while (after < text.length && /\s/.test(text.charAt(after))) after++;
		if (text[after] !== ":") continue;
		const name = JSON.parse(text.slice(start, i + 1));
		const keys = scopes.at(-1);
		if (!keys || keys.has(name)) return true;
		keys.add(name);
	}
	return false;
}

export function localMapping(
	text: string,
	p: { site: string; target: string; zone: string; key: string },
	targetId: unknown,
) {
	const invalid = () =>
		new UsageError(
			"Invalid mapping. Use up to 2 MiB of JSON on standard input. Check version, site ID, source, target, zone, public codes, paths, destinations and increasing local validity dates.",
		);
	if (!text || Buffer.byteLength(text) > 2097152 || text.includes(p.key))
		throw invalid();
	let data: unknown;
	try {
		data = JSON.parse(text);
		if (repeatedField(text) || JSON.stringify(data).includes(p.key))
			throw invalid();
	} catch {
		throw invalid();
	}
	const parsed = historyMappingSchema.safeParse(data);
	if (!parsed.success) throw invalid();
	const map = parsed.data;
	if (
		map.source !== p.site ||
		map.target !== p.target ||
		map.zone !== p.zone ||
		(targetId !== undefined && map.site_id !== targetId)
	)
		throw invalid();
	return { map, hash: createHash("sha256").update(text).digest("hex") };
}

// A day is the whole calendar interval in the verified reporting zone.
// A change inside the day leaves no trustworthy way to divide a count.
function resolve<T extends Page | Link>(
	entries: T[],
	day: string,
	next: string,
) {
	let entry: T | undefined;
	let partial = false;
	for (const candidate of entries) {
		if (!candidate.from || !candidate.until) return "missing_dates";
		if (candidate.from >= next || candidate.until <= day) continue;
		if (entry) return "ambiguous";
		entry = candidate;
		partial = candidate.from > day || candidate.until < next;
	}
	if (!entry) return "outside_interval";
	if (partial) return "partial_day";
	if (entry.state === "redirect" || entry.state === "deleted")
		return entry.state;
	return entry;
}

function resolveLink(
	page: Page,
	destination: string,
	day: string,
	next: string,
) {
	const links = page.links.filter((l) => l.destination === destination);
	if (!links.length) return "unknown_destination";
	const match = resolve(links, day, next);
	if (typeof match === "string") return match;
	// The same button cannot point to multiple places during this bucket.
	if (
		page.links.some(
			(l) =>
				l !== match &&
				l.link_id === match.link_id &&
				(!l.from || !l.until || (l.from < next && l.until > day)),
		)
	)
		return "ambiguous";
	return match;
}

export function allocate(
	map: HistoryMapping,
	reports: Record<string, HistoricalReport>,
) {
	const byPath = new Map<string, Page[]>();
	const aliases = new Map<string, Page[]>();
	const owners = new Map<string, Set<string>>();
	for (const page of map.pages) {
		const list = byPath.get(page.path) ?? [];
		list.push(page);
		byPath.set(page.path, list);
		const known = owners.get(page.page_id) ?? new Set<string>();
		known.add(page.owner);
		owners.set(page.page_id, known);
		const peers = aliases.get(page.page_id) ?? [];
		peers.push(page);
		aliases.set(page.page_id, peers);
	}
	const pages: Record<string, number> = { mapped: 0 },
		links: Record<string, number> = { mapped: 0 };
	function note(counts: Record<string, number>, reason: string) {
		counts[reason] = (counts[reason] ?? 0) + 1;
	}
	for (const report of Object.values(reports)) {
		if (report.shape !== "page" && !report.shape.startsWith("page_")) continue;
		const outbound = report.shape === "page_destination";
		for (const row of report.rows) {
			const day = row.day;
			if (!day) throw new UsageError("Missing mapping day.");
			const start = `${day}T00:00:00`;
			const next = new Date(Date.parse(day) + 86400000)
				.toISOString()
				.slice(0, 19);
			const claims = byPath.get(row.labels[0] ?? "");
			const page = claims ? resolve(claims, start, next) : "unknown_path";
			if (typeof page === "string" || owners.get(page.page_id)?.size !== 1) {
				note(pages, typeof page === "string" ? page : "owner_conflict");
				if (outbound) note(links, "unmapped_page");
				continue;
			}
			row.page_id = page.page_id;
			note(pages, "mapped");
			if (!outbound) continue;
			const destination = row.labels[1] ?? "";
			const link = resolveLink(page, destination, start, next);
			if (typeof link === "string") note(links, link);
			else {
				// A button belongs to the whole resource. Simultaneous aliases
				// must agree on both directions of the association. Missing or
				// partial evidence for another alias is not confirmation.
				const conflict = aliases.get(page.page_id)?.some((peer) => {
					if (
						peer === page ||
						peer.state === "redirect" ||
						(peer.from && peer.from >= next) ||
						(peer.until && peer.until <= start)
					)
						return false;
					if (
						!peer.from ||
						!peer.until ||
						peer.from > start ||
						peer.until < next
					)
						return true;
					const candidate = resolveLink(peer, destination, start, next);
					return (
						typeof candidate === "string" || candidate.link_id !== link.link_id
					);
				});
				if (conflict) {
					note(links, "ambiguous");
					continue;
				}
				row.link_id = link.link_id;
				note(links, "mapped");
			}
		}
	}
	return { pages, links };
}
