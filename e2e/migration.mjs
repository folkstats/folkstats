import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { run } from "../packages/cli/dist/run.js";
import { expect } from "./fixtures.mjs";
import { shell, startServers } from "./lib.mjs";

const dates = ["2026-10-01", "2026-10-02", "2026-10-03"];
const domain = "catalogue.test";
const paths = ["/fern", "/juniper"];
const destinations = ["https://shop.test/old", "https://shop.test/new"];

// The two versions of the sample app refer to the same page and button.
// The local collector exercises the script without inserting native rows
// into the frozen period or letting the outbound request leave the machine.
async function sample(page) {
	const app = await startServers({ delayMs: 0 });
	try {
		for (const [i, path] of paths.entries()) {
			app.route(
				path,
				shell(
					app.tag("data-require-consent") +
						'<a href="' +
						destinations[i] +
						'">Order</a>' +
						`<script>folkstats.consent(true);document.querySelector("a").addEventListener("click",event=>{
 event.preventDefault();folkstats.track("outbound_click",{page_id:"p_01",link_id:"l_02"});
 });</script>`,
				),
			);
			await page.goto(app.pages + path);
			const button = page.getByRole("link", { name: "Order" });
			await expect(button).toHaveAttribute("href", destinations[i]);
			await button.click();
			await expect.poll(() => app.events().length).toBe(2 * (i + 1));
		}
		const views = app.events().filter((x) => x.type === "pageview");
		const clicks = app.events().filter((x) => x.name === "outbound_click");
		expect(views.map((x) => new URL(x.url).pathname)).toEqual(paths);
		expect(
			clicks.every(
				(x) =>
					x.properties.page_id === "p_01" && x.properties.link_id === "l_02",
			),
		).toBe(true);
		return { sampleViews: views.length, sampleClicks: clicks.length };
	} finally {
		await app.close();
	}
}

// Keep the wire data separate from the importer's own transformations.
async function plausible(key) {
	let partial = true;
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${key}`) {
			res.writeHead(401).end();
			return;
		}
		const json = (data) =>
			res
				.writeHead(200, { "content-type": "application/json" })
				.end(JSON.stringify(data));
		if (req.url.startsWith("/api/v1/sites/goals"))
			return json({
				goals: [{ display_name: "Outbound Link: Click" }],
				meta: { before: null, after: null },
			});
		if (req.url === `/api/v1/sites/${domain}`)
			return json({ domain, timezone: "UTC" });
		if (req.url !== "/api/v2/query") {
			res.writeHead(404).end();
			return;
		}
		let text = "";
		for await (const part of req) text += part;
		const query = JSON.parse(text);
		const total = !query.dimensions.length;
		const gap =
			partial && query.dimensions.join(",") === "time:day,visit:device";
		const rows = total
			? [{ visitors: 4, visits: 6, pageviews: 12 }]
			: [
					{ visitors: 2, visits: 2, pageviews: 5, events: 2 },
					{ visitors: 3, visits: 4, pageviews: 7, events: 3 },
				];
		const results = rows
			.slice(0, gap ? 1 : query.pagination.limit)
			.map((counts, i) => {
				const labels = {
					"time:day": dates[i],
					"event:page": paths[i],
					"event:props:url": destinations[i],
					"visit:country": "SE",
					"visit:device": "Desktop",
					"visit:source": "Newsletter",
					"visit:utm_campaign": "Autumn",
					"event:goal": "Outbound Link: Click",
				};
				return {
					dimensions: query.dimensions.map((d) => labels[d]),
					metrics: query.metrics.map((m) => counts[m]),
				};
			});
		json({
			query,
			results,
			meta: {
				imports_included: query.include.imports,
				total_rows: results.length,
			},
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		base: `http://127.0.0.1:${server.address().port}`,
		complete() {
			partial = false;
		},
		async stop() {
			if (server.listening)
				await new Promise((resolve) => server.close(resolve));
		},
	};
}

// No ambient credentials, real domain, stdin or user-supplied target.
// Only the disposable Playwright owner can provision a site for this flow.
export async function rehearse(stack, page) {
	const observed = await sample(page);
	await stack.signIn(page.context());
	async function api(path, body, method = "POST") {
		const r = await fetch(stack.origin + path, {
			method,
			headers: {
				...(await stack.headers()),
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
		});
		expect(r.ok, "sample provisioning").toBe(true);
		return r.status === 204 ? null : r.json();
	}
	const slug = `migration-${randomUUID().slice(0, 8)}`;
	const site = await api("/v1/sites", {
		name: "Nursery",
		slug,
		hostnames: [`${slug}.test`],
		time_zone: "UTC",
		settings: { analytics_mode: "extended", require_consent: true },
	});
	const field = { type: "string", description: "Stable code" };
	await api(
		`/v1/sites/${site.id}/tracking-plan`,
		{
			page_properties: { page_id: field },
			events: {
				outbound_click: {
					description: "Order",
					properties: { page_id: field, link_id: field },
				},
			},
		},
		"PUT",
	);
	const access = await api("/v1/keys", {
		site_id: site.id,
		name: "Migration",
		scopes: ["read", "manage"],
	});
	const secret = randomUUID();
	const provider = await plausible(secret);
	const owner = randomUUID();
	const map = {
		version: 1,
		source: domain,
		target: slug,
		site_id: site.id,
		zone: "UTC",
		pages: paths.map((path, i) => {
			const interval = { from: dates[i], until: dates[i + 1] };
			return {
				owner,
				path,
				...interval,
				page_id: "p_01",
				state: "direct",
				links: [
					{
						...interval,
						destination: destinations[i],
						link_id: "l_02",
						state: "live",
					},
				],
			};
		}),
	};
	let remaining = 0,
		offline = false;
	const env = {
		METRICS_URL: stack.origin,
		METRICS_API_KEY: access.key,
		PLAUSIBLE_API_KEY: secret,
	};
	async function cli(args, expected = 0) {
		let out = "",
			err = "",
			leak = false;
		const code = await run([...args, "--json"], {
			env,
			input: async () => JSON.stringify(map),
			out: (s) => {
				out += s;
			},
			err: (s) => {
				err += s;
			},
			fetch: async (req) => {
				const url = new URL(req.url);
				const metrics = url.origin === stack.origin;
				const body = await req.clone().text();
				const text = JSON.stringify([req.url, Array.from(req.headers), body]);
				if (
					(!metrics && (offline || url.origin !== provider.base)) ||
					text.includes(owner) ||
					text.includes(metrics ? secret : access.key)
				) {
					leak = true;
					throw new Error("Unapproved transfer");
				}
				const response = await fetch(req);
				if (
					metrics &&
					remaining &&
					url.pathname.endsWith("/chunks") &&
					response.ok &&
					--remaining === 0
				) {
					await response.arrayBuffer();
					throw new Error("Lost response");
				}
				return response;
			},
		});
		expect(
			leak ||
				[owner, secret, access.key, ...paths, ...destinations].some((t) =>
					(out + err).includes(t),
				),
			"private input crossed a boundary",
		).toBe(false);
		expect(code, args[1] === "plausible" ? args[2] : "query").toBe(expected);
		return out ? JSON.parse(out) : null;
	}
	const source = [
		"--base",
		provider.base,
		"--site",
		domain,
		"--time-zone",
		"UTC",
		"--from",
		dates[0],
		"--to",
		dates[1],
	];
	const options = [
		...source,
		"--target",
		slug,
		"--imports",
		"exclude",
		"--cutoff",
		dates[2],
		"--mapping",
	];
	const target = ["--target-id", site.id];
	const migrate = (verb, args, expected) =>
		cli(["migrate", "plausible", verb, ...args], expected);
	const status = (id) => migrate("status", [...target, "--import-id", id]);
	const stage = (plan) => [...options, ...target, "--plan", plan.fingerprint];
	const revision = (plan, id) => [...stage(plan), "--import-id", id];
	try {
		const inspection = await migrate("inspect", source);
		expect(inspection.api).toBe("v2");
		expect(inspection.zone_source).toBe("provider");
		expect(inspection.reports.outbound.status).toBe("readable");
		const partial = await migrate("plan", options);
		const staged = await migrate("apply", [...stage(partial), "--confirm"]);
		const failed = await migrate("verify", revision(partial, staged.id), 1);
		expect((await status(staged.id)).active_id).toBeNull();

		provider.complete();
		const full = await migrate("plan", options);
		const apply = [...stage(full), "--confirm"];
		remaining = 3;
		await migrate("apply", apply, 3);
		const lost = await migrate("status", [
			...target,
			"--plan",
			full.fingerprint,
		]);
		expect(lost.state).toBe("staging");
		expect(lost.stored).toBe(3);
		expect((await migrate("verify", revision(full, lost.id), 1)).reason).toBe(
			"interrupted",
		);
		const resumed = await migrate("apply", apply);
		expect(resumed.id === lost.id).toBe(true);
		const again = await migrate("apply", apply);
		const ready = await status(lost.id);
		expect(ready.state).toBe("ready");
		expect(ready.active_id).toBeNull();
		const current = revision(full, lost.id);
		const check = await migrate("verify", current);
		expect(check.ready).toBe(true);
		expect(check.scope).toBe("mapped");
		await migrate("activate", [...current, "--confirm"]);
		expect((await status(lost.id)).state).toBe("active");

		// The application confirms a corrected start for the first alias.
		// The selected days are unchanged but the old approval no longer applies.
		map.pages[0].from = "2026-09-30";
		const changed = await migrate("verify", current, 1);
		await migrate("activate", [...current, "--confirm"], 1);
		expect((await status(lost.id)).state).toBe("active");
		const fresh = await migrate("plan", options);
		expect(fresh.fingerprint !== full.fingerprint).toBe(true);
		const refresh = await migrate("apply", [...stage(fresh), "--confirm"]);
		expect((await status(refresh.id)).active_id === lost.id).toBe(true);
		const revised = revision(fresh, refresh.id);
		expect((await migrate("verify", revised)).ready).toBe(true);
		await migrate("activate", [...revised, "--confirm"]);
		await provider.stop();
		offline = true;
		delete env.PLAUSIBLE_API_KEY;
		const overview = [
			"query",
			"overview",
			site.id,
			"--from",
			dates[0],
			"--to",
			dates[1],
		];
		const imported = [
			...overview,
			"--history",
			"imported",
			"--page-id",
			"p_01",
		];
		const views = await cli([...imported, "--metrics", "pageviews"]);
		const links = await cli([
			...imported,
			"--link-id",
			"l_02",
			"--metrics",
			"events",
			"--filter",
			"event_name:eq:outbound_click",
		]);
		expect(links.history.allocation).toBe("mapped_only");
		await page.goto(
			stack.origin +
				"/s/" +
				slug +
				"?from=" +
				dates[0] +
				"&to=" +
				dates[1] +
				"&history=imported",
		);
		const headline = page.getByTestId("headline-pageviews");
		await expect(headline).toHaveText("12");
		const dashboardViews = Number(await headline.textContent());
		async function rollback(id, mode) {
			const args = [...target, "--import-id", id, ...mode];
			const preview = await migrate("rollback", args);
			expect((await status(id)).state).toBe("active");
			await migrate("rollback", [
				...args,
				"--preview",
				preview.preview,
				"--confirm",
			]);
		}
		await rollback(refresh.id, ["--restore", lost.id]);
		expect((await status(lost.id)).state).toBe("active");
		await rollback(lost.id, ["--native"]);
		expect((await status(lost.id)).active_id).toBeNull();
		const native = await cli([
			...overview,
			"--history",
			"combined",
			"--metrics",
			"pageviews",
		]);
		const removed = await migrate("remove", [
			...target,
			"--import-id",
			refresh.id,
		]);
		return {
			...observed,
			missingDays: partial.reports.device.missing_days,
			rejectedPartial: failed.ready === false && failed.reason === "incomplete",
			rejectedOldMapping:
				changed.ready === false && changed.reason === "different",
			replayed: resumed.duplicates,
			stable:
				again.id === lost.id &&
				ready.stored === ready.expected &&
				again.duplicates === again.chunks &&
				again.chunks > 0,
			mappedPages: check.reports.page.rows,
			mappedLinks: full.mapping.links.mapped,
			offlineViews: views.metrics.pageviews,
			offlineClicks: links.metrics.events,
			dashboardViews,
			nativeAfterRollback: native.metrics.pageviews,
			removalPreviewOnly:
				!!removed.preview && (await status(refresh.id)).state === "inactive",
		};
	} finally {
		await provider.stop();
		await api(`/v1/keys/${access.id}`, undefined, "DELETE");
		await api(`/v1/sites/${site.id}`, { archived: true }, "PATCH");
	}
}
