// Judges measured results against the mark. Pure: no clock, no network.
//
// results.warm[name] is the list of counted runs, each { ms, status }.
// results.cold[name] is the first run after the restart, { ms, status }.
// A line is a pass only when every counted run answered 200 and took less
// than the limit. Exactly on the limit is a miss. A line with no result is a
// miss. A result that no line of the mark knows is an error, because a
// request that is measured and not marked would never be judged.

function median(sorted) {
	const mid = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[mid]
		: (sorted[mid - 1] + sorted[mid]) / 2;
}

function judgeWarm(line, runs, counted) {
	if (runs === undefined || runs.length === 0) {
		return {
			name: line.name,
			limit_ms: line.limit_ms,
			verdict: "miss",
			reasons: ["no result"],
		};
	}
	const reasons = [];
	if (runs.length < counted) {
		reasons.push(`only ${runs.length} of ${counted} counted runs`);
	}
	const bad = runs.filter((run) => run.status !== 200);
	if (bad.length > 0) {
		const statuses = [...new Set(bad.map((run) => run.status))].join(", ");
		reasons.push(`${bad.length} run(s) answered status ${statuses}`);
	}
	const times = runs.map((run) => run.ms).sort((a, b) => a - b);
	const over = times.filter((ms) => ms >= line.limit_ms);
	if (over.length > 0) {
		reasons.push(
			`${over.length} run(s) at or over ${line.limit_ms} ms, the slowest ${Math.round(times.at(-1))} ms`,
		);
	}
	return {
		name: line.name,
		limit_ms: line.limit_ms,
		verdict: reasons.length === 0 ? "pass" : "miss",
		reasons,
		slowest_ms: times.at(-1),
		median_ms: median(times),
	};
}

function judgeCold(line, run, coldLimit) {
	if (run === undefined) {
		return { name: line.name, verdict: "miss", reasons: ["no result"] };
	}
	const reasons = [];
	if (run.status !== 200) reasons.push(`answered status ${run.status}`);
	if (run.ms >= coldLimit)
		reasons.push(`took ${Math.round(run.ms)} ms, limit ${coldLimit} ms`);
	return {
		name: line.name,
		verdict: reasons.length === 0 ? "pass" : "miss",
		reasons,
		ms: run.ms,
	};
}

export function judge(mark, results) {
	const known = new Set([...mark.lines.map((l) => l.name), ...mark.recorded]);
	for (const part of [results.warm ?? {}, results.cold ?? {}]) {
		for (const name of Object.keys(part)) {
			if (!known.has(name)) {
				throw new Error(`A result has no line in the mark: ${name}`);
			}
		}
	}
	const lines = mark.lines.map((line) =>
		judgeWarm(line, results.warm?.[line.name], mark.runs.counted),
	);
	const cold = mark.lines.map((line) =>
		mark.cold_limit_ms === null
			? {
					name: line.name,
					verdict: "recorded",
					ms: results.cold?.[line.name]?.ms,
				}
			: judgeCold(line, results.cold?.[line.name], mark.cold_limit_ms),
	);
	const all = [
		...lines,
		...cold.filter((entry) => entry.verdict !== "recorded"),
	];
	return {
		overall: all.every((entry) => entry.verdict === "pass") ? "pass" : "miss",
		lines,
		cold,
	};
}
