import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const incoming = vi.hoisted(() => ({ value: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => incoming.value }));

import SignInPage, { dynamic } from "./page";

const API = "http://api.test:3210";

/** The API answers the claim state with `claim`, and anything else with 401. */
function stubApi(claim: 204 | 404 | 500 | "down") {
	const seen: Request[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (request: Request) => {
			seen.push(request);
			if (new URL(request.url).pathname === "/v1/claim") {
				if (claim === "down") throw new Error("down");
				return new Response(null, { status: claim });
			}
			return Response.json(
				{ error: { code: "unauthorized" } },
				{ status: 401 },
			);
		}),
	);
	return seen;
}

/** The opening tags of the forms on the page. */
const forms = (html: string) => html.match(/<form\b[^>]*>/g) ?? [];

async function render(search: Record<string, string> = {}) {
	return renderToStaticMarkup(
		await SignInPage({ searchParams: Promise.resolve(search) }),
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	incoming.value = new Headers();
});

describe("the sign-in page", () => {
	it("is rendered for each request", () => {
		expect(dynamic).toBe("force-dynamic");
	});

	it("shows the claim form while the install has no owner, posting to the claim route", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		const seen = stubApi(204);
		const html = await render();
		expect(seen.map((r) => new URL(r.url).pathname)).toEqual(["/v1/claim"]);
		expect(html).toContain("Claim this install");
		expect(forms(html)).toHaveLength(1);
		expect(forms(html)[0]).toContain('method="post"');
		expect(forms(html)[0]).toContain('action="/v1/claim"');
		expect(html).toContain('name="token"');
		expect(html).toContain('aria-label="About the one-time token"');
		expect(html).toContain("The token works once.");
		expect(html).toContain("At least 12 characters that are not spaces.");
		expect(html).toContain('name="email"');
		expect(html).toContain('name="password"');
		expect(html).toContain('minLength="12"');
		expect(html).not.toContain("/v1/auth/sign-in");
	});

	it("shows the sign-in form once the install is claimed, posting to the sign-in route", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubApi(404);
		const html = await render();
		expect(html).toContain("Sign in");
		expect(forms(html)).toHaveLength(1);
		expect(forms(html)[0]).toContain('method="post"');
		expect(forms(html)[0]).toContain('action="/v1/auth/sign-in"');
		expect(html).not.toContain('name="token"');
		expect(html).toContain('autoComplete="current-password"');
		expect(html).toContain('aria-label="About password reset"');
	});

	it("shows the sign-in form and says the server could not be reached when the claim state cannot be read", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		for (const claim of [500, "down"] as const) {
			stubApi(claim);
			const html = await render();
			expect(html).toContain('action="/v1/auth/sign-in"');
			expect(html).toContain("The server could not be reached.");
		}
	});

	it("shows a fixed sentence for each known error word and nothing for any other value", async () => {
		vi.stubEnv("METRICS_API_URL", API);
		stubApi(404);
		const cases: [string, string][] = [
			["claim", "The bootstrap token was not accepted."],
			["sign-in", "The email or the password was not accepted."],
			[
				"invalid",
				"Check the email, and that the password has at least 12 characters that are not spaces.",
			],
			[
				"busy",
				"Too many attempts. Try again later. The person who runs the server can clear this with a restart.",
			],
		];
		for (const [word, sentence] of cases) {
			const html = await render({ error: word });
			expect(html).toContain('role="alert"');
			expect(html).toContain(sentence);
		}
		const hostile = "<img src=x onerror=alert(1)>";
		for (const value of [hostile, "nope", ""]) {
			const html = await render({ error: value });
			expect(html).not.toContain('role="alert"');
			expect(html).not.toContain("onerror");
		}
	});
});
