// Freshness on the Visitors page (#38). One flow, three states, each with its
// own folder of screenshots. The seeded data ends on 2026-12-01 and today is
// later, so every demo site is some days old. What "healthy" means here is a
// setting of the site, so the flow gives one healthy demo site the longest
// stale threshold through the sites API, leaves the default (two days) on the
// silent site, and uses the demo site with no events for the setup state. It
// writes one setting and no event, so the count test and the smoke flow read
// the same numbers in the same run.
import { expect, test } from "./fixtures.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

const MAX_STALE_MINUTES = 43_200;

/** Every demo site with its freshness, from the API as a client would read it. */
async function demoSites(origin) {
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	const out = [];
	for (const site of list.sites.filter((s) => s.demo)) {
		const res = await fetch(`${origin}/v1/sites/${site.id}/query/totals`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ range: { preset: "7d" }, metrics: ["events"] }),
		});
		const body = await res.json();
		out.push({ ...site, freshness: body.freshness });
	}
	return out;
}

test("Visitors skips tracker warnings and keeps first-event setup (#661)", async ({
	page,
	stack,
	screenshots,
}) => {
	const sites = await demoSites(stack.origin);
	const never = sites.filter((s) => s.freshness.state === "never");
	expect(never).toHaveLength(1);
	const withEvents = sites
		.filter((s) => s.freshness.last_event_at !== null)
		.sort((a, b) =>
			a.freshness.last_event_at.localeCompare(b.freshness.last_event_at),
		);
	const silent = withEvents[0];
	const healthy = withEvents[withEvents.length - 1];
	expect(silent.id).not.toBe(healthy.id);

	// The one setting this flow writes.
	const patched = await fetch(`${stack.origin}/v1/sites/${healthy.id}`, {
		method: "PATCH",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({
			settings: { stale_after_minutes: MAX_STALE_MINUTES },
		}),
	});
	expect(patched.status).toBe(200);

	const checkReport = async () => {
		await expect(page.locator("[data-freshness]")).toHaveCount(0);
		await expect(page.locator("main")).not.toContainText(
			/Last event|The tracker may have stopped|Waiting for the first event|How fresh this site|\bStale\b/,
		);
	};

	// Healthy.
	await page.goto(`${stack.origin}/s/${healthy.slug}/visitors`);
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		healthy.hostnames[0],
	);
	await checkReport();
	await screenshots(page, "freshness-fresh");

	// The API reports a stale site. Historical visitors are still available.
	expect(silent.freshness.state).toBe("stale");
	await page.goto(
		`${stack.origin}/s/${silent.slug}/visitors?from=2026-11-01&to=2026-11-10`,
	);
	await expect(page.getByRole("table", { name: "Visitors" })).toBeVisible();
	await checkReport();
	await screenshots(page, "freshness-stale");

	// Never received. A setup state, and no row of zeros.
	await page.goto(`${stack.origin}/s/${never[0].slug}/visitors`);
	await expect(page.getByRole("heading", { name: "Set up" })).toBeVisible();
	await checkReport();
	await screenshots(page, "freshness-never");
});
