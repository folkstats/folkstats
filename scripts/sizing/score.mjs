// Fixed in #101 before the first run. A tie misses. Invalid responses count
// even in warmup, independently of the nearest-rank p95.
export const marks = {
	target: {
		overview: 2000,
		funnel: 2000,
		revenue: 1000,
		journey: 1000,
		sites: 1000,
	},
	tenfold: {
		overview: 5000,
		funnel: 5000,
		revenue: 3000,
		journey: 1000,
		sites: 2000,
	},
};
export async function measure(limit, query, clock = () => performance.now()) {
	const samples = [];
	let invalid = 0;
	for (let i = -3; i < 20; i++) {
		const start = clock();
		if (!(await query())) invalid++;
		const ms = clock() - start;
		if (i >= 0) samples.push(ms);
	}
	const p95 = samples.toSorted((a, b) => a - b)[18];
	return { limit, p95, invalid, samples, pass: invalid === 0 && p95 < limit };
}
export function ingestPass({
	stored,
	accepted,
	dashboards,
	drops,
	seconds,
	memory,
}) {
	return (
		stored === 6000 &&
		accepted === 6000 &&
		dashboards === 12 &&
		seconds >= 60 &&
		stored / seconds >= 90 &&
		Object.keys(drops).length === 0 &&
		memory.length > 0 &&
		memory.every((sample) =>
			["postgres", "server", "dashboard"].every((name) => sample[name] > 0),
		)
	);
}
