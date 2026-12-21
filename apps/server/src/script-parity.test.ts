import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { type CleanSettings, cleanUrl } from "@folkstats/core";
import { scriptFile } from "@folkstats/web";
import { describe, expect, it } from "vitest";

/**
 * The parity test of #32. The browser script cannot import `cleanUrl` from
 * `packages/core`, so it holds a small copy of the rules. This test feeds one
 * table of addresses to the built script (run in a bare context, as a page
 * would, once as the page address and once as the referrer) and to `cleanUrl`,
 * and checks that they agree.
 *
 * What "agree" means. The script sends a cleaned address and the server
 * cleans it again, so the test checks that
 *  - the script sends nothing for an address `cleanUrl` calls excluded, and
 *    sends something for every other address it can read;
 *  - what the script sends, cleaned by `cleanUrl`, gives what `cleanUrl` gives
 *    for the original address (host, path, parameters and the click id flag);
 *  - what the script sends holds no fragment, no user name, no path parameter,
 *    no click id name and no parameter name outside the allowlist.
 * The script does not trim, cap or deduplicate values. The server does, and
 * the first check above sees that the results are the same after it has.
 *
 * It is run on the file that is served, so the build comes first.
 */
const source = readFileSync(scriptFile, "utf8");

function run(options: {
	location: { origin: string; pathname: string; search: string };
	referrer?: string;
	attrs?: Record<string, string>;
}): { url: string; referrer?: string; click_id?: boolean }[] {
	const sent: string[] = [];
	const attrs = { "data-site": "mm_k", ...(options.attrs ?? {}) };
	const noop = () => {};
	const context: Record<string, unknown> = {
		document: {
			currentScript: {
				src: "http://a.test/script.js",
				getAttribute: (name: string) =>
					Object.hasOwn(attrs, name)
						? (attrs as Record<string, string>)[name]
						: null,
			},
			referrer: options.referrer ?? "",
			addEventListener: noop,
		},
		location: options.location,
		history: { pushState: noop, replaceState: noop },
		navigator: {
			sendBeacon: (_url: string, body: string) => {
				sent.push(body);
				return true;
			},
		},
		URL,
		URLSearchParams,
		TextEncoder,
		addEventListener: noop,
	};
	context.window = context;
	runInContext(source, createContext(context));
	return sent.map((body) => JSON.parse(body));
}

const ADDRESSES = [
	"https://example.com/path?utm_source=news&token=secret#frag",
	"https://user:pass@example.com/p?x=1",
	"https://EXAMPLE.com:443/A/../b/./c?x=1",
	"https://example.com\\evil\\path?x=1",
	"https:\\\\example.com/p",
	"https://example.com/p?utm_source=a&utm_source=b",
	"https://example.com/p?UTM_SOURCE=a",
	"https://example.com/p?utm_source=%3Cscript%3E",
	"https://example.com/p?utm_source=a+b%20c",
	"https://example.com/p?ref=&ref=late",
	"https://example.com/p?ref=%20%20&source=%20x%20",
	"https://example.com/p?ref=a%00b",
	`https://example.com/p?ref=${"a".repeat(300)}`,
	"https://example.com/p;jsessionid=abc?x=1",
	"https://example.com/a;x=1/b;y/c;",
	"https://example.com/a/..;x/b",
	"https://example.com/p%2Fq/%2e%2e/r",
	"https://example.com./p",
	"https://münchen.example/p",
	"https://example.com/ p\t\n?x=1",
	"https://example.com/p?",
	"https://example.com/p#",
	"https://example.com/p?x=1#a?b=2",
	"https://example.com/p#?utm_source=frag&gclid=frag",
	"https://example.com",
	"http://example.com:80/p",
	"https://example.com:8443/p",
	"https://example.com/p?gclid=abc&fbclid=def",
	"https://example.com/p?GCLID=abc&MsClkId=x&ttclid=y&utm_medium=m",
	"https://example.com/p?gclidx=1&xgclid=2",
	"https://example.com/p?googsrc=ai-uk",
	"https://example.com/p?type=a&GOOGSRC=ai-uk&utm_source=x",
	"https://example.com/p?googsrc=ai-us",
	"https://example.com/p?googsrc=AI-UK",
	"https://example.com/p?googsrc=%3Cscript%3E",
	"https://example.com/p?googsrc=ai-uk%00",
	`https://example.com/p?googsrc=${"a".repeat(3000)}`,
	"https://example.com/p?googsrc=x&googsrc=ai-uk",
	"https://example.com/p?googsrc=ai-uk&googsrc=x",
	"https://example.com/%E0%A4%A",
	"https://example.com/%61dmin/%7Euser/%2fx/%e4%b8%ad",
	"https://[::1]/p",
	"http://203.0.113.7/p?ref=x",
	"https://example.com/p?a=1&&b=2&=3&c",
	"https://example.com/p?plan=pro&promo_code=Z&PLAN=again",
	"HTTPS://Example.COM/Path",
	"https://example.com/admin",
	"https://example.com/admin/",
	"https://example.com/admin/users?x=1",
	"https://example.com/%61dmin/users",
	"https://example.com/admin%2Fusers",
	"https://example.com//admin//x",
	"https://example.com/x/../thanks",
	"https://example.com/admin;sid=1/y",
	"https://example.com/Admin",
	"https://example.com/administrator",
	"https://example.com/thanks",
	"https://example.com/thanks-a-lot",
	"https://example.com/a/..;x/admin/y",
	// Not addresses a page can be on, and not referrers the script keeps.
	"//example.com/p",
	"/relative/path?x=1",
	"javascript:alert(1)",
	"data:text/html,hi",
	"ftp://example.com/p",
	"not a url",
	"",
];

const SETTINGS: [string, CleanSettings, Record<string, string>][] = [
	["defaults", {}, {}],
	[
		"a site with extra names and excluded paths",
		{
			allowedParams: ["plan", "promo_code"],
			excludedPaths: ["/admin/*", "/thanks"],
		},
		{ "data-params": "plan,promo_code", "data-exclude": "/admin/*, /thanks" },
	],
	[
		"a site that excludes everything under the root",
		{ excludedPaths: ["/*"] },
		{ "data-exclude": "/*" },
	],
];

/** What `cleanUrl` makes of what the script sent, the way the server would. */
function serverView(
	sent: { url: string; click_id?: boolean },
	settings: CleanSettings,
) {
	const view = cleanUrl(sent.url, settings);
	if (view === null) return null;
	return { ...view, hasClickId: view.hasClickId || sent.click_id === true };
}

function expectNothingElse(sent: string, settings: CleanSettings) {
	const url = new URL(sent);
	expect(url.hash, sent).toBe("");
	expect(url.username + url.password, sent).toBe("");
	expect(url.pathname, sent).not.toContain(";");
	const allowed = new Set([
		"utm_source",
		"utm_medium",
		"utm_campaign",
		"utm_term",
		"utm_content",
		"ref",
		"source",
		"googsrc",
		...(settings.allowedParams ?? []),
	]);
	for (const name of url.searchParams.keys()) {
		expect(allowed.has(name), `${sent} sent ${name}`).toBe(true);
	}
	// The marker leaves the page only with its one value.
	for (const value of url.searchParams.getAll("googsrc")) {
		expect(value, sent).toBe("ai-uk");
	}
}

describe("the script and cleanUrl agree", () => {
	for (const [label, settings, attrs] of SETTINGS) {
		describe(label, () => {
			for (const address of ADDRESSES) {
				it(`as the page address ${JSON.stringify(address.slice(0, 70))}`, () => {
					const core = cleanUrl(address, settings);
					// A page is always on an address it can parse.
					if (core === null) return;
					const page = new URL(address);
					const bodies = run({
						location: {
							origin: page.origin,
							pathname: page.pathname,
							search: page.search,
						},
						attrs,
					});
					if (core.excluded) {
						expect(bodies).toEqual([]);
						return;
					}
					expect(bodies).toHaveLength(1);
					const sent = bodies[0] as { url: string; click_id?: boolean };
					expectNothingElse(sent.url, settings);
					expect(serverView(sent, settings)).toEqual({
						...core,
						excluded: false,
					});
					expect(sent.click_id === true).toBe(core.hasClickId);
				});

				it(`as the referrer ${JSON.stringify(address.slice(0, 70))}`, () => {
					const core = cleanUrl(address, settings);
					const [body] = run({
						location: {
							origin: "https://page.test",
							pathname: "/home",
							search: "",
						},
						referrer: address,
						attrs,
					});
					if (body === undefined) {
						// The page itself is excluded, so nothing is sent at all.
						expect(cleanUrl("https://page.test/home", settings)?.excluded).toBe(
							true,
						);
						return;
					}
					if (core === null || core.excluded) {
						expect(body).not.toHaveProperty("referrer");
						return;
					}
					const ref = (body as { referrer?: string }).referrer as string;
					expectNothingElse(ref, settings);
					expect(cleanUrl(ref, settings)).toEqual({
						...core,
						hasClickId: false,
					});
				});
			}
		});
	}
});
