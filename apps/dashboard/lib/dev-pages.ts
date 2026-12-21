/**
 * The pages that exist for development and for the browser tests, `/kit` and
 * `/kit/hostile`. They answer only when the dashboard's environment has
 * METRICS_DEV_PAGES set to 1, and answer 404 otherwise, in the image too. A
 * normal install never sets it. The value is read when the request comes in,
 * so the same image serves both.
 */
export function devPagesEnabled(
	env: Record<string, string | undefined>,
): boolean {
	return env.METRICS_DEV_PAGES === "1";
}
