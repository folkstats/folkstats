import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
	usePathname: () => "/s/shop/visitors",
	useParams: () => ({}),
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ refresh: () => {} }),
	notFound: () => {
		throw Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), {
			digest: "NEXT_HTTP_ERROR_FALLBACK;404",
		});
	},
}));

import VisitorsPage from "./page";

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
	time_zone: "UTC",
	base_currency: "USD",
	settings: { analytics_mode: "extended" },
	archived_at: null,
	created_at: "2026-12-06T00:00:00Z",
	updated_at: "2026-12-06T00:00:00Z",
};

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
		request: { state: "never", last_event_at: null },
	},
});

const actor = (actorId: string, type: "user" | "visitor", shared = false) => ({
	actor: actorId,
	type,
	kind: "person",
	first_seen: "2026-11-10T08:15:00.000Z",
	last_seen: "2026-11-23T17:45:00.000Z",
	sessions: 2,
	first_source: { channel: "search", source: "Google" },
	shared,
});

const list = (
	rows: ReturnType<typeof actor>[],
	next: string | null = null,
	freshness = block("fresh", "2026-12-07T11:58:00.000Z"),
) => ({
	site_id: SITE.id,
	as_of: AS_OF,
	range: {
		from: "2026-11-10T00:00:00.000Z",
		to: "2026-11-24T00:00:00.000Z",
		from_date: "2026-11-10",
		to_date: "2026-11-23",
		time_zone: "UTC",
	},
	limit: 25,
	rows,
	next_cursor: next,
	freshness,
});

/** A fake API that records what it was sent and answers the actors list. */
function stubApi(answer: () => Response) {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const sent: { path: string; method: string; body: unknown }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (request: Request) => {
			const url = new URL(request.url);
			const body =
				request.method === "POST" ? await request.clone().json() : undefined;
			sent.push({ path: url.pathname, method: request.method, body });
			if (url.pathname === "/v1/sites") return Response.json({ sites: [SITE] });
			if (url.pathname.endsWith("/query/actors")) return answer();
			return new Response("no", { status: 404 });
		}),
	);
	return sent;
}

const render = async (search: Record<string, string | string[]> = {}) =>
	renderToStaticMarkup(
		await VisitorsPage({
			params: Promise.resolve({ slug: "shop" }),
			searchParams: Promise.resolve(search),
		}),
	);

const text = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

describe("the Visitors page", () => {
	it("asks the actors list once, with the view in the address, and nothing else", async () => {
		const sent = stubApi(() => Response.json(list([actor("user_1", "user")])));
		await render({
			from: "2026-11-10",
			to: "2026-11-23",
			sort: "sessions",
			filter: ["channel:eq:search", "page_path:eq:/pricing"],
			after: "abc.DEF_-",
		});
		const asked = sent.filter((call) => call.path !== "/v1/sites");
		expect(asked).toEqual([
			{
				path: `/v1/sites/${SITE.id}/query/actors`,
				method: "POST",
				body: {
					range: { from: "2026-11-10", to: "2026-11-23" },
					// The page filter is left out, because the list cannot take it.
					filters: [{ dimension: "channel", operator: "eq", value: "search" }],
					sort: "sessions",
					direction: "desc",
					limit: 25,
					// The cursor goes back exactly as it came.
					cursor: "abc.DEF_-",
				},
			},
		]);
	});

	it("shows the domain, dates, sortable columns and next page without a healthy status", async () => {
		stubApi(() =>
			Response.json(
				list(
					[
						actor("user_1", "user"),
						actor("3f2a91c04b5d6e7f8091a2b3c4d5e6f7", "visitor", true),
					],
					"next.cursor",
				),
			),
		);
		const html = await render({ from: "2026-11-10", to: "2026-11-23" });
		const words = text(html);
		expect(html).toMatch(
			/<h1[^>]*>.*h\.example.*class="sr-only">The shop<\/bdi><\/h1>/,
		);
		expect(html).not.toContain('data-freshness="fresh"');
		expect(html).toContain('aria-label="Date range"');
		expect(html).toContain('aria-label="About reporting dates"');
		expect(html).toContain('aria-sort="descending"');
		expect(words).not.toContain("Sort by");
		expect(words).toContain("2026-11-10 to 2026-11-23 in UTC time.");
		expect(words).toContain("user_1");
		expect(words).toContain("Visitor 3f2a91c0 Shared");
		expect(html).toContain('aria-current="true"');
		expect(html).toContain(
			'href="/s/shop/visitors?from=2026-11-10&amp;to=2026-11-23&amp;sort=sessions"',
		);
		expect(html).toContain(
			'href="/s/shop/visitors?from=2026-11-10&amp;to=2026-11-23&amp;after=next.cursor"',
		);
		expect(words).not.toContain("Back to the first page");
	});

	it("counts only applied filters and changed traffic kinds under Advanced", async () => {
		stubApi(() => Response.json(list([actor("user_1", "user")])));
		const html = await render({
			kinds: "bot",
			filter: ["channel:eq:search", "page_path:eq:/pricing"],
			sort: "sessions",
		});
		expect(html).toMatch(
			/aria-expanded="false"[^>]*>.*Advanced.*data-testid="advanced-count"[^>]*>2</,
		);
		expect(html).toMatch(
			/<div[^>]*hidden=""[^>]*><fieldset aria-label="Traffic kinds"/,
		);
		expect(html).toMatch(
			/<th[^>]*aria-sort="descending"[^>]*><a[^>]*>Sessions/,
		);
		expect(text(html)).toContain("The filter on Page is not used here.");
	});

	it("names a filter it leaves out", async () => {
		stubApi(() => Response.json(list([actor("user_1", "user")])));
		const html = await render({
			filter: ["page_path:eq:/pricing", "event_name:eq:signup"],
		});
		expect(html).not.toContain("advanced-count");
		expect(text(html)).toContain(
			"The filters on Page and Event are not used here.",
		);
	});

	it("says a range with no visitors is empty, and never shows a table", async () => {
		stubApi(() => Response.json(list([])));
		const html = await render();
		expect(html).toContain('data-state="empty"');
		expect(text(html)).toContain("No visitors in this range.");
		expect(html).not.toContain("<table");
	});

	it("shows the set up card for a site that never received an event", async () => {
		stubApi(() => Response.json(list([], null, block("never", null))));
		const html = await render();
		expect(text(html)).not.toContain("Waiting for the first event");
		expect(text(html)).toContain(
			"Set up Add the tracker script to the site and open a page.",
		);
		expect(text(html)).not.toContain("Visitors appear after the first event.");
		expect(html).not.toContain("<table");
	});

	it("shows the rows of a site that went silent, without a tracker warning", async () => {
		stubApi(() =>
			Response.json(
				list(
					[actor("user_1", "user")],
					null,
					block("stale", "2026-12-01T12:00:00.000Z"),
				),
			),
		);
		const html = await render();
		expect(html).not.toContain("data-freshness");
		expect(text(html)).not.toMatch(/Stale|Last event|tracker may have stopped/);
		expect(html).toContain("<table");
	});

	it("offers the first page when the server refuses the cursor, and says so in words", async () => {
		stubApi(() =>
			Response.json(
				{ error: { code: "validation_failed", message: "x", request_id: "r" } },
				{ status: 400 },
			),
		);
		const html = await render({ sort: "sessions", after: "edited" });
		expect(html).toContain('data-state="error"');
		expect(text(html)).toContain("This page of the list could not be read.");
		expect(html).toContain('href="/s/shop/visitors?sort=sessions"');
		expect(text(html)).toContain("Back to the first page");
	});

	it("says a busy server is busy", async () => {
		stubApi(() =>
			Response.json(
				{ error: { code: "busy", message: "x", request_id: "r" } },
				{ status: 503 },
			),
		);
		const html = await render();
		expect(text(html)).toContain("The server is busy");
		expect(html).not.toContain("data-freshness");
	});

	it("renders a hostile user id as text", async () => {
		stubApi(() =>
			Response.json(list([actor('<img src=x onerror="alert(1)">', "user")])),
		);
		const html = await render();
		expect(html).not.toContain("<img");
		expect(html).toContain("&lt;img src=x");
	});
});
