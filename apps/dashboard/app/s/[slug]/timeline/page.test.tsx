import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
	usePathname: () => "/s/shop/timeline",
	useParams: () => ({}),
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ refresh: () => {} }),
	notFound: () => {
		throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
			digest: "NEXT_HTTP_ERROR_FALLBACK;404",
		});
	},
}));

import TimelinePage from "./page";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

const SITE = {
	id: "8a6e0804-2bd0-4672-b79d-d97027f8ab3c",
	slug: "shop",
	name: "The shop",
	hostnames: ["h.example"],
	site_key: "k",
	time_zone: "Europe/Berlin",
	base_currency: "USD",
	settings: { analytics_mode: "extended" },
	archived_at: null,
	created_at: "2026-12-06T00:00:00Z",
	updated_at: "2026-12-06T00:00:00Z",
};

const VISITOR = "3f2a91c04b5d6e7f8091a2b3c4d5e6f7";
const AS_OF = "2026-12-07T12:00:00.000Z";

const block = (
	state: "fresh" | "stale" | "never",
	lastEventAt: string | null,
) => ({
	state,
	as_of: AS_OF,
	stale_after_minutes: 60,
	last_event_at: lastEventAt,
	last_test_event_at: null,
	kinds: {
		browser: { state, last_event_at: lastEventAt },
		server: { state: "never", last_event_at: null },
	},
});

const step = (
	type: "pageview" | "event",
	id: string,
	at: string,
	fields: Record<string, unknown> = {},
) => ({
	type,
	event_id: id,
	at,
	declared: type === "pageview" ? null : true,
	hostname: "h.example",
	name: type === "pageview" ? null : "signup",
	path: "/pricing",
	properties: [],
	...fields,
});

const session = (fields: Record<string, unknown> = {}) => ({
	kind: "session",
	actor_kind: "person",
	bot_rules_version: null,
	bot_reasons: [],
	automation: [],
	session_id: "0b6f6e0a-1f0e-4d3b-9b1a-2a1d2b9f0c11",
	started_at: "2026-11-20T08:00:00.000Z",
	ended_at: "2026-11-20T08:20:00.000Z",
	pageviews: 2,
	events: 3,
	continued: false,
	channel: "search",
	source: "Google",
	referrer_host: "www.google.com",
	utm_source: null,
	utm_medium: null,
	utm_campaign: "winter",
	utm_term: null,
	utm_content: null,
	landing_page: "/landing",
	link: {
		user: "user_1",
		linked_at: "2026-11-20T08:05:00.000Z",
		proof: "backend",
	},
	steps: [
		step("pageview", "11", "2026-11-20T08:00:00.000Z", { path: "/landing" }),
		step("pageview", "12", "2026-11-20T08:04:00.000Z"),
		step("event", "13", "2026-11-20T08:20:00.000Z", {
			properties: [{ key: "plan", value: "pro", declared: true }],
		}),
	],
	...fields,
});

const serverEvent = (fields: Record<string, unknown> = {}) => ({
	kind: "server_event",
	actor_kind: "agent",
	event_id: "21",
	at: "2026-11-21T09:30:00.000Z",
	declared: true,
	hostname: null,
	name: "subscription_renewed",
	path: null,
	properties: [{ key: "amount_units", value: 3, declared: false }],
	...fields,
});

const journey = (fields: Record<string, unknown> = {}) => ({
	site_id: SITE.id,
	type: "user",
	actor: "user_1",
	shared: false,
	as_of: AS_OF,
	traits: [],
	items: [session(), serverEvent()],
	limit: 50,
	next_cursor: null,
	freshness: block("fresh", "2026-12-07T11:58:00.000Z"),
	...fields,
});

/** A fake API that records what it was sent and answers the journey route. */
function stubApi(answer: () => Response, site: object = SITE) {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const sent: { path: string; method: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (request: Request) => {
			const url = new URL(request.url);
			const body =
				request.method === "POST" ? await request.clone().json() : undefined;
			sent.push({ path: url.pathname, method: request.method, body });
			if (url.pathname === "/v1/sites") return Response.json({ sites: [site] });
			if (url.pathname.endsWith("/query/journey")) return answer();
			return new Response("no", { status: 404 });
		}),
	);
	return sent;
}

const render = async (search: Record<string, string | string[]> = {}) =>
	renderToStaticMarkup(
		await TimelinePage({
			params: Promise.resolve({ slug: "shop" }),
			searchParams: Promise.resolve(search),
		}),
	);

const text = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.replaceAll("&#x27;", "'")
		.replaceAll("&quot;", '"')
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&amp;", "&")
		.trim();

const USER = { type: "user", actor: "user_1" };

describe("the timeline page", () => {
	it("asks the journey route once, with the actor and the cursor from the address, and nothing else", async () => {
		const sent = stubApi(() => Response.json(journey()));
		await render({
			type: "user",
			actor: "a/b?c",
			after: "abc.DEF_-",
			from: "2026-11-10",
			to: "2026-11-23",
		});
		const asked = sent.filter((call) => call.path !== "/v1/sites");
		expect(asked).toEqual([
			{
				path: `/v1/sites/${SITE.id}/query/journey`,
				method: "POST",
				body: {
					type: "user",
					actor: "a/b?c",
					limit: 50,
					mode: "live",
					cursor: "abc.DEF_-",
				},
			},
		]);
	});

	it("asks nothing and says so in words when the address names no actor", async () => {
		for (const search of [
			{} as Record<string, string>,
			{ type: "user" },
			{ type: "robot", actor: "x" },
			{ type: "visitor", actor: "not-hex" },
			{ type: "user", actor: "u".repeat(257) },
		]) {
			const sent = stubApi(() => Response.json(journey()));
			const html = await render(search);
			expect(sent.filter((call) => call.path !== "/v1/sites")).toEqual([]);
			expect(text(html)).toContain(
				"This address does not name a user or a visitor.",
			);
			expect(html).toContain('data-testid="timeline-invalid"');
		}
	});

	it("shows the actor, the sessions as groups and the steps in order", async () => {
		stubApi(() => Response.json(journey()));
		const html = await render(USER);
		const words = text(html);
		expect(words).toContain("The shop");
		expect(words).not.toContain("Fresh");
		expect(html).not.toContain("data-freshness");
		expect(html).toContain('data-testid="timeline-actor"');
		expect(words).toContain("User user_1");
		// The session, its source in words and its landing page.
		expect(html).toContain(
			'data-item="session" data-session-id="0b6f6e0a-1f0e-4d3b-9b1a-2a1d2b9f0c11"',
		);
		expect(words).toContain("Browser session");
		expect(words).toContain("Search");
		expect(words).toContain("Google");
		expect(words).toContain("www.google.com");
		expect(words).toContain("winter");
		expect(words).toContain("/landing");
		// The times are in the site's zone, a day heading and the minutes.
		expect(words).toContain("2026-11-20");
		expect(words).toContain("09:00");
		// The identity link, with when and how it was proven.
		expect(words).toContain(
			"Signed in as user_1 at 2026-11-20 09:05. Proven by the site's backend.",
		);
		// The steps, in order.
		const order = [
			'data-event-id="11"',
			'data-event-id="12"',
			'data-event-id="13"',
		];
		const at = order.map((s) => html.indexOf(s));
		expect(at.every((i) => i > 0)).toBe(true);
		expect([...at].sort((a, b) => a - b)).toEqual(at);
		expect(words).toContain("Page view");
		expect(words).toContain("signup");
		expect(words).toContain("plan pro");
		// The server event, labelled in words, after the session.
		expect(html.indexOf('data-item="server_event"')).toBeGreaterThan(
			html.indexOf('data-event-id="13"'),
		);
		expect(words).toContain("Server event");
		expect(words).toContain("subscription_renewed");
		expect(words).toContain("amount_units 3");
		// No device, no payment and no delete button yet.
		expect(words).not.toMatch(/device|payment|delete|exclude/i);
		expect(html).not.toContain("<button");
	});

	it("says how a link from the browser was proven", async () => {
		stubApi(() =>
			Response.json(
				journey({
					items: [
						session({
							link: {
								user: "user_1",
								linked_at: "2026-11-20T08:05:00.000Z",
								proof: "browser_proof",
							},
						}),
					],
				}),
			),
		);
		expect(text(await render(USER))).toContain(
			"Proven in the browser with a token the site's backend signed.",
		);
	});

	it("marks a server event with a label and an icon, never by colour alone", async () => {
		stubApi(() => Response.json(journey({ items: [serverEvent()] })));
		const html = await render(USER);
		const item = html.slice(html.indexOf('data-item="server_event"'));
		expect(item).toContain("<svg");
		expect(text(item)).toContain("Server event");
		expect(text(item)).toContain("agent");
		expect(html).not.toContain('data-item="session"');
	});

	it("shows money as a quiet row in place, with a refund and a dispute as a negative amount through the money formatter (#210)", async () => {
		const money = (
			id: string,
			type: string,
			at: string,
			amount: number,
			currency: string,
			minor_unit_digits: number,
		) => ({
			kind: "revenue",
			revenue_id: `00000000-0000-4000-8000-0000000000${id}`,
			type,
			at,
			amount_minor: amount,
			minor_unit_digits,
			currency,
			attribution_state: "attributed",
		});
		stubApi(() =>
			Response.json(
				journey({
					items: [
						session(),
						money("a1", "payment", "2026-11-20T08:21:00.000Z", 4900, "USD", 4),
						serverEvent(),
						money("a2", "refund", "2026-11-22T09:00:00.000Z", 2450, "USD", 2),
						money("a3", "renewal", "2026-11-23T09:00:00.000Z", 4900, "JPY", 0),
						money("a4", "dispute", "2026-11-24T09:00:00.000Z", 12345, "KWD", 3),
						money(
							"a5",
							"dispute_reversed",
							"2026-11-25T09:00:00.000Z",
							12345,
							"KWD",
							3,
						),
					],
				}),
			),
		);
		const html = await render(USER);
		const order = [...html.matchAll(/data-item="([a-z_]+)"/g)].map((m) => m[1]);
		expect(order).toEqual([
			"session",
			"revenue",
			"server_event",
			"revenue",
			"revenue",
			"revenue",
			"revenue",
		]);
		const rows = html
			.split('data-item="revenue"')
			.slice(1)
			.map((part) => text(`<x ${part.slice(0, part.indexOf("</li>"))}`));
		expect(rows[0]).toContain("Payment");
		expect(rows[0]).toContain("USD 0.4900");
		expect(rows[1]).toContain("Refund");
		expect(rows[1]).toContain("-USD 24.50");
		expect(rows[2]).toContain("Renewal");
		expect(rows[2]).toContain("JPY 4,900");
		expect(rows[3]).toContain("Dispute");
		expect(rows[3]).toContain("-KWD 12.345");
		expect(rows[4]).toContain("Dispute reversed");
		expect(rows[4]).toContain("KWD 12.345");
		expect(rows[4]).not.toContain("-KWD");
		// An icon and words, never colour alone, and no border like a session's.
		const first = html.slice(html.indexOf('data-item="revenue"'));
		expect(first.slice(0, first.indexOf("</li>"))).toContain("<svg");
	});

	it("shows a user's traits as text", async () => {
		stubApi(() =>
			Response.json(
				journey({
					traits: [
						{
							key: "plan",
							value: "<b>pro</b>",
							source: "backend",
							updated_at: AS_OF,
						},
						{
							key: "seats",
							value: "4",
							source: "browser",
							updated_at: AS_OF,
						},
					],
				}),
			),
		);
		const html = await render(USER);
		expect(html).toContain('data-card="traits"');
		expect(html).not.toContain("<b>");
		expect(html).toContain("&lt;b&gt;pro&lt;/b&gt;");
		expect(text(html)).toContain("seats 4 Sent by the browser");
	});

	it("explains the risk of a shared visitor id", async () => {
		stubApi(() =>
			Response.json(
				journey({
					type: "visitor",
					actor: VISITOR,
					shared: true,
					items: [session({ link: null })],
				}),
			),
		);
		const html = await render({ type: "visitor", actor: VISITOR });
		expect(text(html)).toContain(`Visitor ${VISITOR}`);
		expect(text(html)).toContain(
			"Two users signed in under this visitor id. This history may include both.",
		);
		expect(html).toContain('data-testid="shared-note"');
	});

	it("explains that a cookie can span days in persistent mode", async () => {
		stubApi(
			() =>
				Response.json(
					journey({
						type: "visitor",
						actor: VISITOR,
						items: [session({ link: null })],
					}),
				),
			{ ...SITE, settings: { ...SITE.settings, identity_mode: "persistent" } },
		);
		const words = text(await render({ type: "visitor", actor: VISITOR }));
		expect(words).toContain(
			"A visitor cookie can join visits on different days.",
		);
		expect(words).not.toContain("midnight UTC");
	});
	it("says only that what it shows of a visitor id falls on one day, and when the id changes", async () => {
		stubApi(() =>
			Response.json(
				journey({
					type: "visitor",
					actor: VISITOR,
					items: [session({ link: null })],
				}),
			),
		);
		const html = await render({ type: "visitor", actor: VISITOR });
		expect(html).toContain('data-testid="one-day-note"');
		expect(html).toContain('aria-label="About visitor history"');
		expect(text(html)).toContain("2026-11-20 · Europe/Berlin");
		expect(text(html)).toContain(
			"Signed-in sessions appear on the user's timeline.",
		);
		expect(text(html)).toContain("changes at midnight UTC");
		// It claims nothing about the id's whole history or how long it lasts.
		expect(text(html)).not.toMatch(/starts and ends|lasts one day/);
		expect(text(html)).not.toMatch(/anonymous|consent|compliant/i);
	});

	it("names the site's day and UTC for a zone far from UTC", async () => {
		// Two sessions on 2026-11-20 in Auckland, which are on two days in UTC
		// and so under two salts. The note says the local day, and that the id
		// changes at midnight UTC, and never that it lasts the local day.
		vi.stubEnv("METRICS_API_URL", "http://api.test");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (request: Request) => {
				const url = new URL(request.url);
				if (url.pathname === "/v1/sites")
					return Response.json({
						sites: [{ ...SITE, time_zone: "Pacific/Auckland" }],
					});
				return Response.json(
					journey({
						type: "visitor",
						actor: VISITOR,
						items: [
							session({
								link: null,
								started_at: "2026-11-19T22:00:00.000Z",
								ended_at: "2026-11-19T22:10:00.000Z",
								steps: [],
							}),
							session({
								link: null,
								session_id: "1c7f7e1b-2f1e-4e3c-8c2b-3b2e3c0a1d22",
								started_at: "2026-11-20T09:00:00.000Z",
								ended_at: "2026-11-20T09:30:00.000Z",
								steps: [],
							}),
						],
					}),
				);
			}),
		);
		const words = text(await render({ type: "visitor", actor: VISITOR }));
		expect(words).toContain("2026-11-20 · Pacific/Auckland");
		expect(words).toContain("changes at midnight UTC");
		expect(words).not.toMatch(/lasts one day|starts and ends/);
	});

	it("asks for test money when its address says so, shows the test money band above the timeline and keeps the mode in its page links (#210)", async () => {
		const sent = stubApi(() =>
			Response.json(journey({ mode: "test", next_cursor: "n.x" })),
		);
		const html = await render({ ...USER, mode: "test" });
		const asked = sent.filter((call) => call.path !== "/v1/sites");
		expect(asked[0]?.body).toMatchObject({ mode: "test" });
		expect(html).toContain('data-testid="test-money"');
		expect(html.indexOf('data-testid="test-money"')).toBeLessThan(
			html.indexOf('data-card="journey"'),
		);
		expect(text(html)).toContain("Test money");
		// The band speaks of money, and the page says the rest is real.
		expect(html).toContain('data-testid="test-money-sessions-note"');
		expect(text(html)).toContain(
			"The sessions and events on this timeline are real ones",
		);
		expect(html).toMatch(/href="[^"]*mode=test[^"]*after=n\.x"/);
		// Without a mode it is live money, with no band.
		const live = stubApi(() => Response.json(journey()));
		const plain = await render(USER);
		expect(
			live.filter((call) => call.path !== "/v1/sites")[0]?.body,
		).toMatchObject({ mode: "live" });
		expect(plain).not.toContain('data-testid="test-money"');
		expect(plain).not.toContain("test-money-sessions-note");
	});

	it("says a cursor of test money that the server refuses could not be read, and offers the start in the same mode", async () => {
		stubApi(
			() =>
				new Response(
					JSON.stringify({
						error: {
							code: "validation_failed",
							message: "x",
							request_id: "r",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
		);
		const html = await render({ ...USER, mode: "test", after: "old.cursor" });
		expect(text(html)).toContain(
			"This page of the timeline could not be read.",
		);
		expect(html).toMatch(/href="[^"]*mode=test[^"]*"[^>]*>Back to the start/);
	});

	it("says nothing of one day on a later page or for a user", async () => {
		stubApi(() =>
			Response.json(
				journey({
					type: "visitor",
					actor: VISITOR,
					items: [session({ link: null })],
				}),
			),
		);
		expect(
			await render({ type: "visitor", actor: VISITOR, after: "c.d" }),
		).not.toContain("one-day-note");
		stubApi(() => Response.json(journey({ items: [session()] })));
		expect(await render(USER)).not.toContain("one-day-note");
	});

	it("links to the next page with the cursor as it came, and back to the start", async () => {
		stubApi(() => Response.json(journey({ next_cursor: "next.cursor" })));
		const html = await render({ ...USER, from: "2026-11-10" });
		expect(html).toContain(
			'href="/s/shop/timeline?type=user&amp;actor=user_1&amp;from=2026-11-10&amp;after=next.cursor"',
		);
		expect(text(html)).not.toContain("Back to the start");
		const later = await render({ ...USER, after: "next.cursor" });
		expect(text(later)).toContain("Back to the start");
		expect(later).toContain(
			'href="/s/shop/timeline?type=user&amp;actor=user_1"',
		);
	});

	it("marks a session the page before cut as continued", async () => {
		stubApi(() =>
			Response.json(journey({ items: [session({ continued: true })] })),
		);
		const html = await render({ ...USER, after: "c.d" });
		expect(html).toContain('data-continued="true"');
		expect(text(html)).toContain("Continued from the page before");
	});

	it("says an actor with nothing recorded is empty", async () => {
		stubApi(() => Response.json(journey({ items: [] })));
		const html = await render(USER);
		expect(html).toContain('data-card="journey" data-state="empty"');
		expect(text(html)).toContain("Nothing is recorded for this user.");
	});

	it("shows the set up card for a site that never received an event", async () => {
		stubApi(() =>
			Response.json(journey({ items: [], freshness: block("never", null) })),
		);
		const html = await render(USER);
		expect(text(html)).not.toContain("Waiting for the first event");
		expect(text(html)).toContain(
			"Set up Add the tracker script to the site and open a page.",
		);
		expect(text(html)).not.toContain("Visitors appear after the first event.");
	});

	it("shows the journey of a site that went silent, without a tracker warning", async () => {
		stubApi(() =>
			Response.json(
				journey({ freshness: block("stale", "2026-12-01T12:00:00.000Z") }),
			),
		);
		const html = await render(USER);
		expect(html).not.toContain("data-freshness");
		expect(text(html)).not.toMatch(/Stale|Last event|tracker may have stopped/);
		expect(html).toContain('data-item="session"');
	});

	it("offers the start when the server refuses the cursor, and says so in words", async () => {
		stubApi(() =>
			Response.json(
				{ error: { code: "validation_failed", message: "x", request_id: "r" } },
				{ status: 400 },
			),
		);
		const html = await render({ ...USER, after: "edited" });
		expect(html).toContain('data-state="error"');
		expect(text(html)).toContain(
			"This page of the timeline could not be read.",
		);
		expect(html).toContain(
			'href="/s/shop/timeline?type=user&amp;actor=user_1"',
		);
		expect(text(html)).toContain("Back to the start");
	});

	it("says a busy server is busy", async () => {
		stubApi(() =>
			Response.json(
				{ error: { code: "busy", message: "x", request_id: "r" } },
				{ status: 503 },
			),
		);
		const html = await render(USER);
		expect(text(html)).toContain("The server is busy");
		expect(html).not.toContain("data-freshness");
	});

	for (const value of [
		"<script>alert(1)</script>",
		'<img src=x onerror="alert(1)">',
		"javascript:alert(document.cookie)",
	]) {
		it(`renders ${value.slice(0, 20)} as text wherever a visitor wrote it`, async () => {
			stubApi(() =>
				Response.json(
					journey({
						actor: value,
						traits: [
							{ key: value, value, source: "browser", updated_at: AS_OF },
						],
						items: [
							session({
								source: value,
								referrer_host: value,
								utm_campaign: value,
								landing_page: value,
								link: {
									user: value,
									linked_at: "2026-11-20T08:05:00.000Z",
									proof: "backend",
								},
								steps: [
									step("pageview", "11", "2026-11-20T08:00:00.000Z", {
										path: value,
										hostname: value,
										properties: [{ key: value, value, declared: false }],
									}),
									step("event", "12", "2026-11-20T08:01:00.000Z", {
										name: value,
									}),
								],
							}),
							serverEvent({
								name: value,
								path: value,
								properties: [{ key: value, value, declared: false }],
							}),
						],
					}),
				),
			);
			const html = await render({ type: "user", actor: value });
			expect(html).not.toMatch(/<(script|img|iframe)\b/);
			expect(html).not.toContain('href="javascript');
			// The only links on the page are its own, none made from the text.
			for (const match of html.matchAll(/href="([^"]*)"/g))
				expect(match[1]?.startsWith("/s/shop"), match[1]).toBe(true);
		});
	}
});
