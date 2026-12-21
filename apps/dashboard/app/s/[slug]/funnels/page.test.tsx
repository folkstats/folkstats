import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import Funnels from "./page";

const session = vi.hoisted(() =>
	vi.fn<() => Promise<{ csrf_token: string } | null>>(async () => null),
);
vi.mock("@/lib/api/owner", async (original) => ({
	...(await original<typeof import("@/lib/api/owner")>()),
	ownerSession: session,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({}),
	usePathname: () => "/s/shop/funnels",
	useSearchParams: () => new URLSearchParams(),
	notFound: () => {
		throw new Error("Missing");
	},
}));
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});
const definition = {
	revision: "e92673a3-f289-47b6-af73-3a4cb6c8c0c6",
	slug: "join",
	name: "Join",
	window_days: 7,
	managed_by: "config",
	steps: [
		{ path: "/" },
		{
			event: "<script>alert(1)</script>",
			filters: [{ key: "plan", value: "<img>" }],
		},
	],
};
const steps = [
	{ actors: 12, drop_off: null, conversion: null, median_seconds: null },
	{ actors: 3, drop_off: 9, conversion: 0.25, median_seconds: 31 },
];
const result = {
	site_id: "id",
	slug: "join",
	steps,
	counting_unit: "actor",
	overall_conversion: 0.25,
	dimension: null,
	rows: [],
	limit: 4,
	offset: 0,
	has_more: false,
	range: { from_date: "2026-11-01", to_date: "2026-11-03", time_zone: "UTC" },
	freshness: {
		state: "fresh",
		as_of: "2026-11-03T15:00:00Z",
		last_event_at: "2026-11-03T14:59:00Z",
		stale_after_minutes: 60,
	},
};
const render = async (
	query: Record<string, string | string[]> = { funnel: "join" },
) =>
	renderToStaticMarkup(
		await Funnels({
			params: Promise.resolve({ slug: "shop" }),
			searchParams: Promise.resolve(query),
		}),
	);
function stub({
	privacy = false,
	after = definition,
	missingRevision = false,
	answer = {},
	list = {},
	status = 200,
}: {
	privacy?: boolean;
	missingRevision?: boolean;
	after?: typeof definition | null;
	answer?: object;
	list?: object;
	status?: number;
} = {}) {
	vi.stubEnv("METRICS_API_URL", "http://api.test");
	const requests: {
		path: string;
		recheck: boolean;
		body?: Record<string, unknown>;
	}[] = [];
	let read = false;
	vi.stubGlobal("fetch", async (request: Request) => {
		const url = new URL(request.url);
		requests.push({
			path: url.pathname + url.search,
			recheck: request.headers.get("cache-control") === "no-cache",
			...(request.method === "POST" && { body: await request.json() }),
		});
		if (url.pathname === "/v1/sites")
			return Response.json({
				sites: [
					{
						id: "id",
						slug: "shop",
						name: "Shop",
						hostnames: ["shop.example"],
						time_zone: "UTC",
						settings: {
							analytics_mode: privacy ? "privacy" : "extended",
							default_kinds: ["person", "agent"],
						},
					},
				],
			});
		if (url.pathname === "/v1/sites/id/funnels")
			return Response.json(
				{ funnels: [definition], next_after: null, ...list },
				{ status },
			);
		if (url.pathname === "/v1/sites/id/funnels/join") {
			if (missingRevision)
				return Response.json({ ...definition, revision: undefined });
			if (!read) {
				read = true;
				return Response.json(definition);
			}
			return after === null
				? new Response(null, { status: 404 })
				: Response.json(after);
		}
		if (url.pathname === "/v1/sites/id/query/funnel")
			return Response.json({ ...result, ...answer }, { status });
		return new Response(null, { status: 404 });
	});
	return requests;
}
it("offers file setup without suggesting an unavailable New funnel action (#672)", async () => {
	stub({ list: { funnels: [] } });
	const html = await render({});
	expect(html).toContain("No funnels");
	expect(html).not.toContain("New funnel");
	expect(html).toContain("<details");
	expect(html).toContain("Set up from a file");
	expect(html).toContain("folkstats apply");
});
it("reads one page of definitions, carries the next cursor and leaves names outside links", async () => {
	const requests = stub({ list: { next_after: "join" } });
	const html = await render({
		from: "2026-11-01",
		to: "2026-11-03",
		after: "first",
		filter: "channel:eq:search",
	});
	expect(html).toContain("shop.example");
	expect(html).not.toContain("Advanced");
	expect(html).toContain("after=join");
	expect(html).toContain("funnel=join");
	expect(html).toContain("filter=channel%3Aeq%3Asearch");
	expect(html).not.toContain(">Join</a>");
	expect(requests[1]?.path).toContain("after=first");
});
it("refuses a stalled definition cursor", async () => {
	stub({ list: { next_after: "first" } });
	expect(await render({ after: "first" })).toContain("could not be read");
});
it("starts with the domain, dates and window, counting only non-default controls", async () => {
	stub();
	const html = await render();
	expect(html).toContain("shop.example");
	expect(html).toContain('aria-label="Date range"');
	expect(html).toContain('aria-label="About reporting dates"');
	expect(html).toContain("7-day window");
	expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>.*?Advanced/);
	expect(html).not.toContain("advanced-count");
	expect(html).not.toContain("data-freshness");
	stub({ answer: { dimension: "device" } });
	const split = await render({
		funnel: "join",
		by: "device",
		kinds: "bot",
		filter: "channel:eq:search",
	});
	expect(split).toMatch(/data-testid="advanced-count"[^>]*>3</);
	expect(split).toContain("Grouped by Device");
});
it("shows the unit, rate, count and loss and renders filter values as text", async () => {
	const requests = stub();
	const html = await render({
		funnel: "join",
		from: "2026-11-01",
		to: "2026-11-03",
		filter: "channel:eq:search",
	});
	expect(
		requests
			.filter((x) => x.path.endsWith("/funnels/join?include_revision=true"))
			.map((x) => x.recheck),
	).toEqual([false, true]);
	expect(html).not.toContain("Show as a table");
	expect(html).toContain('aria-label="Progress by step"');
	expect(html).toContain("25.0%");
	expect(html).toContain("Actors");
	expect(html).toContain("an unlinked visitor ID");
	expect(html).toContain("9");
	expect(html).toContain("&lt;script&gt;");
	expect(html).toContain("&quot;&lt;img&gt;&quot;");
	expect(html).not.toContain("<img>");
	expect(requests.find((r) => r.body)?.body).toMatchObject({
		slug: "join",
		range: { from: "2026-11-01", to: "2026-11-03" },
		filters: [
			{ dimension: "channel", operator: "eq", value: "search" },
			{ dimension: "kind", operator: "in", values: ["person", "agent"] },
		],
	});
});
it("keeps country data with no current lookup and credits DB-IP with a fixed link", async () => {
	const requests = stub({
		privacy: true,
		answer: {
			dimension: "country",
			counting_unit: "session",
			offset: 4,
			has_more: true,
			country_lookup: {
				status: "unconfigured",
				attribution_url: "https://bad.example",
			},
			rows: [{ value: null, steps, overall_conversion: 0.25 }],
		},
	});
	const html = await render({
		funnel: "join",
		by: "country",
		funnel_offset: "4",
		kinds: "bot",
	});
	expect(html).toContain("Sessions");
	expect(html).not.toContain("Actors");
	expect(html).not.toContain("Campaign");
	expect(html).toContain("No country recorded");
	expect(html).toContain("not configured");
	expect(html).toContain('href="https://db-ip.com"');
	expect(html).not.toContain("bad.example");
	expect(html).toContain("funnel_offset=8");
	expect(requests.find((r) => r.body)?.body).toMatchObject({
		filters: [{ dimension: "kind", operator: "in", values: ["bot"] }],
		dimension: "country",
		offset: 4,
	});
});
it("distinguishes a literal group label from the missing group", async () => {
	stub({
		answer: {
			dimension: "source",
			rows: [
				{ value: null, steps, overall_conversion: 0.25 },
				{ value: "No value recorded", steps, overall_conversion: 0.25 },
			],
		},
	});
	const html = await render({ funnel: "join", by: "source" });
	expect(html).toContain("&quot;No value recorded&quot;");
	expect(html).toContain(">No value recorded<");
});
it.each([
	{ after: { ...definition, revision: "" } },
	{
		after: { ...definition, revision: "c8a9b028-ed36-43f3-a456-b28cf0901f8d" },
	},
	{ after: null },
	{
		after: {
			...definition,
			steps: [{ path: "/different" }, { event: "new", filters: [] }],
		},
	},
	{ answer: { steps: [] } },
	{ answer: { site_id: "other" } },
	{ answer: { slug: "wrong" } },
	{ answer: { dimension: "source" } },
	{ answer: { offset: 4 } },
	{ answer: { limit: 8 } },
	{ answer: { counting_unit: "session" } },
	{ answer: { rows: [{ steps: [] }] } },
])(
	"withholds counts for a changed or mismatched answer %#",
	async (options) => {
		stub(options);
		const html = await render();
		expect(html).toContain("Reload");
		expect(html).not.toContain("25.0%");
	},
);
it("withholds counts when neither response has a revision", async () => {
	stub({ missingRevision: true });
	const html = await render();
	expect(html).toContain("Reload");
	expect(html).not.toContain("25.0%");
});
it("rejects unsafe slugs without a definition request", async () => {
	const requests = stub();
	expect(await render({ funnel: "../settings" })).toContain("not found");
	expect(requests).toHaveLength(1);
});
it("shows historical conversions without a tracker warning", async () => {
	stub({ answer: { freshness: { ...result.freshness, state: "stale" } } });
	const html = await render();
	expect(html).toContain("25.0%");
	expect(html).not.toMatch(
		/data-freshness|Stale|Last event|tracker may have stopped/,
	);
});
it("keeps the result empty when the site is waiting for its first event", async () => {
	stub({
		answer: {
			freshness: { ...result.freshness, state: "never", last_event_at: null },
		},
	});
	const html = await render();
	expect(html).not.toContain("data-freshness");
	expect(html).toContain("Send the first event to see progress here.");
	expect(html).not.toContain("25.0%");
});
it("distinguishes refusals and timeouts from an empty list", async () => {
	stub({ status: 403, privacy: true });
	expect(await render()).toContain("unavailable in Privacy mode");
	stub({ status: 504 });
	expect(await render({})).toContain("shorter range");
});

it.each([
	{ after: definition, edit: false, primary: true },
	{
		after: { ...definition, managed_by: "dashboard" },
		edit: true,
		primary: true,
	},
	{ after: { ...definition, slug: "other" }, edit: false, primary: false },
	{ after: { ...definition, revision: "" }, edit: false, primary: false },
	{ after: null, edit: false, primary: false },
])(
	"rechecks the selected definition independently of an unavailable report %#",
	async ({ after, edit, primary }) => {
		session.mockResolvedValueOnce({ csrf_token: "test" });
		const requests = stub({ status: 403, privacy: true, after });
		const html = await render();
		expect(html).toContain("unavailable in Privacy mode");
		expect(html).not.toContain("25.0%");
		expect(html.includes("Edit funnel")).toBe(edit);
		expect(html.includes("Set as primary")).toBe(primary);
		if (after === definition) expect(html).toContain("Read-only");
		expect(requests.at(-1)).toMatchObject({
			path: "/v1/sites/id/funnels/join?include_revision=true",
			recheck: true,
		});
	},
);

it("does not drop the tenth chip or silently count all kinds", async () => {
	const requests = stub();
	const html = await render({
		funnel: "join",
		filter: Array.from({ length: 10 }, (_, i) => "source:eq:p" + i),
	});
	expect(html).toContain("Remove one filter");
	expect(requests.some((r) => r.body)).toBe(false);
});
it("resets out-of-bounds group positions", async () => {
	for (const bad of ["1000", "6", "-4", "5x"]) {
		const requests = stub({ answer: { dimension: "source" } });
		await render({ funnel: "join", by: "source", funnel_offset: bad });
		expect.soft(requests.find((r) => r.body)?.body?.offset).toBe(0);
	}
});
it("keeps the saved steps visible without entries", async () => {
	stub({
		answer: {
			steps: steps.map((s) => ({ ...s, actors: 0, conversion: null })),
			overall_conversion: null,
		},
	});
	const html = await render();
	expect(html).toContain("No entries");
	expect(html).toContain("&lt;script&gt;");
	expect(html).not.toContain('data-testid="funnel-progress"');
});
it("does not reflect an invalid list cursor", async () => {
	const requests = stub();
	const html = await render({ after: "../private" });
	expect(html).toContain("not found");
	expect(requests).toHaveLength(1);
});
