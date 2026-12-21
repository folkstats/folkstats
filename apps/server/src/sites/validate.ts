/**
 * Checks for what a client may give when it makes or changes a site. Since
 * #82 they live in `packages/core`, beside the config file's schema, so the
 * API and the file share one set of rules and limits. This module keeps the
 * server's imports where they were.
 */
export {
	isCurrency,
	isSlug,
	isTimeZone,
	MAX_SLUG_LENGTH,
	MAX_TIME_ZONE_LENGTH,
	normalizeHostname,
} from "@folkstats/core";
