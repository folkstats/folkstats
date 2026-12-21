import { randomBytes, randomUUID } from "node:crypto";
import { run } from "../packages/cli/dist/index.js";
import { expect, test } from "./fixtures.mjs";
import { watchPolicy } from "./policy.mjs";

const from = "2026-10-25",
	to = "2026-10-31",
	previous = { from: "2026-10-18", to: "2026-10-24" };
const metrics = (impressions, clicks, position = 4.2) => ({
	impressions,
	clicks,
	position,
	ctr: clicks / impressions,
});
const hostile = '<img src=x onerror="alert(1)">';
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function withSite(stack, page, mode, work, configured = true) {
	await stack.signIn(page.context());
	await page.clock.setFixedTime(new Date("2026-11-02T03:30:00Z"));
	const headers = {
		...(await stack.headers()),
		"content-type": "application/json",
	};
	const slug = `search-${randomUUID().slice(0, 8)}`,
		host = `${slug}.test`,
		property = `https://${host}/`;
	const created = await fetch(`${stack.origin}/v1/sites`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Northline Press",
			hostnames: [host],
			slug,
			settings: {
				analytics_mode: mode,
				search_console: configured
					? { property, coverage: "url_prefix" }
					: undefined,
			},
		}),
	});
	expect(created.status).toBe(201);
	const { id } = await created.json();
	const root = `/v1/sites/${id}`;
	const fixture = {
		id,
		mode,
		host,
		property,
		revision: randomUUID(),
		connection_id: randomUUID(),
		state: "connected",
		sync: "done",
		visits: [],
		terms: 0,
		delay: 1,
		partial: false,
	};
	try {
		await page.goto(`${stack.origin}/s/${slug}`, { waitUntil: "networkidle" });
		const open = async () => {
			const menu = page.getByRole("button", { name: "Open navigation" });
			if (await menu.isVisible()) await menu.click();
			await page
				.getByRole("navigation", { name: "Pages" })
				.getByRole("link", { name: "Search", exact: true })
				.click({ timeout: 5000 });
		};
		const address = `${stack.origin}/s/${slug}/search`;
		const service = async (route) => {
			const req = route.request(),
				path = new URL(req.url()).pathname.slice(root.length);
			const send = (json) => route.fulfill({ status: 200, json });
			const active = {
				site_id: id,
				property: fixture.property,
				revision: fixture.revision,
			};
			if (path === "/search-console")
				return send({
					...active,
					state: fixture.state,
					hosts: [host],
					checked_at: "2026-11-02T03:21:00.000Z",
				});
			if (path === "/search-console/sync")
				return send({
					...active,
					connection_id: fixture.connection_id,
					state: fixture.sync,
					data_through: fixture.sync === "queued" ? null : to,
					delay_days: fixture.delay,
					pending_days: fixture.pending ?? [],
					slices: [],
					schedule: "daily",
					last_success: "2026-11-02T03:21:00.000Z",
					failure: null,
					retry_at: null,
					next_day: null,
					today: "2026-11-01",
				});
			if (path !== "/query/search-console" && path !== "/search-console/terms")
				return route.fallback();
			expect(Boolean(req.headers()["x-csrf-token"])).toBe(true);
			const body = req.postDataJSON();
			if (path === "/query/search-console") {
				fixture.visits.push(body);
				return send(report(fixture, body.sort));
			}
			fixture.terms++;
			expect(body).toEqual({
				from,
				to,
				compare: true,
				revision: fixture.revision,
				confirm: true,
			});
			if (fixture.deny) return route.fulfill({ status: 403, json: {} });
			const data = terms(fixture);
			if (fixture.during) await fixture.during();
			return send(data);
		};
		const mock = () => page.route(`**${root}/**`, service);
		await work({ fixture, open, mock, address });
	} finally {
		const archived = await fetch(stack.origin + root, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ archived: true }),
		});
		expect(archived.ok).toBe(true);
	}
}
function report(x, sort = "impressions") {
	const { mode, id, host, property, partial } = x;
	const extended = mode === "extended";
	const scope = (total, missing = 0) => ({
		days: 7,
		reported: 7 - missing,
		missing,
		unavailable: 0,
		unreported: 0,
		aggregation: "byProperty",
		redacted: 1,
		capped: false,
		through: to,
		total,
	});
	const native = {
		coverage: "observed",
		first_event: "2026-10-01T10:00:00.000Z",
		conversion_declared: true,
		unresolved_sessions: 3,
		revenue: extended ? "observed" : "privacy",
		unresolved_movements: extended ? 1 : null,
	};
	const current = {
		from,
		to,
		overall: scope(metrics(12500, 625), partial ? 2 : 0),
		generativeAi: scope(metrics(1200, 48, null)),
		native,
		start: "2026-10-25T07:00:00.000Z",
		end: "2026-11-01T07:00:00.000Z",
	};
	const past = {
		...previous,
		overall: { ...scope(metrics(10000, 420, 4.8)), through: previous.to },
		generativeAi: { ...scope(null), reported: 0, unreported: 7, through: null },
		native,
		start: "2026-10-18T07:00:00.000Z",
		end: current.start,
	};
	const row = (i, c, s, t, net, signal = "other") => ({
		overall: metrics(i, c),
		generativeAi: metrics(200, 8, null),
		landings: s,
		conversions: t,
		revenue: extended
			? [{ currency: "EUR", minor_unit_digits: 2, net_minor: net }]
			: null,
		observations: partial ? 5 : 7,
		ai_observations: 7,
		opportunity: partial ? "unknown" : signal,
	});
	const pages = [
		[
			"/editions",
			row(4000, 285, 240, 23, 83000),
			row(2500, 155, 190, 17, 49500),
			130,
		],
		[
			"/field-notes",
			row(3200, 32, 28, 2, 12000, "low_ctr"),
			row(3400, 81, 66, 8, 18900),
			-49,
		],
		[
			"/books",
			row(2100, 141, 115, 13, 42500),
			row(2000, 110, 104, 10, 32100),
			31,
		],
		[
			"/print-studio",
			row(64, 2, 1, 0, 0, "low_volume"),
			row(51, 1, 1, 0, 0, "low_volume"),
			null,
		],
	]
		.map(([path, current, previous, delta]) => ({
			host,
			path,
			current,
			previous,
			click_change: partial ? null : delta,
		}))
		.filter(
			(p) =>
				sort === "impressions" ||
				(sort === "gains" && p.click_change > 0) ||
				(sort === "losses" && p.click_change < 0) ||
				(sort === "opportunities" && p.current.opportunity === "low_ctr"),
		);
	return {
		site_id: id,
		mode,
		property,
		zone: "America/Los_Angeles",
		touch: "first",
		sort,
		offset: 0,
		next_offset: null,
		omitted: 0,
		current,
		previous: past,
		pages,
		changes: {
			overall: partial
				? null
				: { clicks: 205, impressions: 2500, ctr: 0.008, position: -0.6 },
			generativeAi: null,
		},
	};
}
function terms(x) {
	const term = x.hostile ? hostile : "print editions";
	const data = {
		site_id: x.id,
		property: x.property,
		scope: "overall",
		from,
		to,
		terms: [{ term, ...metrics(600, 41) }],
		aggregation: "byProperty",
		redacted: 2,
		capped: false,
		withheld: "unknown",
	};
	return {
		...data,
		previous: { ...data, ...previous, terms: [{ term, ...metrics(500, 23) }] },
		comparisons: [{ term, trend: "rising", click_change: 18 }],
	};
}
async function fromCli(x, origin) {
	let result = "";
	const code = await run(
		[
			"query",
			"search-console",
			x.id,
			"--from",
			from,
			"--to",
			to,
			"--compare",
			"--include-untrusted",
			"--json",
		],
		{
			env: {
				METRICS_API_KEY: [
					"mmk",
					randomBytes(6).toString("hex"),
					randomBytes(32).toString("base64url"),
				].join("_"),
				METRICS_URL: origin,
			},
			out: (s) => {
				result += s;
			},
			err: () => {},
			fetch: async (r) => {
				expect(r.url).toBe(`${origin}/v1/sites/${x.id}/query/search-console`);
				return Response.json(report(x));
			},
		},
	);
	expect(code).toBe(0);
	return JSON.parse(result);
}
test("Search owner compares Google visibility with the matching CLI and requests terms explicitly (#448)", async ({
	stack,
	page,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	await withSite(
		stack,
		page,
		"extended",
		async ({ fixture: x, open, mock, address }) => {
			const cli = await fromCli(x, stack.origin);
			await mock();
			await open();
			await expect(page).toHaveURL(address);
			const main = page.locator("main");
			const web = page.getByTestId("search-overall"),
				ai = page.getByTestId("search-generativeAi");
			await expect(web).toContainText(
				cli.current.overall.total.impressions.toLocaleString("en-US"),
			);
			const num = (n) => n.toLocaleString("en-US");
			const pct = (n) => `${(100 * n).toFixed(2)}%`;
			const overall = cli.current.overall.total,
				aiTotal = cli.current.generativeAi.total;
			const d = cli.changes.overall;
			await expect(page.getByRole("heading", { level: 1 })).toContainText(
				x.host,
			);
			await expect(web).not.toContainText(`+${num(d.clicks)}`);
			await expect(page.getByLabel("Ending in Pacific time")).toBeHidden();
			const advanced = page.getByRole("button", { name: /^Advanced/ });
			await advanced.click();
			await expect(page.getByLabel("Ending in Pacific time")).toBeVisible();
			const comparison = page.getByRole("switch", {
				name: "Compare with previous period",
			});
			await expect(comparison).not.toBeChecked();
			await comparison.press("Space");
			await expect(comparison).toBeChecked();
			await advanced.click();
			await expect(advanced).toContainText("1");
			expect(x.terms).toBe(0);
			for (const value of [
				num(overall.clicks),
				pct(overall.ctr),
				overall.position.toFixed(1),
				`+${num(d.clicks)}`,
				`+${num(d.impressions)}`,
				`+${(d.ctr * 100).toFixed(2)} pp`,
				d.position.toFixed(1),
			])
				await expect(web).toContainText(value);
			for (const value of [
				num(aiTotal.impressions),
				num(aiTotal.clicks),
				pct(aiTotal.ctr),
			])
				await expect(ai).toContainText(value);
			await expect(ai).not.toContainText("Position");
			await expect(main).toContainText(previous.from);
			const help = button(page, "About landing pages");
			await expect(help).toBeVisible();
			const threshold = page.getByText(/Review CTR below 2%/);
			await expect(threshold).toBeHidden();
			await help.hover();
			await expect(threshold).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(threshold).toBeHidden();
			const rows = page.getByTestId("search-row");
			await expect(rows).toHaveCount(cli.pages.length);
			for (const [index, p] of cli.pages.entries()) {
				const row = rows.nth(index);
				await expect(row).toContainText(pct(p.current.overall.ctr));
				const money = p.current.revenue[0];
				await expect(row).toContainText(
					`${money.currency} ${(money.net_minor / 100).toFixed(2)}`,
				);
				if (p.click_change !== null)
					await expect(row).toContainText(
						(p.click_change > 0 ? "+" : "") + num(p.click_change),
					);
				for (const value of [
					p.path.value,
					p.current.overall.clicks,
					p.current.overall.impressions,
					p.current.landings,
					p.current.conversions,
				])
					await expect(row).toContainText(value.toLocaleString("en-US"));
			}
			await expect(rows.first()).toContainText("EUR 830.00");
			await expect(rows.last()).toContainText("Low volume");
			expect(x.terms).toBe(0);
			await screenshots(page, "search-report");
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			).toBe(true);
			// Screenshots reload the route. Search selections belong to this view only.
			await advanced.click();
			await expect(comparison).not.toBeChecked();
			await comparison.click();
			await advanced.click();
			for (const [name, path] of [
				["Losing clicks", "/field-notes"],
				["Gaining clicks", "/editions"],
				["Review CTR", "/field-notes"],
			]) {
				const control = button(page, name);
				await control.focus();
				await page.keyboard.press("Enter");
				await expect(rows.first()).toContainText(path);
			}
			await expect(rows).toHaveCount(1);
			expect(x.terms).toBe(0);
			x.hostile = true;
			const sent = [];
			page.on("request", (r) => sent.push(r.url() + (r.postData() ?? "")));
			const inspect = button(page, "Load search terms");
			await inspect.focus();
			await page.keyboard.press("Enter");
			await expect(main).toContainText(hostile);
			await expect(main.locator("img")).toHaveCount(0);
			expect(page.url()).toBe(address);
			expect(sent.some((v) => v.includes("onerror"))).toBe(false);
			await button(page, "Clear terms").click();
			await expect(main).not.toContainText(hostile);
			let release;
			const delayed = new Promise((resolve) => {
				release = resolve;
			});
			x.during = () => delayed;
			await inspect.click();
			await expect.poll(() => x.terms).toBe(2);
			await button(page, "Clear terms").click();
			release();
			x.during = undefined;
			await button(page, "Reload").click();
			await expect(inspect).toBeVisible();
			await expect(main).not.toContainText(hostile);
			x.deny = true;
			await inspect.click();
			await expect(main).toContainText(/permission/i);
			await expect(main).not.toContainText(hostile);
			watch.expectClean(expect);
		},
	);
});
test("Search in Privacy omits money and terms and explains weak coverage (#448)", async ({
	stack,
	page,
}) => {
	await withSite(stack, page, "privacy", async ({ fixture: x, open, mock }) => {
		x.partial = true;
		x.delay = 9;
		await mock();
		await open();
		const main = page.locator("main");
		await expect(page.getByTestId("search-row")).toHaveCount(4);
		await expect(main).toContainText(/5 of 7 days/);
		await expect(main).toContainText(/9 days behind/);
		await expect(main).toContainText("Before the #447 upgrade");
		await expect(main).not.toContainText(
			/EUR|Net revenue|Low CTR|Load search terms|\+205/,
		);
		await expect(button(page, "Review CTR")).toBeDisabled();
		expect(x.terms).toBe(0);
	});
});
test("Search handles empty sites, initial load, denied and changed properties (#448)", async ({
	stack,
	page,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	await withSite(
		stack,
		page,
		"extended",
		async ({ fixture: x, open, mock }) => {
			await open();
			const main = page.locator("main");
			await expect(main).toContainText("Connect Search Console");
			const setup = main.getByText("Self-hosted setup", { exact: true });
			const steps = main.getByRole("list", { name: "Self-hosted setup steps" });
			await expect(setup).toBeVisible();
			await expect(steps).toBeHidden();
			const accountHelp = button(page, "About self-hosted setup");
			await accountHelp.focus();
			await expect(page.getByRole("tooltip")).toContainText(
				"No hosted account",
			);
			await page.keyboard.press("Escape");
			await expect(page.getByRole("tooltip")).toBeHidden();
			await setup.click({ timeout: 5000 });
			await expect(steps).toBeVisible();
			await setup.press("Enter");
			await expect(steps).toBeHidden();
			await setup.press("Enter");
			await expect(steps).toBeVisible();
			const instructions = steps.getByRole("listitem");
			await expect(instructions).toHaveCount(6);
			for (const [index, parts] of [
				["verified property", "URL prefix", "Domain", "subdomains"],
				["site.settings.search_console", "hosts", "manual"],
				[
					"Google Cloud",
					"Search Console API",
					"service account",
					"no project roles",
				],
				[
					"Settings",
					"Users and permissions",
					"Restricted user",
					"email not found",
					"Email field",
					"enabled",
					"hours",
					"same address",
					"Do not increase permissions",
				],
				[
					"owner session",
					"CSRF token",
					"JSON key",
					"outside",
					"standard input",
					"search-console authorize",
					"search-console probe",
				],
				[
					"manual import",
					"owner session",
					"site read key",
					"search-console status",
					"search-console preview",
					"search-console backfill",
					"search-console sync",
				],
			].entries()) {
				for (const text of parts)
					await expect(instructions.nth(index)).toContainText(text);
			}
			await expect(main).toContainText("docs/search-console.md");
			await expect(steps.locator("a, input, textarea, button")).toHaveCount(0);
			await expect(button(page, "Connect with Google")).toHaveCount(0);
			await screenshots(page, "search-independent-path");
			// Screenshots reload the page at the narrow width.
			await expect(steps).toBeHidden();
			await setup.click();
			await expect(steps).toBeVisible();
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			).toBe(true);
			const headers = {
				...(await stack.headers()),
				"content-type": "application/json",
			};
			const keys = `${stack.origin}/v1/keys`;
			const issued = await fetch(keys, {
				method: "POST",
				headers,
				body: JSON.stringify({
					site_id: x.id,
					name: "Reader",
					scopes: ["read"],
				}),
			});
			expect(issued.ok).toBe(true);
			const key = await issued.json();
			try {
				const refused = await fetch(
					`${stack.origin}/v1/sites/${x.id}/search-console/terms`,
					{
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${key.key}`,
						},
						body: JSON.stringify({
							from,
							to,
							compare: true,
							revision: x.revision,
							confirm: true,
						}),
					},
				);
				expect(refused.status).toBe(403);
			} finally {
				const revoked = await fetch(`${keys}/${key.id}`, {
					method: "DELETE",
					headers,
				});
				expect(revoked.ok).toBe(true);
			}
			await expect(main.locator("[data-freshness]")).toHaveCount(0);
			await page.getByText("Connection and recovery", { exact: true }).click();
			await expect(main).toContainText(
				`folkstats search-console status ${x.id}`,
			);
			await expect(main).toContainText(
				"Use a site read key for status and sync",
			);
			await expect(main).toContainText("search-console authorize");
			x.sync = "queued";
			await mock();
			await page.reload();
			await expect(main).toContainText("Import in progress");
			x.sync = "done";
			x.state = "denied";
			await page.reload();
			await expect(main).toContainText("Check Google access");
			x.state = "connected";
			x.sync = "blocked";
			await page.reload();
			await expect(main).toContainText("Import with the current grant");
			await expect(main).toContainText("current revision");
			x.sync = "done";
			x.pending = [previous.to];
			await page.reload();
			await expect(main).toContainText("Pending dates overlap");
			expect(x.visits).toHaveLength(0);
			x.pending = [];
			await button(page, "Reload").click();
			await expect(page.getByTestId("search-row")).toHaveCount(4);
			x.during = async () => {
				x.property = "https://replacement.test/";
				x.revision = randomUUID();
			};
			await button(page, "Load search terms").click();
			await expect(main).toContainText(/changed/i);
			await expect(main).not.toContainText("print editions");
			await expect(page.getByTestId("search-row")).toHaveCount(0);
			x.state = "disconnected";
			await page.reload();
			await expect(main).toContainText("Connect Search Console");
			await setup.click();
			await expect(steps).toBeVisible();
			watch.expectClean(expect);
		},
	);
});

test("Search owner chooses a Google property and schedule, cancels and disconnects (#508)", async ({
	stack,
	page,
	screenshots,
}) => {
	const watch = await watchPolicy(page);
	await withSite(
		stack,
		page,
		"privacy",
		async ({ fixture: x, open, mock, address }) => {
			const path = `/v1/sites/${x.id}/search-console`;
			const domain = `sc-domain:${x.host}`;
			const flow = randomUUID();
			const idle = {
				site_id: x.id,
				hosts: [x.host],
				property: null,
				enabled: true,
				method: null,
				state: "idle",
				properties: [],
				flow_id: null,
				expires_at: null,
				schedule: "manual",
				refresh_days: 5,
			};
			let state = idle;
			const waiting = {
				...idle,
				state: "pending",
				flow_id: flow,
				expires_at: "2026-11-02T03:40:00.000Z",
			};
			const ready = {
				...waiting,
				state: "ready",
				properties: [domain, x.property],
			};
			const disconnected = {
				site_id: x.id,
				hosts: [x.host],
				property: null,
				revision: null,
				state: "disconnected",
				checked_at: null,
			};
			let grant = disconnected;
			const writes = [];
			let stale = false;
			await mock();
			await page.route(`**${path}**`, async (route) => {
				const req = route.request();
				const action = new URL(req.url()).pathname.slice(path.length);
				const send = (json) => route.fulfill({ status: 200, json });
				if (req.method() === "GET") {
					if (!action) return send(grant);
					if (action === "/oauth") return send(state);
					return route.fallback();
				}
				expect(Boolean(req.headers()["x-csrf-token"])).toBe(true);
				const body = req.postDataJSON();
				writes.push(action);
				if (action === "/oauth/start") {
					expect(body).toEqual({});
					state = waiting;
					const params = new URLSearchParams({
						response_type: "code",
						client_id: "sample.apps.googleusercontent.com",
						redirect_uri: `${stack.origin}/v1/search-console/oauth/callback`,
						access_type: "offline",
						prompt: "consent",
						code_challenge_method: "S256",
						scope: "https://www.googleapis.com/auth/webmasters.readonly",
						state: randomBytes(32).toString("base64url"),
						code_challenge: randomBytes(32).toString("base64url"),
					});
					return send({
						site_id: x.id,
						flow_id: flow,
						url: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
					});
				}
				if (action === "/oauth/cancel") {
					expect(body).toEqual({ flow_id: flow });
					state = idle;
					return send(state);
				}
				if (action === "/oauth/confirm") {
					if (stale) {
						expect(body).toEqual({
							flow_id: flow,
							property: domain,
							schedule: "manual",
							refresh_days: 5,
						});
						state = { ...idle, state: "stale" };
						return route.fulfill({ status: 409, json: {} });
					}
					expect(body).toEqual({
						flow_id: flow,
						property: x.property,
						schedule: "daily",
						refresh_days: 3,
					});
					state = {
						...idle,
						method: "oauth",
						property: x.property,
						schedule: "daily",
						refresh_days: 3,
					};
					grant = {
						...disconnected,
						property: x.property,
						state: "connected",
						revision: x.revision,
					};
					x.sync = "queued";
					return send(grant);
				}
				expect(req.method()).toBe("DELETE");
				expect(action).toBe("");
				expect(body).toEqual({
					property: x.property,
					hosts: [x.host],
					revision: x.revision,
				});
				state = { ...idle, property: x.property };
				grant = { ...disconnected, property: x.property };
				return send(grant);
			});
			await open();
			const main = page.locator("main");
			const connect = button(page, "Connect with Google");
			await expect(connect).toBeVisible();
			await expect(main).toContainText("read-only");
			await expect(main).toContainText("service account");
			expect(writes).toEqual([]);
			await connect.press("Enter");
			// Inspect the handoff without navigating. Google is never contacted.
			const link = main.getByRole("link", { name: "Continue to Google" });
			await expect(link).toBeVisible();
			expect(
				await link.evaluate(
					(a) =>
						a.origin === "https://accounts.google.com" &&
						a.pathname === "/o/oauth2/v2/auth" &&
						a.relList.contains("noreferrer"),
				),
			).toBe(true);
			await button(page, "Cancel setup").click();
			await expect(connect).toBeVisible();
			expect(writes).toEqual(["/oauth/start", "/oauth/cancel"]);
			for (const [failure, reason] of [
				["denied", "declined"],
				["no_matches", "No matching"],
				["expired", "expired"],
				["stale", "changed"],
				["failed", "try again"],
			]) {
				state = { ...idle, state: failure };
				await page.goto(address);
				await expect(main).toContainText(reason);
				await expect(connect).toBeVisible();
			}
			state = ready;
			await page.goto(address);
			const submit = button(page, "Confirm connection");
			await expect(submit).toBeDisabled();
			await screenshots(page, "search-google");
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			).toBe(true);
			await expect(main).toContainText(x.host);
			stale = true;
			await page.getByLabel("Search Console property").selectOption(domain);
			await expect(main).toContainText("includes subdomains");
			await page
				.getByRole("combobox", { name: "Import schedule", exact: true })
				.selectOption("manual");
			await submit.click();
			await expect(main).toContainText("Reload to review");
			await expect(submit).toHaveCount(0);
			await button(page, "Reload").click();
			await expect(main).toContainText("changed");
			stale = false;
			state = ready;
			await page.goto(address);
			await page.getByLabel("Search Console property").selectOption(x.property);
			await expect(submit).toBeDisabled();
			await page
				.getByRole("combobox", { name: "Import schedule", exact: true })
				.selectOption("daily");
			await page.getByLabel("Refresh window").selectOption("3");
			expect(writes).toHaveLength(3);
			await submit.click();
			await expect(main).toContainText("Import in progress");
			await expect(main).not.toContainText("Load search terms");
			state = { ...state, state: "denied" };
			await page.reload();
			await expect(main).toContainText("declined");
			await expect(main).toContainText("Import in progress");
			await button(page, "Disconnect").click();
			await expect(main).toContainText("stored reports");
			await expect(main).toContainText("Revoke");
			expect(writes).toHaveLength(4);
			await button(page, "Confirm disconnect").click();
			await expect(connect).toBeVisible();
			expect(writes).toEqual([
				"/oauth/start",
				"/oauth/cancel",
				"/oauth/confirm",
				"/oauth/confirm",
				"",
			]);
			expect(x.terms).toBe(0);
			watch.expectClean(expect);
		},
		false,
	);
});
