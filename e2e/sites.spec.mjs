// The Sites page (#118), the first page of the dashboard, on the seeded stack
// with its 24 demo sites. The seeded data ends on a fixed day in the past, so
// no demo site has a visitor in the last 24 hours. To give the page something
// to show, the flow sends a few page views now through the real event route to
// three demo sites, each with its own user agent so each is its own visitor,
// and waits until the summary shows them. It then reads the page against the
// API's own summary and against the numbers it sent.
//
// What the flow writes, and puts back. Page views to three demo sites, which
// stay (an event cannot be taken back, and the count test reads the same total
// before and after its own event). A stale limit on every demo site that has
// events, so the page shows healthy sites with a real zero beside the one that
// went silent, and the previous limits are restored. A pin, set and cleared
// from the page, and an archived site, both removed at the end.
import { createServer } from "node:http";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";
import { serverLogs } from "./stack.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

const LONG_LIMIT = 43_200;
const count = (n) => n.toLocaleString("en-US");

const json = async (res) => {
	expect(res.status, await res.clone().text()).toBeLessThan(300);
	return res.json();
};
const patch = (origin, id, body) =>
	fetch(`${origin}/v1/sites/${id}`, {
		method: "PATCH",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});

const summary = async (origin, query = "") =>
	json(await fetch(`${origin}/v1/sites/summary${query}`, { headers: auth }));

/** Sends page views now. Each user agent is its own visitor. */
async function sendViews(origin, site, agents) {
	for (const [i, agent] of agents.entries()) {
		const res = await fetch(`${origin}/api/event`, {
			method: "POST",
			headers: { "content-type": "text/plain", "user-agent": agent },
			body: JSON.stringify({
				site: site.site_key,
				type: "pageview",
				url: `https://${site.hostnames[0]}/page-${i}`,
			}),
		});
		expect(res.status).toBe(202);
	}
}

/** What the page prints for one row, read from its parts. */
async function readRows(page) {
	const rows = page.getByTestId("site-card");
	const out = [];
	for (let i = 0; i < (await rows.count()); i++) {
		const row = rows.nth(i);
		out.push({
			slug: await row.getAttribute("data-slug"),
			freshness: await row.getAttribute("data-freshness"),
			pinned: (await row.getAttribute("data-pinned")) === "true",
			name: (await row.getByTestId("card-name").textContent()).trim(),
			visitors:
				(await row.getByTestId("card-visitors").count()) === 0
					? null
					: (await row.getByTestId("card-visitors").textContent()).trim(),
		});
	}
	return out;
}

async function iconOnly(control, title) {
	await expect(control).toHaveText("");
	await expect(control).toHaveAttribute("title", title);
	await expect(control.locator("svg")).toBeVisible();
}

test("site cards lead with a local domain mark and explain compact metrics on demand", async ({
	page,
	stack,
}) => {
	const { sites } = await summary(stack.origin);
	const site = sites.find((item) => item.slug === "demo-willow-signal");
	await page.goto(`${stack.origin}/`, { waitUntil: "networkidle" });
	const card = page.locator(
		'[data-testid="site-card"][data-slug="demo-willow-signal"]',
	);
	await expect(card.getByTestId("card-hostname")).toHaveText(site.hostname);
	await expect(card.getByTestId("card-hostname")).toBeVisible();
	await expect(card.getByTestId("card-name")).toHaveClass(/sr-only/);
	await expect(card.getByTestId("card-name").getByRole("button")).toHaveCount(
		0,
	);
	await expect(card.locator("a[aria-labelledby]")).toHaveAccessibleName(
		new RegExp(RegExp.escape(site.hostname)),
	);
	await expect(card.getByTestId("card-icon")).toBeVisible();
	await expect(card.locator("img")).toHaveCount(0);
	for (const metric of ["Visitors", "Net revenue"]) {
		const icon = card.getByRole("button", {
			name: `About ${metric}`,
			exact: true,
		});
		await expect(icon.locator("svg")).toBeVisible();
		await expect(icon).toHaveText("");
		await icon.hover();
		await expect(page.getByRole("tooltip")).toContainText(metric);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("tooltip")).toBeHidden();
	}
	await expect(page).toHaveURL(`${stack.origin}/`);
	// A long host wraps. Pressing its text still opens Overview.
	const host = page
		.getByTestId("card-hostname")
		.filter({ hasText: "glacier-cloud.example" })
		.first();
	await expect(host).toBeVisible();
	await expect(host.getByRole("button")).toHaveCount(0);
	await host.scrollIntoViewIfNeeded();
	const box = await host.boundingBox();
	await page.mouse.click(box.x + 10, box.y + box.height / 2);
	await expect(page).toHaveURL(`${stack.origin}/s/demo-glacier-cloud`);
});

test("Sites search and archive use compact labeled controls", async ({
	page,
	stack,
}) => {
	await page.goto(`${stack.origin}/`);
	await iconOnly(
		page.getByRole("button", { name: "Search", exact: true }),
		"Search",
	);
	await iconOnly(
		page.getByRole("link", { name: "Show archived sites" }),
		"Show archived sites",
	);
	await expect(page.getByText("Sort by", { exact: true })).toBeHidden();
});

test("the sites page shows every site at a glance, searches, sorts, pins and hides archived sites", async ({
	page,
	browser,
	stack,
	screenshots,
}) => {
	test.setTimeout(600_000);
	const origin = stack.origin;
	const watch = await watchPolicy(page);

	// The demo sites, with what the API says of each.
	const first = await summary(origin, "?include_archived=true");
	const list = await json(
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth }),
	);
	const bySlug = new Map(list.sites.map((s) => [s.slug, s]));
	const demo = first.sites.filter((s) => bySlug.get(s.slug)?.demo);
	expect(demo.length).toBe(24);
	const never = demo.filter((s) => s.freshness.state === "never");
	expect(never).toHaveLength(1);
	const withEvents = demo
		.filter((s) => s.freshness.last_event_at !== null)
		.sort((a, b) =>
			a.freshness.last_event_at.localeCompare(b.freshness.last_event_at),
		);
	const silent = withEvents[0];
	const others = withEvents
		.slice(1)
		.sort((a, b) => a.slug.localeCompare(b.slug));
	// Three that get visitors now, one that stays a quiet healthy zero and one
	// that is archived for the toggle.
	const [x, y, z, quiet, archivable] = others.map((s) => bySlug.get(s.slug));

	// Every demo site with events gets the longest limit, except the silent
	// one, and each one's limit is put back at the end.
	const limits = new Map();
	for (const site of withEvents) {
		limits.set(site.id, bySlug.get(site.slug).settings.stale_after_minutes);
		if (site.id !== silent.id) {
			expect(
				(
					await patch(origin, site.id, {
						settings: { stale_after_minutes: LONG_LIMIT },
					})
				).status,
			).toBe(200);
		}
	}

	try {
		// Page views now. y first and z last, so the order by last event
		// (z, x, y) differs from the order by visitors (x, y, z).
		await sendViews(origin, y, ["agent-y1", "agent-y2", "agent-y1"]);
		await sendViews(origin, x, ["agent-x1", "agent-x2", "agent-x3"]);
		await sendViews(origin, z, ["agent-z1"]);
		await expect
			.poll(
				async () => {
					const s = await summary(origin);
					const of = (site) =>
						s.sites.find((r) => r.id === site.id)?.last_24h ?? null;
					return [of(x), of(y), of(z)];
				},
				{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
			)
			.toEqual([
				{ visitors: 3, pageviews: 3 },
				{ visitors: 2, pageviews: 3 },
				{ visitors: 1, pageviews: 1 },
			]);

		// One load of the page asks the API once for the summary. The layout
		// asks once for the list that fills the switcher. Counted from the
		// server's log for a load made without a browser, so no prefetch of a
		// link is in it.
		const apiLines = () =>
			serverLogs().filter(
				(l) => l.event === "request" && String(l.route).startsWith("/v1/"),
			);
		const before = apiLines().length;
		const html = await (
			await fetch(`${origin}/`, { headers: { cookie: auth.cookie } })
		).text();
		expect(html).toContain("Sites");
		const made = apiLines().slice(before);
		// The stack's own health check also renders this page now and then, so
		// the lines come in pairs. Every render makes one list and one summary
		// and nothing else, so the two counts match and no other route shows.
		// Since #47 each render also reads the owner's session once, for the
		// CSRF token and the sign-out button.
		const routes = made.map((l) => l.route);
		const lists = routes.filter((r) => r === "/v1/sites").length;
		const summaries = routes.filter((r) => r === "/v1/sites/summary").length;
		const sessions = routes.filter((r) => r === "/v1/auth/session").length;
		expect(lists).toBeGreaterThanOrEqual(1);
		expect(summaries).toBe(lists);
		expect(sessions).toBe(lists);
		expect(routes.length).toBe(lists + summaries + sessions);

		// The page, against the API.
		await page.goto(`${origin}/`);
		await expect(
			page.getByRole("heading", { name: "Sites", level: 1 }),
		).toBeVisible();
		const api = await summary(origin);
		const rows = await readRows(page);
		expect(rows.length).toBe(api.sites.length);
		expect(rows.map((r) => r.slug)).toEqual(api.sites.map((s) => s.slug));
		for (const [i, row] of rows.entries()) {
			const s = api.sites[i];
			expect(row.name).toBe(s.name);
			expect(row.freshness).toBeNull();
			if (s.freshness.state === "never") expect(row.visitors).toBeNull();
			else expect(row.visitors).toBe(count(s.last_24h.visitors));
		}
		// Sorted by visitors, most first: x, y, z lead.
		expect(rows.slice(0, 3).map((r) => r.slug)).toEqual([
			x.slug,
			y.slug,
			z.slug,
		]);
		expect(rows.slice(0, 3).map((r) => r.visitors)).toEqual(["3", "2", "1"]);

		// The totals line adds page views only.
		const totals = page.getByTestId("totals");
		await expect(page.getByTestId("pageviews")).toHaveText(
			count(api.totals.pageviews),
		);
		const change = totals.getByTestId("pageviews-change");
		await expect(change.locator(".lucide-arrow-up")).toBeVisible();
		await expect(change.locator(".sr-only")).toHaveText(
			/^Up .+ on the period before$/,
		);
		await expect(change.locator('[aria-hidden="true"] span')).toHaveText(
			/^(from none|less than 1%|[0-9]+%)$/,
		);
		const explanation = totals.getByRole("button", {
			name: "About page view totals",
		});
		await expect(totals.getByText(/not added up/)).toBeHidden();
		await explanation.hover();
		await expect(page.getByRole("tooltip")).toContainText(
			"Visitors are not added up across sites",
		);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("tooltip")).toBeHidden();
		const body = await page.locator("main").textContent();
		expect(body).not.toMatch(/total visitors|visitors in total|all visitors/i);

		// A card holds the name, the host name, the visitors, live revenue
		// and the line of the hours, and no freshness words (#168). A site that
		// never received an event says so in place of the numbers.
		const row = (site) =>
			page.locator(`[data-testid="site-card"][data-slug="${site.slug}"]`);
		const never0 = row(never[0]);
		await expect(never0).toContainText("Waiting for the first event");
		await expect(never0.getByTestId("card-visitors")).toHaveCount(0);
		await expect(never0.getByTestId("card-graph")).toHaveCount(0);
		await expect(never0.getByTestId("card-revenue")).toHaveCount(0);
		const silent0 = row(silent);
		await expect(silent0.getByTestId("card-graph")).toHaveCount(1);
		const quiet0 = row(quiet);
		await expect(quiet0.getByTestId("card-visitors")).toHaveText("0");
		await expect(quiet0.getByTestId("card-graph")).toHaveCount(1);
		const xMoney = api.sites.find((s) => s.slug === x.slug).revenue;
		await expect(row(x).getByTestId("card-revenue")).toContainText(
			xMoney === null
				? "Not connected"
				: new Intl.NumberFormat("en-US", {
						style: "currency",
						currency: xMoney.last_24h[0].currency,
					})
						.formatToParts(0)
						.find((part) => part.type === "currency").value,
		);
		await expect(page.getByTestId("card-change")).toHaveCount(0);
		await expect(page.getByTestId("card-freshness")).toHaveCount(0);
		await expect(page.locator("main")).not.toContainText(/Stale|Fresh/);
		await expect(row(x).getByTestId("card-name")).toHaveText(x.name);
		await expect(row(x).getByTestId("card-hostname")).toHaveText(
			x.hostnames[0],
		);

		// Sort by last event, newest first: z, x, y lead. Then oldest first.
		const sort = page.getByRole("navigation", { name: "Sort sites" });
		await sort.getByRole("link", { name: /^Last event/ }).click();
		await expect(page).toHaveURL(/sort=last_event/);
		let slugs = (await readRows(page)).map((r) => r.slug);
		expect(slugs.slice(0, 3)).toEqual([z.slug, x.slug, y.slug]);
		expect(slugs[slugs.length - 1]).toBe(never[0].slug);
		await sort.getByRole("link", { name: /^Last event/ }).click();
		await expect(page).toHaveURL(/direction=asc/);
		slugs = (await readRows(page)).map((r) => r.slug);
		expect(slugs[0]).toBe(silent.slug);
		expect(slugs[slugs.length - 1]).toBe(never[0].slug);
		// Sort by name, a to z, without regard to case.
		await sort.getByRole("link", { name: /^Name/ }).click();
		await expect(page).toHaveURL(/sort=name/);
		const names = (await readRows(page)).map((r) => r.name);
		expect(names).toEqual(
			[...names].sort((a, b) => {
				const p = a.toLowerCase();
				const q = b.toLowerCase();
				return p < q ? -1 : p > q ? 1 : 0;
			}),
		);
		await sort.getByRole("link", { name: /^Name/ }).click();
		await expect(page).toHaveURL(/direction=desc/);
		expect((await readRows(page))[0].name).toBe(
			[...names].sort((a, b) =>
				a.toLowerCase() < b.toLowerCase() ? 1 : -1,
			)[0],
		);
		await sort.getByRole("link", { name: /^Visitors/ }).click();
		await expect(page.getByTestId("site-card").first()).toHaveAttribute(
			"data-slug",
			x.slug,
		);

		// Search by a name, then by a host name, then for nothing. The search
		// is a form that reads the address, so the view stays in it.
		const find = page.getByRole("searchbox", { name: "Find a site" });
		await find.fill(y.name);
		await find.press("Enter");
		await expect(page).toHaveURL(/q=/);
		await expect(page.getByTestId("site-card")).toHaveCount(
			api.sites.filter((s) =>
				`${s.name} ${s.slug} ${bySlug.get(s.slug).hostnames.join(" ")}`
					.toLowerCase()
					.includes(y.name.toLowerCase()),
			).length,
		);
		await expect(row(y)).toBeVisible();
		await find.fill(z.hostnames[0]);
		await find.press("Enter");
		await expect(page.getByTestId("site-card")).toHaveCount(1);
		await expect(row(z)).toBeVisible();
		// The totals follow the sites in view.
		await expect(page.getByTestId("pageviews")).toHaveText("1");
		await find.fill("no-such-site-anywhere");
		await find.press("Enter");
		await expect(page.getByTestId("site-card")).toHaveCount(0);
		await expect(page.getByText("No site matches")).toBeVisible();
		await page.goto(`${origin}/`);

		// A pin set from the page (#147). The button is a plain form that posts
		// the session's CSRF token, and the server answers with a 303 back to
		// the page, where the site is now first. It is pressed with the
		// keyboard, and it has an accessible name. A new browser context,
		// which has no cookie and no storage of this one, still sees the pin,
		// because it is kept on the server.
		const pinOf = (site, verb) =>
			row(site).getByRole("button", {
				name: `${verb} ${site.name}`,
				exact: true,
			});
		const pinnedNow = async (site) =>
			(
				await json(
					await fetch(`${origin}/v1/sites/${site.id}`, { headers: auth }),
				)
			).pinned;
		expect(await pinnedNow(silent)).toBe(false);
		try {
			await page.goto(`${origin}/`);
			await expect(pinOf(silent, "Unpin")).toHaveCount(0);
			const pinButton = pinOf(silent, "Pin");
			await iconOnly(pinButton, "Pin");
			await pinButton.focus();
			await expect(pinButton).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(page).toHaveURL(`${origin}/`);
			await expect(page.getByTestId("site-card").first()).toHaveAttribute(
				"data-slug",
				silent.slug,
			);
			await expect(page.getByTestId("site-card").first()).toHaveAttribute(
				"data-pinned",
				"true",
			);
			await expect(page.getByTestId("site-card").first()).toContainText(
				"Pinned",
			);
			await iconOnly(pinOf(silent, "Unpin"), "Unpin");
			await expect(row(silent).locator(".lucide-pin")).toHaveCount(1);
			await expect(pinOf(silent, "Pin")).toHaveCount(0);
			expect(await pinnedNow(silent)).toBe(true);
			// Pinned first in every sort.
			await page.goto(`${origin}/?sort=name&direction=desc`);
			await expect(page.getByTestId("site-card").first()).toHaveAttribute(
				"data-slug",
				silent.slug,
			);
			const fresh = await browser.newContext();
			await stack.signIn(fresh);
			const other = await fresh.newPage();
			await other.goto(`${origin}/`);
			await expect(other.getByTestId("site-card").first()).toHaveAttribute(
				"data-slug",
				silent.slug,
			);
			await expect(
				other
					.locator(`[data-testid="site-card"][data-slug="${silent.slug}"]`)
					.getByRole("button", { name: `Unpin ${silent.name}`, exact: true }),
			).toBeVisible();
			await fresh.close();
			await page.goto(`${origin}/`);
			await screenshots(page, "sites");
			// Unpinned from the page, with a click this time.
			await pinOf(silent, "Unpin").click();
			await expect(page).toHaveURL(`${origin}/`);
			await expect(pinOf(silent, "Pin")).toBeVisible();
			await expect(row(silent)).toHaveAttribute("data-pinned", "false");
			expect(await pinnedNow(silent)).toBe(false);
		} finally {
			await fetch(`${origin}/v1/sites/${silent.id}/pin`, {
				method: "DELETE",
				headers: auth,
			});
		}
		await page.goto(`${origin}/`);
		await expect(page.getByTestId("site-card").first()).not.toHaveAttribute(
			"data-pinned",
			"true",
		);

		// Archived sites are hidden behind a toggle.
		const visibleBefore = await page.getByTestId("site-card").count();
		expect(
			(await patch(origin, archivable.id, { archived: true })).status,
		).toBe(200);
		try {
			await page.goto(`${origin}/`);
			await expect(page.getByTestId("site-card")).toHaveCount(
				visibleBefore - 1,
			);
			await expect(row(archivable)).toHaveCount(0);
			await page.getByRole("link", { name: "Show archived sites" }).click();
			await expect(page).toHaveURL(/archived=1/);
			// An earlier flow can already have archived its own site (#51).
			// Showing the archive must restore every site from the full list.
			await expect(page.getByTestId("site-card")).toHaveCount(
				first.sites.length,
			);
			expect((await readRows(page)).map((r) => r.slug).sort()).toEqual(
				first.sites.map((s) => s.slug).sort(),
			);
			await expect(row(archivable)).toContainText("Archived");
			const hide = page.getByRole("link", { name: "Hide archived sites" });
			await iconOnly(hide, "Hide archived sites");
			await hide.click();
			await expect(page.getByTestId("site-card")).toHaveCount(
				visibleBefore - 1,
			);
		} finally {
			await patch(origin, archivable.id, { archived: false });
		}

		// At a narrow width every card is whole and the page does not scroll
		// sideways.
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${origin}/`);
		const overflow = await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		);
		expect(overflow).toBeLessThanOrEqual(0);
		// No visible demo name or host name is cut at this width.
		const cut = await page.evaluate(() =>
			[
				...document.querySelectorAll(
					'[data-testid="card-name"]:not(.sr-only) *, [data-testid="card-hostname"] *',
				),
			]
				.filter((el) => el.scrollWidth > el.clientWidth)
				.map((el) => el.textContent),
		);
		expect(cut).toEqual([]);
		await expect(row(never[0])).toContainText("Waiting for the first event");
		await expect(row(quiet).getByTestId("card-visitors")).toHaveText("0");
		await page.setViewportSize({ width: 1280, height: 800 });

		// A row is a link to the site's Overview.
		await page.goto(`${origin}/`);
		await row(x).getByRole("link").first().click();
		await expect(page).toHaveURL(`${origin}/s/${x.slug}`);
		await expect(page.getByRole("heading", { level: 1 })).toContainText(x.name);

		// The pin route's own two 303 answers, one for the pin and one for the
		// unpin, have no body and so no policy, like the gate's 303 in the sign-in
		// flow. The page each led to is a document of its own and is checked.
		const redirects = watch.documents.filter((doc) => doc.status === 303);
		expect(redirects.map((doc) => new URL(doc.url).pathname)).toEqual([
			`/v1/sites/${silent.id}/pin`,
			`/v1/sites/${silent.id}/pin`,
		]);
		const pages = watch.documents.filter((doc) => doc.status !== 303);
		watch.documents.splice(0, watch.documents.length, ...pages);
		watch.expectClean(expect);
	} finally {
		for (const [id, minutes] of limits) {
			await patch(origin, id, { settings: { stale_after_minutes: minutes } });
		}
	}
});

// The sites are cards in a grid (#168). On a wide screen several sit side by
// side, and on a narrow one they are one column and the page does not scroll
// sideways.
test("the sites are cards side by side on a wide screen and one column on a narrow one", async ({
	page,
	stack,
	screenshots,
}) => {
	const cards = page.getByTestId("site-card");
	const boxes = async () => {
		const out = [];
		for (let i = 0; i < (await cards.count()); i++) {
			out.push(await cards.nth(i).boundingBox());
		}
		return out;
	};

	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`${stack.origin}/`);
	await expect(cards.first()).toBeVisible();
	const wide = await boxes();
	const firstLine = wide.filter((box) => Math.abs(box.y - wide[0].y) < 1);
	expect(firstLine.length).toBeGreaterThanOrEqual(3);
	expect(new Set(firstLine.map((box) => Math.round(box.x))).size).toBe(
		firstLine.length,
	);

	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`${stack.origin}/`);
	await expect(cards.first()).toBeVisible();
	const narrow = await boxes();
	expect(new Set(narrow.map((box) => Math.round(box.x))).size).toBe(1);
	const overflow = await page.evaluate(
		() =>
			document.documentElement.scrollWidth -
			document.documentElement.clientWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);

	await page.setViewportSize({ width: 1280, height: 800 });
	await page.goto(`${stack.origin}/`);
	await screenshots(page, "site-cards");
});

// A forged pin (#147). A page on another origin of this machine, a loopback
// server on another port, holds a form that posts to the pin route. It even
// carries the owner's real CSRF token, which a real attacker would not have,
// so only the origin check stands in the way. The browser sends the owner's
// cookie, since another port of 127.0.0.1 is the same site, and marks the
// request as made by another origin. The server refuses it and the pin does
// not change.
test("a form on another origin cannot pin a site, even with the right CSRF token", async ({
	page,
	stack,
}) => {
	const origin = stack.origin;
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	const target = list.sites.find((site) => !site.pinned);
	expect(target).toBeDefined();
	const page2 = `<!doctype html><title>elsewhere</title>
<form method="post" action="${origin}/v1/sites/${target.id}/pin">
<input type="hidden" name="csrf_token" value="${auth["x-csrf-token"]}">
<input type="hidden" name="pinned" value="true">
<button type="submit">Go</button>
</form>`;
	const server = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(page2);
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const elsewhere = `http://127.0.0.1:${server.address().port}`;
	expect(elsewhere).not.toBe(origin);
	try {
		await page.goto(`${elsewhere}/`);
		const answer = page.waitForResponse((res) =>
			res.url().endsWith(`/v1/sites/${target.id}/pin`),
		);
		await page.getByRole("button", { name: "Go" }).click();
		const res = await answer;
		const sent = await res.request().allHeaders();
		expect(sent.cookie ?? "").toContain("mm_session=");
		expect(res.status()).toBe(403);
		const after = await (
			await fetch(`${origin}/v1/sites/${target.id}`, { headers: auth })
		).json();
		expect(after.pinned).toBe(false);
	} finally {
		await new Promise((done) => server.close(done));
		await fetch(`${origin}/v1/sites/${target.id}/pin`, {
			method: "DELETE",
			headers: auth,
		});
	}
});

test("site cards distinguish live net revenue from zero and no connection", async ({
	page,
	stack,
	screenshots,
}) => {
	const { origin } = stack;
	const post = async (path, body, status) => {
		const res = await fetch(origin + path, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(res.status).toBe(status);
		return res.json();
	};
	const slug = `card-money-${Date.now().toString(36)}`;
	const site = await post(
		"/v1/sites",
		{
			settings: { analytics_mode: "extended" },
			name: "Bookshop",
			slug,
			hostnames: [`${slug}.example`],
			base_currency: "USD",
		},
		201,
	);
	const key = await post(
		"/v1/keys",
		{ name: "card money", scopes: ["revenue"], site_id: site.id },
		201,
	);
	const money = async (currency, amount, live, age = 0) => {
		const res = await fetch(`${origin}/v1/revenue`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${key.key}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				site: site.site_key,
				provider: "flow",
				provider_object_id: `pay_${currency}`,
				type: "payment",
				amount_minor: amount,
				currency,
				livemode: live,
				occurred_at: new Date(Date.now() - age).toISOString(),
			}),
		});
		expect([200, 201, 202]).toContain(res.status);
	};
	try {
		await money("EUR", 900, false);
		await sendViews(origin, site, ["reader"]);
		await expect
			.poll(
				async () =>
					(await summary(origin, `?q=${slug}`)).sites[0]?.last_24h.visitors,
			)
			.toBe(1);
		await page.goto(`${origin}/?q=${slug}`);
		const revenue = page.getByTestId("card-revenue");
		await expect(revenue).toContainText("Not connected");
		await money("USD", 1300, true, 25 * 3600000);
		await page.reload();
		await expect(
			revenue.getByRole("button", { name: "About Net revenue" }),
		).toBeVisible();
		await expect(revenue).toContainText("$0.00");
		await money("GBP", 1212, true);
		await money("CAD", 2550, true);
		await money("JPY", 4999, true);
		await money("KWD", 12545, true);
		await page.reload();
		await expect(revenue).toContainText("¥4,999");
		await expect(revenue).toContainText("£12.12");
		await expect(revenue).toContainText("CA$25.50");
		await expect(revenue).toContainText("KWD 12.545");
		await expect(revenue).not.toContainText(/EUR|€|13\.00|Not connected/);
		await screenshots(page, "site-card-money");
	} finally {
		await fetch(`${origin}/v1/keys/${key.id}`, {
			method: "DELETE",
			headers: auth,
		});
		await patch(origin, site.id, { archived: true });
	}
});
