import { isDeepStrictEqual } from "node:util";
import { windowDates } from "../timing/requests.mjs";

export const phases = [
	{ name: "cold", parallel: 32, cacheMs: 0 },
	{ name: "bounded", parallel: 4, cacheMs: 0 },
	{ name: "cached", parallel: 4, cacheMs: 15000 },
];
const windows = [7, 30, 366];
// Six waves. Each column is one client and switches customer every wave.
export function mix(end) {
	return Array.from({ length: 24 }, (_, i) => {
		const wave = Math.floor(i / 4);
		const days = windows[wave % 3];
		const { from, to } = windowDates(end, days);
		const busy = (wave + i) % 2 === 0;
		const id = busy ? "p_01" : i % 4 < 2 ? "p_02" : "p_04";
		return {
			days,
			from,
			to,
			id,
			owner: busy ? "fern" : "moss",
			path: `/reports/${id}?from=${from}&to=${to}`,
		};
	});
}
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const actions = (r) => count(r?.clicks) && count(r?.clickers);
const traffic = (r) => count(r?.visitors) && count(r?.views);
const group = (r) => r?.status === "ok" && Array.isArray(r.rows);
// Never bless an incomplete serial answer as the expected result.
export function complete(r, b) {
	return (
		b?.status === "ok" &&
		b.from === r.from &&
		b.to === r.to &&
		b.zone === "UTC" &&
		traffic(b) &&
		b.dailyStatus === "ok" &&
		Array.isArray(b.daily) &&
		b.daily.length === r.days &&
		b.daily.every(
			(d, i) =>
				traffic(d) && Date.parse(d.day) === Date.parse(r.from) + 86400000 * i,
		) &&
		[b.sources, b.countries, b.devices].every(
			(g) =>
				group(g) &&
				typeof g.more === "boolean" &&
				g.rows.every(
					(row) =>
						count(row?.visitors) &&
						(typeof row.label === "string" || row.label === null),
				),
		) &&
		b.clicks?.status === "ok" &&
		actions(b.clicks) &&
		group(b.links) &&
		b.links.rows.every((row) => actions(row) && typeof row.label === "string")
	);
}
function timings(rows) {
	const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
	const rank = (q) => ms[Math.ceil(q * ms.length) - 1] ?? null;
	return { n: ms.length, p50: rank(0.5), p95: rank(0.95) };
}
export function judge(requests, serial, data) {
	const {
		rows,
		site,
		attempts,
		accepted,
		stored,
		drops,
		peakMiB,
		ownerDenied,
	} = data;
	const overall = timings(rows);
	const byWindow = Object.fromEntries(
		windows.map((d) => [d, timings(rows.filter((r) => r.days === d))]),
	);
	const wrong = rows.filter(
		(r, i) =>
			r.status === 200 &&
			(r.path !== requests[i]?.path ||
				r.owner !== requests[i]?.owner ||
				!complete(r, r.body) ||
				!isDeepStrictEqual(serial.get(r.path), r.body)),
	).length;
	// One failed report can contain multiple refused sections. Count it
	// once (timeouts first). The child also records each upstream status.
	let busy = 0,
		timeouts = 0,
		errors = 0;
	for (const { status, body } of rows) {
		if (status === 200) continue;
		const reasons = [
			body?.dailyStatus,
			...["sources", "countries", "devices", "links", "clicks"].map(
				(k) => body?.[k]?.status,
			),
		];
		if (status === 504 || reasons.includes("timeout")) timeouts++;
		else if (status === 503 || reasons.includes("busy")) busy++;
		else errors++;
	}
	const totals = timings(site);
	const siteErrors = site.filter((r) => r.status !== 200 || !r.correct).length;
	// Seven query calls per complete report. Cached phases must avoid
	// at least one full set, with at least one miss per distinct URL.
	const { calls, cacheMs, elapsedMs } = data;
	const full = requests.length * 7;
	const cacheVerified =
		cacheMs === 0
			? calls === full
			: cacheMs === 15000 &&
				calls % 7 === 0 &&
				calls >= serial.size * 7 &&
				calls < full;
	// Both flows start immediately. Allow one scheduling tick at the boundary.
	const cadenceVerified =
		elapsedMs > 0 &&
		attempts >= Math.max(1, Math.floor(elapsedMs / 100)) &&
		site.length >= Math.max(1, Math.floor(elapsedMs / 1000));
	const pass =
		cacheVerified &&
		cadenceVerified &&
		rows.length === requests.length &&
		!wrong &&
		!busy &&
		!timeouts &&
		!errors &&
		ownerDenied &&
		[...rows, ...site].every((r) => Number.isFinite(r.ms) && r.ms >= 0) &&
		[overall, ...Object.values(byWindow)].every(
			(t) => t.n > 0 && t.p50 <= 1000 && t.p95 <= 3000,
		) &&
		totals.n > 0 &&
		!siteErrors &&
		totals.p95 <= 2000 &&
		peakMiB > 0 &&
		peakMiB <= 256 &&
		attempts > 0 &&
		attempts === accepted &&
		accepted === stored &&
		drops === 0;
	return {
		pass,
		cacheVerified,
		cadenceVerified,
		overall,
		windows: byWindow,
		wrong,
		busy,
		timeouts,
		errors,
		totals,
		siteErrors,
		ownerDenied,
		attempts,
		accepted,
		stored,
		drops,
		peakMiB,
	};
}
