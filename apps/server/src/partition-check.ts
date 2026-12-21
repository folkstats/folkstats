import { describeError, type Logger } from "./log.js";
import type { EventStore, PartitionCheck } from "./store/event-store.js";

/** How many months after the current one the boot check looks at. */
export const BOOT_MONTHS_AHEAD = 3;

/**
 * Runs the partition check and logs a warning for each missing month and for
 * rows in the default partition. It never throws and never stops the boot. A
 * check that cannot run logs that it could not, so a blind check does not
 * look healthy. Returns the check, or null when it could not run.
 */
export async function reportPartitions(
	store: EventStore,
	logger: Logger,
	now: Date,
	monthsAhead = BOOT_MONTHS_AHEAD,
): Promise<PartitionCheck | null> {
	try {
		const check = await store.checkPartitions(now, monthsAhead);
		for (const month of check.missingMonths) {
			logger.log({
				level: "warn",
				event: "partitions_missing",
				// Written here from a date. Never request data.
				message: `The events table has no partition for ${month}. Events for that month land in the default partition until the partitions_ahead job makes it. GET /v1/jobs shows whether that job runs.`,
			});
		}
		if (check.defaultPartitionRows > 0) {
			logger.log({
				level: "warn",
				event: "partitions_strays",
				count: check.defaultPartitionRows,
				message:
					"Events sit in the default partition because no month holds their time.",
			});
		}
		return check;
	} catch (error) {
		logger.log({
			level: "error",
			event: "partitions_check_failed",
			...describeError(error),
		});
		return null;
	}
}
