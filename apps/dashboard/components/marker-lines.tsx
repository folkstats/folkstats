"use client";
import { createContext, useContext } from "react";

export const ChangeInstants = createContext<readonly number[]>([]);

// Use actual bucket bounds. In autumn, a clock label can occur twice.
// Recharts indexes a category axis numerically when labels repeat.
export function markedBuckets(
	instants: readonly number[],
	rows: readonly { x: string }[],
	buckets: readonly { start: string; end: string }[],
) {
	if (!instants.length || buckets.length !== rows.length) return [];
	const duplicate = new Set(rows.map((r) => r.x)).size !== rows.length;
	const result: (number | string)[] = [];
	const times = [...instants].sort((a, b) => a - b);
	let cursor = 0;
	for (const [index, bucket] of buckets.entries()) {
		const start = Date.parse(bucket.start),
			end = Date.parse(bucket.end);
		while (cursor < times.length && (times[cursor] ?? Infinity) < start)
			cursor++;
		const row = rows[index];
		if (row && (times[cursor] ?? Infinity) < end)
			result.push(duplicate ? index : row.x);
	}
	return result;
}
export function useChangeInstants() {
	return useContext(ChangeInstants);
}
