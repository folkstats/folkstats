// The timeline page (#80). One actor's journey (#74) on the seeded stack. The
// flow opens it from a row of the Visitors page (#78), holds every group and
// step the page shows against the journey route's own answer, which the flow
// asks itself with the same page size, pages a long journey with the cursor,
// and finds the shared visitor id, a one-day visitor, an actor with only
// server events and the hostile user ids the demo generator planted (see
// demo-counts.mjs). Money (#210) is in place too: a demo user's payment and
// its refund, and money the flow posts itself in currencies with no decimals
// and with three.
import { demoLinkedSites, demoLinks } from "./demo-counts.mjs";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

/**
 * The owner's cookie and CSRF token for requests to /v1 (#47), and the page's
 * context signed in, before each test.
 */
let auth = {};
test.beforeEach(async ({ stack, page }) => {
	await stack.signIn(page.context());
	auth = await stack.headers();
});

// The whole demo window of the e2e seed.
const WINDOW = { from: "2026-09-02", to: "2026-11-30" };
/** The things on one page of the timeline, the journey route's default. */
const PAGE = 50;

const CHANNELS = {
	direct: "Direct",
	search: "Search",
	social: "Social",
	ai_assistant: "AI assistant",
	email: "Email",
	paid: "Paid",
	referral: "Referral",
};

const post = async (origin, id, kind, body) => {
	const res = await fetch(`${origin}/v1/sites/${id}/query/${kind}`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(200);
	return res.json();
};

const journey = (origin, site, type, actor, cursor = null) =>
	post(origin, site.id, "journey", {
		type,
		actor,
		limit: PAGE,
		...(cursor === null ? {} : { cursor }),
	});

async function demoSites(origin) {
	const list = await (
		await fetch(`${origin}/v1/sites?limit=500`, { headers: auth })
	).json();
	return list.sites.filter((s) => s.demo);
}

/** The demo site the generator gave the shared visitor id, and the one it gave the hostile user ids. */
async function linkedSites(origin) {
	const sites = await demoSites(origin);
	const linked = demoLinkedSites();
	const bySlug = (slug) => sites.find((s) => s.slug === slug);
	return {
		shared: bySlug(linked.find((s) => s.shared)?.slug),
		hostile: bySlug(linked.find((s) => s.hostile)?.slug),
	};
}

/** Every row of the actors list over the whole window, for one question. */
async function allActors(origin, site, body) {
	const rows = [];
	let cursor = null;
	do {
		const answer = await post(origin, site.id, "actors", {
			range: WINDOW,
			limit: 100,
			...body,
			...(cursor === null ? {} : { cursor }),
		});
		rows.push(...answer.rows);
		cursor = answer.next_cursor;
	} while (cursor !== null);
	return rows;
}

/** The site's stale limit at its longest, so its screenshots show a healthy site. */
async function allowOldData(origin, site) {
	const res = await fetch(`${origin}/v1/sites/${site.id}`, {
		method: "PATCH",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ settings: { stale_after_minutes: 43_200 } }),
	});
	expect(res.status).toBe(200);
}

const timelineUrl = (stack, site, type, actor, extra = {}) =>
	`${stack.origin}/s/${site.slug}/timeline?${new URLSearchParams({ type, actor, ...extra })}`;

/**
 * What one page of the API's answer holds, in order. A session header once
 * (a header repeated as `continued` is not counted), each step, each server
 * event and each movement of money, by their ids.
 */
function keysOf(answer) {
	const keys = [];
	for (const item of answer.items) {
		if (item.kind === "session") {
			if (!item.continued) keys.push(`s ${item.session_id}`);
			for (const step of item.steps) keys.push(`e ${step.event_id}`);
		} else if (item.kind === "revenue") keys.push(`r ${item.revenue_id}`);
		else keys.push(`x ${item.event_id}`);
	}
	return keys;
}

/** The same keys, read from the page in document order. */
async function shownKeys(page) {
	return page.getByRole("list", { name: "Journey" }).evaluate((list) => {
		const keys = [];
		for (const el of list.querySelectorAll("[data-item], [data-step]")) {
			if (el.dataset.item === "session") {
				if (el.dataset.continued !== "true")
					keys.push(`s ${el.dataset.sessionId}`);
			} else if (el.dataset.item === "server_event") {
				keys.push(`x ${el.dataset.eventId}`);
			} else if (el.dataset.item === "revenue") {
				keys.push(`r ${el.dataset.revenueId}`);
			} else if (el.dataset.step) {
				keys.push(`e ${el.dataset.eventId}`);
			}
		}
		return keys;
	});
}

/** The local day of an instant in a time zone, `YYYY-MM-DD`. */
const localDay = (iso, timeZone) =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(new Date(iso));

/** The days an answer's items fall on in the site's zone. */
function daysOf(answer, timeZone) {
	const days = new Set();
	for (const item of answer.items) {
		if (item.kind === "session") {
			days.add(localDay(item.started_at, timeZone));
			days.add(localDay(item.ended_at, timeZone));
		} else days.add(localDay(item.at, timeZone));
	}
	return days;
}

const folded = (text) => text.replaceAll(/\s+/g, " ");

/** No sideways scroll on the page at its current width. */
const fitsWidth = (page) =>
	page.evaluate(
		() =>
			document.documentElement.scrollWidth <=
			document.documentElement.clientWidth,
	);

test("a row of the Visitors page opens that user's timeline, which shows the journey route's groups and steps", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { shared: site } = await linkedSites(stack.origin);
	expect(site).toBeTruthy();
	await allowOldData(stack.origin, site);
	// The Visitors page over the whole window, by sessions. The first user on
	// it has several sessions.
	const listed = await post(stack.origin, site.id, "actors", {
		range: WINDOW,
		sort: "sessions",
	});
	const at = listed.rows.findIndex(
		(row) => row.type === "user" && row.sessions > 1,
	);
	expect(at).toBeGreaterThanOrEqual(0);
	const user = listed.rows[at];
	await page.goto(
		`${stack.origin}/s/${site.slug}/visitors?from=${WINDOW.from}&to=${WINDOW.to}&sort=sessions`,
	);
	const row = page.locator('[data-slot="actor-row"]').nth(at);
	await expect(row).toContainText(user.actor);
	const link = row.getByRole("link");
	await expect(link).toHaveCount(1);
	await link.click();
	await expect(page).toHaveURL(/\/timeline\?/);
	const address = new URL(page.url());
	expect(address.pathname).toBe(`/s/${site.slug}/timeline`);
	expect(address.searchParams.get("type")).toBe("user");
	expect(address.searchParams.get("actor")).toBe(user.actor);
	// The range of the Visitors page is carried, so the way back keeps it.
	expect(address.searchParams.get("from")).toBe(WINDOW.from);

	await expect(page.getByTestId("timeline-actor")).toContainText(user.actor);

	// The site's navigation shows Visitors as the section the page is in, and
	// its link goes back with the range.
	const nav = page.getByRole("navigation", { name: "Pages" });
	const back = nav.getByRole("link", { name: "Visitors" });
	await expect(back).toHaveAttribute("aria-current", "true");
	expect(await back.getAttribute("href")).toBe(
		`/s/${site.slug}/visitors?from=${WINDOW.from}&to=${WINDOW.to}`,
	);

	const answer = await journey(stack.origin, site, "user", user.actor);
	expect(answer.items.length).toBeGreaterThan(1);
	expect(await shownKeys(page)).toEqual(keysOf(answer));

	// Each session shows its source in words, its landing page, its link with
	// how it was proven, and its steps with their paths and names.
	for (const item of answer.items) {
		if (item.kind !== "session") continue;
		const group = page.locator(
			`[data-item="session"][data-session-id="${item.session_id}"]`,
		);
		const text = folded(await group.textContent());
		if (item.channel !== null) expect(text).toContain(CHANNELS[item.channel]);
		if (item.landing_page !== null && item.landing_page.trim() !== "")
			expect(text).toContain(item.landing_page);
		expect(item.link?.user).toBe(user.actor);
		const linkLine = group.locator('[data-slot="identity-link"]');
		await expect(linkLine).toContainText(`Signed in as ${user.actor}`);
		await expect(linkLine).toContainText(
			item.link.proof === "backend"
				? "Proven by the site's backend"
				: "Proven in the browser with a token the site's backend signed",
		);
		for (const step of item.steps) {
			const shown = group.locator(
				`[data-step][data-event-id="${step.event_id}"]`,
			);
			await expect(shown).toHaveAttribute("data-step", step.type);
			const words = folded(await shown.textContent());
			expect(words).toContain(step.type === "pageview" ? "Page view" : "Event");
			expect(words).not.toContain("Server");
			const what = step.type === "pageview" ? step.path : step.name;
			if (what !== null && what.trim() !== "") expect(words).toContain(what);
		}
	}
	// This user's history is on more than one day, so there is no one-day note.
	await expect(page.getByTestId("one-day-note")).toHaveCount(0);
	await expect(page.getByTestId("shared-note")).toHaveCount(0);

	// The page fits a narrow screen with no sideways scroll.
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await fitsWidth(page), "no sideways scroll at 390").toBe(true);
	await page.setViewportSize({ width: 1280, height: 800 });
	watch.expectClean(expect);
	await screenshots(page, "timeline");
});

test("a long journey pages with the cursor in the address, with nothing missing and nothing repeated", async ({
	page,
	stack,
}) => {
	const watch = await watchPolicy(page);
	const { shared: site } = await linkedSites(stack.origin);
	// The first user whose journey is longer than one page.
	const users = await allActors(stack.origin, site, {
		identified: true,
		sort: "sessions",
	});
	let user = null;
	let first = null;
	for (const row of users) {
		const answer = await journey(stack.origin, site, "user", row.actor);
		if (answer.next_cursor !== null) {
			user = row;
			first = answer;
			break;
		}
	}
	expect(user, "a journey longer than one page").not.toBeNull();
	// The whole journey, page by page, through the API.
	const expected = [];
	let answer = first;
	for (;;) {
		expected.push(...keysOf(answer));
		if (answer.next_cursor === null) break;
		answer = await journey(
			stack.origin,
			site,
			"user",
			user.actor,
			answer.next_cursor,
		);
	}
	expect(new Set(expected).size).toBe(expected.length);

	await page.goto(timelineUrl(stack, site, "user", user.actor));
	const shown = [];
	let pages = 0;
	for (;;) {
		shown.push(...(await shownKeys(page)));
		pages++;
		const next = page
			.getByRole("navigation", { name: "Journey pages" })
			.getByRole("link", { name: "Next", exact: true });
		if ((await next.count()) === 0) break;
		await next.click();
		await expect(page).toHaveURL(/after=/);
		// A later page names the start, so the way back is plain.
		await expect(
			page.getByRole("link", { name: "Back to the start", exact: true }),
		).toBeVisible();
	}
	expect(pages).toBeGreaterThan(1);
	expect(new Set(shown).size, "nothing repeated").toBe(shown.length);
	expect(shown, "nothing missing").toEqual(expected);

	// Back to the start drops the cursor and keeps the actor.
	await page
		.getByRole("link", { name: "Back to the start", exact: true })
		.click();
	await expect(page).not.toHaveURL(/after=/);
	expect(await shownKeys(page)).toEqual(keysOf(first));

	// A cursor the server refuses is an error with a link to the start.
	await page.goto(
		timelineUrl(stack, site, "user", user.actor, { after: "not-a-cursor" }),
	);
	await expect(page.locator('[data-card="journey"]')).toHaveAttribute(
		"data-state",
		"error",
	);
	await page
		.getByRole("link", { name: "Back to the start", exact: true })
		.click();
	await expect(page).not.toHaveURL(/after=/);
	expect(await shownKeys(page)).toEqual(keysOf(first));
	watch.expectClean(expect);
});

test("the shared visitor id keeps the risk of mixed histories visible", async ({
	page,
	stack,
	screenshots,
}) => {
	const { shared: site } = await linkedSites(stack.origin);
	const planted = demoLinks({ slug: site.slug });
	expect(planted.shared).not.toBeNull();
	const answer = await journey(stack.origin, site, "visitor", planted.shared);
	expect(answer.shared).toBe(true);
	await page.goto(timelineUrl(stack, site, "visitor", planted.shared));
	await expect(page.getByTestId("timeline-actor")).toContainText(
		planted.shared,
	);
	const note = page.getByTestId("shared-note");
	await expect(note).toHaveCount(1);
	await expect(note).toContainText("Two users signed in under this visitor id");
	expect(await shownKeys(page)).toEqual(keysOf(answer));
	await screenshots(page, "timeline-shared");
});

test("a visitor id whose journey is all on one day says what it shows falls on that day", async ({
	page,
	stack,
	screenshots,
}) => {
	const { shared: site } = await linkedSites(stack.origin);
	const day = "2026-11-20";
	const visitors = await post(stack.origin, site.id, "actors", {
		range: { from: day, to: day },
		identified: false,
		limit: 100,
	});
	let found = null;
	for (const row of visitors.rows) {
		if (row.shared || row.sessions === 0) continue;
		const answer = await journey(stack.origin, site, "visitor", row.actor);
		const days = daysOf(answer, site.time_zone);
		if (answer.next_cursor === null && days.size === 1) {
			found = { row, answer, day: [...days][0] };
			break;
		}
	}
	expect(found, "a visitor of one day").not.toBeNull();
	await page.goto(timelineUrl(stack, site, "visitor", found.row.actor));
	expect(await shownKeys(page)).toEqual(keysOf(found.answer));
	const note = page.getByTestId("one-day-note");
	await expect(note).toHaveCount(1);
	await expect(note).toContainText(found.day);
	await expect(note).toContainText(site.time_zone);
	const help = page.getByRole("tooltip");
	await note.getByRole("button", { name: "About visitor history" }).click();
	await expect(help).toContainText("midnight UTC");
	await page.getByRole("button", { name: "About visitor exclusion" }).hover();
	await expect(help).toHaveCount(1);
	await expect(help).toContainText("Use an account ID for exclusion.");
	await page.keyboard.press("Escape");
	await expect(help).toBeHidden();
	await screenshots(page, "timeline-visitor");
});

test("an actor with only server events shows each one labelled as a server event, unlike a browser step", async ({
	page,
	stack,
	screenshots,
}) => {
	const { shared: site } = await linkedSites(stack.origin);
	const users = await allActors(stack.origin, site, { identified: true });
	const only = users.find((row) => row.sessions === 0);
	expect(only, "a user with only server events").toBeTruthy();
	const answer = await journey(stack.origin, site, "user", only.actor);
	expect(answer.items.length).toBeGreaterThan(0);
	expect(answer.items.every((item) => item.kind === "server_event")).toBe(true);
	await page.goto(timelineUrl(stack, site, "user", only.actor));
	expect(await shownKeys(page)).toEqual(keysOf(answer));
	const events = page.locator('[data-item="server_event"]');
	await expect(events).toHaveCount(answer.items.length);
	await expect(page.locator('[data-item="session"]')).toHaveCount(0);
	// The label is words and the mark is an icon, so the difference holds with
	// no colour.
	for (let i = 0; i < Math.min(answer.items.length, 10); i++) {
		const item = answer.items[i];
		const shown = events.nth(i);
		await expect(shown).toContainText("Server event");
		await expect(shown.locator("svg")).toHaveCount(1);
		if (item.name !== null) await expect(shown).toContainText(item.name);
	}
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await fitsWidth(page), "no sideways scroll at 390").toBe(true);
	await page.setViewportSize({ width: 1280, height: 800 });
	await screenshots(page, "timeline-server");
});

test("hostile user ids open from their row and are on the timeline as text, with no policy violation and no script run", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const { hostile: site } = await linkedSites(stack.origin);
	expect(site).toBeTruthy();
	const planted = demoLinks({ slug: site.slug });
	expect(planted.hostile).toContain("<script>alert(1)</script>");
	const users = await allActors(stack.origin, site, { identified: true });

	// The script tag opens from its row of the Visitors page.
	const script = users.find((r) => r.actor === "<script>alert(1)</script>");
	const day = localDay(script.last_seen, site.time_zone);
	await page.goto(
		`${stack.origin}/s/${site.slug}/visitors?from=${day}&to=${day}`,
	);
	const row = page
		.locator('[data-slot="actor-row"]')
		.filter({ hasText: "<script>" });
	await expect(row).toHaveCount(1);
	await row.getByRole("link").click();
	await expect(page).toHaveURL(/\/timeline\?/);
	expect(new URL(page.url()).searchParams.get("actor")).toBe(script.actor);
	await expect(page.getByTestId("timeline-actor")).toContainText(script.actor);
	expect(await page.locator("main img, main iframe, main script").count()).toBe(
		0,
	);

	// Every hostile id the generator planted reaches its timeline as text.
	for (const value of planted.hostile) {
		await page.goto(timelineUrl(stack, site, "user", value));
		const answer = await journey(stack.origin, site, "user", value);
		expect(await shownKeys(page), value.slice(0, 30)).toEqual(keysOf(answer));
		const heading = folded(
			await page.getByTestId("timeline-actor").textContent(),
		);
		if (value.trim() !== "")
			expect(heading, value.slice(0, 30)).toContain(value);
		const links = folded(
			(
				await page.locator('[data-slot="identity-link"]').allTextContents()
			).join(" "),
		);
		if (value.trim() !== "" && answer.items.some((i) => i.kind === "session"))
			expect(links, value.slice(0, 30)).toContain(value);
		expect(
			await page.locator("main img, main iframe, main script").count(),
		).toBe(0);
	}
	watch.expectClean(expect);
	await page.goto(timelineUrl(stack, site, "user", script.actor));
	await screenshots(page, "timeline-hostile");
});

// A refund and a dispute take money back, so they read as negative.
const TAKES_BACK = new Set(["refund", "dispute"]);
const MONEY_WORDS = {
	payment: "Payment",
	renewal: "Renewal",
	refund: "Refund",
	refund_reversed: "Refund reversed",
	dispute: "Dispute",
	dispute_reversed: "Dispute reversed",
};
function shownAmount(item) {
	const digits = item.minor_unit_digits;
	if (digits === undefined)
		throw new Error(`The API supplied no digits for ${item.currency}.`);
	const text = String(item.amount_minor).padStart(digits + 1, "0");
	const major = text
		.slice(0, text.length - digits)
		.replace(/\B(?=(\d{3})+$)/g, ",");
	const fraction = digits === 0 ? "" : `.${text.slice(text.length - digits)}`;
	const sign = TAKES_BACK.has(item.type) && item.amount_minor > 0 ? "-" : "";
	return `${sign}${item.currency} ${major}${fraction}`;
}

/** Each movement of money on the page holds its words and its amount. */
async function expectMoneyShown(page, answer) {
	for (const item of answer.items) {
		if (item.kind !== "revenue") continue;
		const row = page.locator(
			`[data-item="revenue"][data-revenue-id="${item.revenue_id}"]`,
		);
		await expect(row).toHaveCount(1);
		await expect(row).toHaveAttribute("data-type", item.type);
		await expect(row).toContainText(MONEY_WORDS[item.type]);
		await expect(row.locator('[data-slot="revenue-amount"]')).toHaveText(
			shownAmount(item),
		);
	}
}

/** The demo site with the most live revenue rows, the one with every kind of money (#227). */
async function moneySite(origin) {
	let best = null;
	for (const site of await demoSites(origin)) {
		const res = await fetch(`${origin}/v1/sites/${site.id}/revenue/states`, {
			headers: auth,
		});
		expect(res.status).toBe(200);
		const rows = (await res.json()).states.reduce((n, s) => n + s.rows, 0);
		if (best === null || rows > best.rows) best = { ...site, rows };
	}
	return best;
}

test("a user who paid shows the payment and its refund in place, each amount through the money formatter and the refund as a negative amount", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await moneySite(stack.origin);
	expect(site).toBeTruthy();
	await allowOldData(stack.origin, site);
	// The demo's one refund is of an account's first payment (#227). Find the
	// page of a paying user's journey that holds both, through the API.
	const payers = await allActors(stack.origin, site, {
		identified: true,
		paid: true,
	});
	let found = null;
	for (const row of payers) {
		let cursor = null;
		do {
			const answer = await journey(
				stack.origin,
				site,
				"user",
				row.actor,
				cursor,
			);
			const kinds = answer.items
				.filter((item) => item.kind === "revenue")
				.map((item) => item.type);
			if (kinds.includes("payment") && kinds.includes("refund")) {
				found = { row, answer, cursor };
				break;
			}
			cursor = answer.next_cursor;
		} while (cursor !== null);
		if (found !== null) break;
	}
	expect(
		found,
		"a user whose payment and refund are on one page",
	).not.toBeNull();
	const extra = found.cursor === null ? {} : { after: found.cursor };
	await page.goto(timelineUrl(stack, site, "user", found.row.actor, extra));
	expect(await shownKeys(page)).toEqual(keysOf(found.answer));
	await expectMoneyShown(page, found.answer);
	// The refund comes after its payment, and reads as money given back.
	const money = found.answer.items.filter((item) => item.kind === "revenue");
	const paid = money.findIndex((item) => item.type === "payment");
	const back = money.findIndex((item) => item.type === "refund");
	expect(paid).toBeLessThan(back);
	expect(shownAmount(money[back])).toMatch(/^-/);
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await fitsWidth(page), "no sideways scroll at 390").toBe(true);
	await page.setViewportSize({ width: 1280, height: 800 });
	watch.expectClean(expect);
	await page
		.locator(
			`[data-item="revenue"][data-revenue-id="${money[paid].revenue_id}"]`,
		)
		.scrollIntoViewIfNeeded();
	await screenshots(page, "timeline-money");
});

/** Makes a site of the flow's own, with a host name of its own. */
async function makeSite(origin) {
	const stamp = Date.now().toString(36);
	const res = await fetch(`${origin}/v1/sites`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({
			settings: { analytics_mode: "extended" },
			name: `Timeline money ${stamp}`,
			slug: `timeline-money-${stamp}`,
			hostnames: [`timeline-${stamp}.example`],
		}),
	});
	expect(res.status).toBe(201);
	return res.json();
}

const MONEY_AGENT = "timeline-money-flow";

test("a visitor's money in a currency with no decimals and one with three prints with ISO 4217's digits", async ({
	page,
	stack,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	const site = await makeSite(stack.origin);
	const sent = await fetch(`${stack.origin}/api/event`, {
		method: "POST",
		headers: { "content-type": "text/plain", "user-agent": MONEY_AGENT },
		body: JSON.stringify({
			site: site.site_key,
			type: "pageview",
			url: `https://${site.hostnames[0]}/pricing`,
		}),
	});
	expect(sent.status).toBe(202);
	// The ids of the session, as a checkout hands them over (#54).
	let ids = null;
	await expect
		.poll(
			async () => {
				const res = await fetch(
					`${stack.origin}/api/event?site=${encodeURIComponent(site.site_key)}`,
					{ headers: { "user-agent": MONEY_AGENT } },
				);
				ids = (await res.json()).ids ?? null;
				return ids !== null;
			},
			{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
		)
		.toBe(true);
	const made = await fetch(`${stack.origin}/v1/keys`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({
			name: "timeline money flow",
			scopes: ["revenue"],
			site_id: site.id,
		}),
	});
	expect(made.status).toBe(201);
	const key = (await made.json()).key;
	const pay = async (body) => {
		const res = await fetch(`${stack.origin}/v1/revenue`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${key}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				site: site.site_key,
				provider: "flow",
				livemode: true,
				occurred_at: new Date().toISOString(),
				...body,
			}),
		});
		expect([200, 201, 202], body.provider_object_id).toContain(res.status);
		return res.json();
	};
	// The checkout's ids count only for a stored session, so the money waits
	// until the page view's session is written.
	await expect
		.poll(
			async () =>
				(
					await journey(stack.origin, site, "visitor", ids.visitor_id)
				).items.some((item) => item.kind === "session"),
			{ timeout: 30_000, intervals: [500, 1_000, 2_000] },
		)
		.toBe(true);
	// 4900 yen, which has no minor unit, and 12.345 dinars, which has three.
	const yen = await pay({
		provider_object_id: `pay_jpy_${site.slug}`,
		type: "payment",
		amount_minor: 4900,
		currency: "JPY",
		visitor_id: ids.visitor_id,
		session_id: ids.session_id,
	});
	const dinars = await pay({
		provider_object_id: `pay_kwd_${site.slug}`,
		type: "payment",
		amount_minor: 12345,
		currency: "KWD",
		visitor_id: ids.visitor_id,
		session_id: ids.session_id,
	});
	// Both resolved through the checkout session, so they are the visitor's.
	expect(yen.attribution?.basis).toBe("session");
	expect(dinars.attribution?.basis).toBe("session");
	// A refund that names only its payment, so it goes with it.
	await pay({
		provider_object_id: `re_kwd_${site.slug}`,
		type: "refund",
		payment_object_id: `pay_kwd_${site.slug}`,
		amount_minor: 1000,
		currency: "KWD",
	});
	await pay({
		provider_object_id: `re_kwd_${site.slug}`,
		type: "refund_reversed",
		payment_object_id: `pay_kwd_${site.slug}`,
		amount_minor: 1000,
		currency: "KWD",
	});
	// A journey is taken five seconds before the server's clock.
	let answer = null;
	await expect
		.poll(
			async () => {
				answer = await journey(stack.origin, site, "visitor", ids.visitor_id);
				return answer.items.filter((item) => item.kind === "revenue").length;
			},
			{ timeout: 30_000, intervals: [1_000, 2_000] },
		)
		.toBe(4);
	await page.goto(timelineUrl(stack, site, "visitor", ids.visitor_id));
	expect(await shownKeys(page)).toEqual(keysOf(answer));
	await expectMoneyShown(page, answer);
	const amounts = await page
		.locator('[data-slot="revenue-amount"]')
		.allTextContents();
	expect(amounts.sort()).toEqual([
		"-KWD 1.000",
		"JPY 4,900",
		"KWD 1.000",
		"KWD 12.345",
	]);
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await fitsWidth(page), "no sideways scroll at 390").toBe(true);
	await page.setViewportSize({ width: 1280, height: 800 });
	await screenshots(page, "timeline-money-digits");

	// Test money of the same visit, opened from the Revenue page in test mode,
	// lands on a timeline in test mode that shows it and says it is test money.
	const test = await pay({
		provider_object_id: `pay_test_${site.slug}`,
		type: "payment",
		amount_minor: 700,
		currency: "JPY",
		livemode: false,
		visitor_id: ids.visitor_id,
		session_id: ids.session_id,
	});
	expect(test.attribution?.basis).toBe("session");
	let testRow = null;
	await expect
		.poll(
			async () => {
				const res = await fetch(
					`${stack.origin}/v1/sites/${site.id}/query/revenue/rows`,
					{
						method: "POST",
						headers: { ...auth, "content-type": "application/json" },
						body: JSON.stringify({
							range: { preset: "today" },
							mode: "test",
						}),
					},
				);
				testRow = (await res.json()).rows?.[0] ?? null;
				return testRow?.actor?.id ?? null;
			},
			{ timeout: 30_000, intervals: [1_000, 2_000] },
		)
		.toBe(ids.visitor_id);
	// A journey is taken five seconds before the server's clock, and the list
	// is not, so the flow waits until the journey holds the money too.
	await expect
		.poll(
			async () =>
				(
					await post(stack.origin, site.id, "journey", {
						type: "visitor",
						actor: ids.visitor_id,
						mode: "test",
					})
				).items.some((item) => item.revenue_id === testRow.id),
			{ timeout: 30_000, intervals: [1_000, 2_000] },
		)
		.toBe(true);
	await page.goto(
		`${stack.origin}/s/${site.slug}/revenue?range=today&mode=test`,
	);
	const row = page.locator(
		`[data-slot="money-row"][data-revenue-id="${testRow.id}"]`,
	);
	await row.locator("a[href]").click();
	await expect(page).toHaveURL(/\/timeline\?/);
	await expect(page).toHaveURL(/mode=test/);
	await expect(page.getByTestId("test-money")).toBeVisible();
	const shown = page.locator(
		`[data-item="revenue"][data-revenue-id="${testRow.id}"]`,
	);
	await expect(shown).toHaveCount(1);
	await expect(shown.locator('[data-slot="revenue-amount"]')).toHaveText(
		"JPY 700",
	);
	// Live money is not on the timeline of test money.
	await expect(page.locator('[data-item="revenue"]')).toHaveCount(1);
	// The same timeline with no mode is live money, with no band.
	const live = new URL(page.url());
	live.searchParams.delete("mode");
	await page.goto(live.toString());
	await expect(page.getByTestId("test-money")).toHaveCount(0);
	await expect(shown).toHaveCount(0);
	await expect(page.locator('[data-item="revenue"]')).toHaveCount(4);
	watch.expectClean(expect);
	await page.goto(
		timelineUrl(stack, site, "visitor", ids.visitor_id, { mode: "test" }),
	);
	await screenshots(page, "timeline-test-money");

	// A partial return can accompany a lost dispute. The money alone
	// never establishes the outcome of the dispute.
	for (const [type, amount] of [
		["dispute", 1200],
		["dispute_reversed", 300],
	]) {
		await pay({
			provider_object_id: `dp_jpy_${site.slug}`,
			type,
			payment_object_id: `pay_jpy_${site.slug}`,
			amount_minor: amount,
			currency: "JPY",
		});
	}
	await page.goto(`${stack.origin}/s/${site.slug}/revenue?range=today`);
	const reversal = page
		.locator('[data-slot="money-row"]')
		.filter({ hasText: "Dispute reversed" });
	await expect(reversal.locator('[data-slot="money-value"]')).toHaveText(
		"JPY 300",
	);
	await expect(
		page.locator('[data-slot="money-row"]').filter({ hasText: "-JPY 1,200" }),
	).toHaveCount(1);
	await screenshots(page, "revenue-partial-dispute");
	watch.expectClean(expect);
});

test("an address that names no actor says so in words", async ({
	page,
	stack,
}) => {
	const { shared: site } = await linkedSites(stack.origin);
	for (const query of [
		"",
		"type=user",
		"type=robot&actor=x",
		"type=visitor&actor=not-a-visitor-id",
		`type=user&actor=${"u".repeat(257)}`,
	]) {
		await page.goto(`${stack.origin}/s/${site.slug}/timeline?${query}`);
		await expect(page.getByTestId("timeline-invalid"), query).toContainText(
			"does not name a user or a visitor",
		);
		await expect(page.getByRole("list", { name: "Journey" })).toHaveCount(0);
	}
	// An actor that the site never saw is an empty journey, said in words.
	await page.goto(timelineUrl(stack, site, "user", "nobody-by-this-id"));
	await expect(page.locator('[data-card="journey"]')).toHaveAttribute(
		"data-state",
		"empty",
	);
});

test("actor actions require confirmation and independently exclude and delete one account (#104)", async ({
	page,
	stack,
	screenshots,
}) => {
	const slug = "rights-" + crypto.randomUUID().slice(0, 8);
	const write = async (path, body, method = "POST") => {
		const response = await fetch(stack.origin + path, {
			method,
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		expect(response.ok).toBe(true);
		return response.json();
	};
	const site = await write("/v1/sites", {
		name: "Sample journal",
		slug,
		hostnames: [slug + ".test"],
		settings: { analytics_mode: "extended" },
	});
	try {
		const actor = "sample-reader";
		const send = () =>
			write("/v1/events", {
				events: [
					{
						site: site.site_key,
						type: "event",
						name: "signup",
						user_id: actor,
						time: new Date(Date.now() - 60000).toISOString(),
						idempotency_key: crypto.randomUUID(),
					},
				],
			});
		expect((await send()).accepted).toBe(1);
		await page.goto(timelineUrl(stack, site, "user", actor));
		await expect(page.getByRole("list", { name: "Journey" })).toBeVisible();
		const exclude = page.getByRole("button", {
			name: "Exclude user",
			exact: true,
		});
		await expect(exclude).toBeVisible();
		await screenshots(page, "actor-rights");
		await exclude.click();
		await page.getByRole("button", { name: "Cancel", exact: true }).click();
		expect((await send()).accepted).toBe(1);
		await exclude.click();
		await page.getByRole("button", { name: "Confirm exclusion" }).click();
		await expect(page.getByText("Exclusion saved.")).toBeVisible();
		expect((await send()).accepted).toBe(0);
		expect(
			(await journey(stack.origin, site, "user", actor)).items,
		).toHaveLength(2);
		await page
			.getByRole("button", { name: "Delete history", exact: true })
			.click();
		await page.getByRole("button", { name: "Confirm deletion" }).click();
		await expect(page.getByRole("list", { name: "Journey" })).toHaveCount(0);
		expect(
			(await journey(stack.origin, site, "user", actor)).items,
		).toHaveLength(0);
		expect((await send()).accepted).toBe(0);
		expect(await fitsWidth(page)).toBe(true);
	} finally {
		await write("/v1/sites/" + site.id, { archived: true }, "PATCH");
	}
});
