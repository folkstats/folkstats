import { countEvents } from "./dataset.js";
import type { DatasetOptions } from "./plan.js";

/**
 * The scale of a dataset that has about a chosen number of events (#19).
 *
 * The planted sessions and the server actors are the same at every scale, and
 * the rest grows in step with it. So the count is a fixed part plus a part
 * that is proportional to the scale. A run at scale 0 measures the first, a
 * run at scale 1 gives the second, and one more run at the chosen scale
 * corrects what is left. For a small target that refinement runs up to twice.
 * For a large one the sample is so big that the first estimate is already
 * close, and the dataset is not generated an extra time to improve it.
 */

/** Below this the fixed part alone is a large share of the dataset. */
export const MIN_TARGET_EVENTS = 5000;
const REFINE_BELOW = 300_000;

export function scaleForTarget(
	options: Omit<DatasetOptions, "scale">,
	target: number,
): number {
	if (!Number.isFinite(target) || target < MIN_TARGET_EVENTS) {
		throw new RangeError(
			`The target number of events must be a number of at least ${MIN_TARGET_EVENTS}.`,
		);
	}
	const fixed = countEvents({ ...options, scale: 0 });
	const unit = countEvents({ ...options, scale: 1 }) - fixed;
	let scale = (target - fixed) / unit;
	if (target < REFINE_BELOW) {
		for (let round = 0; round < 2; round++) {
			const count = countEvents({ ...options, scale });
			if (Math.abs(count - target) / target < 0.005) break;
			scale *= (target - fixed) / (count - fixed);
		}
	}
	return scale;
}
