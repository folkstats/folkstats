import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({
	value: undefined as string | undefined,
	incoming: new Headers(),
}));
vi.mock("next/headers", () => ({
	headers: async () => jar.incoming,
	cookies: async () => ({
		get: (name: string) =>
			name === "mm_theme" && jar.value !== undefined
				? { value: jar.value }
				: undefined,
	}),
}));
vi.mock("next/navigation", () => ({
	useParams: () => ({}),
	usePathname: () => "/",
	useSearchParams: () => new URLSearchParams(),
}));

import RootLayout from "./layout";

afterEach(() => {
	jar.value = undefined;
	jar.incoming = new Headers();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

const render = async () =>
	renderToStaticMarkup(await RootLayout({ children: <p>page</p> }));

describe("the shell", () => {
	it("does not fetch sites or show owner controls without an accepted session (#408)", async () => {
		vi.stubEnv("METRICS_API_URL", "http://api.test:3210");
		const fetchMock = vi.fn(
			async (_request: Request) => new Response(null, { status: 401 }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const anonymous = await render();
		expect(fetchMock).not.toHaveBeenCalled();
		jar.incoming = new Headers({ cookie: "mm_session=expired" });
		const expired = await render();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const request = fetchMock.mock.calls[0]?.[0];
		expect(request?.url).toBe("http://api.test:3210/v1/auth/session");
		expect(request?.headers.get("cookie")).toBe("mm_session=expired");
		for (const html of [anonymous, expired]) {
			expect(html).not.toContain("Choose a site");
			expect(html).not.toContain("Sign out");
			expect(html).not.toContain("csrf_token");
		}
	});
	it("puts the stored theme on the html element, so the first paint is right", async () => {
		jar.value = "dark";
		expect(await render()).toMatch(/<html[^>]*data-theme="dark"/);
		jar.value = "light";
		expect(await render()).toMatch(/<html[^>]*data-theme="light"/);
	});

	it("leaves the system to decide when nothing is stored or the value is unknown", async () => {
		expect(await render()).not.toContain("data-theme");
		jar.value = "<script>";
		expect(await render()).not.toContain("data-theme");
	});

	it("has no date range and no filter chips, since no page honours them", async () => {
		const html = await render();
		expect(html).not.toContain('aria-label="Date range"');
		expect(html).not.toContain('aria-label="Filters"');
	});

	it("holds the wordmark, the page and no script of its own", async () => {
		const html = await render();
		expect(html).toContain("Folkstats");
		expect(html).toContain("<p>page</p>");
		expect(html).not.toContain("<script");
		expect(html).not.toMatch(/powered by/i);
	});
});
