// #115. The example runs on loopback. Only its collector and the database
// are doubles. Replay one session per isolated site, one flush per view.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { judge, VERSION } from "../apps/server/dist/bots/scoring.js";
import { acceptEvent, ingest } from "../apps/server/dist/ingest.js";
import {
	fakeSiteStore,
	fakeStore,
	writeThrough,
} from "../apps/server/dist/test-helpers.js";
import { createVisitorResolver } from "../apps/server/dist/visitors.js";
import { loadRecordings, result } from "../scripts/bots/bench.mjs";
import { expect } from "./fixtures.mjs";

async function replay(origin, views) {
	const sites = fakeSiteStore("extended");
	const site = await sites.create({
		name: "Bench",
		slug: "bench",
		hostnames: ["127.0.0.1"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {
			traffic_rules: [{ name: "e2e", action: "internal", marker: "e2e-run" }],
		},
	});
	const store = fakeStore();
	const sink = writeThrough(store);
	const visitors = createVisitorResolver({ store });
	const pages = [];
	let automation = 0;
	let reasons = [];
	for (const { at, body, report, userAgent } of views) {
		const deps = {
			sites,
			sink,
			visitors,
			now: () => new Date(Date.UTC(2026, 0, 1, 12) + at - views[0].at),
		};
		assert.equal(new URL(body.url).origin, origin);
		let drop;
		if (report) {
			const { address, user_agent: userAgent } = body;
			drop = await acceptEvent(
				site,
				{
					siteKey: site.siteKey,
					type: "pageview",
					url: body.url,
					name: null,
					referrer: null,
					clickId: false,
					properties: {},
					consent: body.consent === true,
				},
				{
					origin: "request",
					address,
					userAgent,
					client: { address, userAgent },
					headers: new Headers(),
					gpc: body.gpc === true,
				},
				deps,
			);
		} else {
			drop = await ingest(
				new Request(`${origin}/api/event`, {
					method: "POST",
					headers: { "user-agent": userAgent, "content-type": "text/plain" },
					body: JSON.stringify({ ...body, site: site.siteKey }),
				}),
				deps,
				"203.0.113.8",
			);
		}
		assert.equal(drop, null);
		await sink.settled();
		if (body.marker === "e2e-run") {
			assert.equal(store.events.length, 0);
			continue;
		}
		const event = store.events[pages.length];
		assert.equal(event?.type, "pageview");
		assert.ok(event.scoring);
		assert.equal(store.sessions.size, 1);
		pages.push({ at: event.receivedAt.getTime(), path: event.path });
		if (event.automation?.length) automation = 1;
		// Same judge as Postgres. Model a tracked site with a single visit and
		// retain the first verdict, including one reached before the last view.
		if (!reasons.length)
			reasons = judge(
				{
					pages,
					sessions: 1,
					requestsOnly: report === true,
					runsScript: true,
					automation,
				},
				event.scoring,
			);
	}
	return reasons;
}

// One circuit of every link from home, then repeat. Follow only the
// example's literal paths and never a redirect. Private is not reported.
async function http(origin, collector, rounds) {
	collector.clear();
	const paths =
		rounds === 1
			? ["/", "/pricing"]
			: ["/", "/pricing", "/pricing?plan=pro", "/private/area"];
	for (let i = 0; i < paths.length * rounds; i++) {
		const path = paths[i % paths.length];
		const response = await fetch(origin + path, {
			redirect: "error",
			headers: { "x-real-ip": "203.0.113.8" },
		});
		assert.equal(response.status, 200);
		const html = await response.text();
		if (i < paths.length)
			for (const link of i === 0
				? ["/pricing", "/private/area"]
				: i === 3
					? ["/"]
					: ["/", "/pricing?plan=pro"])
				assert.ok(html.includes(`href="${link}"`));
		await wait(100);
	}
	await expect
		.poll(() => collector.reports.length)
		.toBe(rounds === 1 ? 2 : rounds * 3);
	assert.equal(collector.events().length, 0);
	return collector.reports.map(({ at, body }) => ({ at, body, report: true }));
}

async function chromium(page, origin, collector, delays) {
	collector.clear();
	await page.goto(origin);
	await collector.waitFor((e) => e.type === "pageview");
	for (const [i, ms] of delays.entries()) {
		if (ms) await wait(ms);
		await page.click(i % 2 ? "#to-home" : "#to-pricing");
		await collector.waitFor((e) => e.type === "pageview", i + 2);
	}
	const views = collector.received
		.filter((r) => r.method === "POST")
		.map(({ at, text, userAgent }) => ({
			at,
			body: JSON.parse(text),
			userAgent,
		}));
	assert.equal(views.length, delays.length + 1);
	assert.ok(views[0].body.automation?.includes("webdriver"));
	return views;
}

export async function runBench({ site, page, browser, collector, full }) {
	const rows = [];
	const add = async (name, type, views) => {
		const reasons = await replay(site, views);
		rows.push({
			name,
			type,
			outcome: result(type, reasons.length > 0),
			reasons: reasons.join(", "),
		});
	};
	await add("HTTP sample", "scripted", await http(site, collector, 1));
	await add("steady HTTP crawl", "scripted", await http(site, collector, 21));
	const fast = await chromium(page, site, collector, Array(61).fill(0));
	await add("headless Chromium", "scripted", fast);
	// A marker with an internal traffic rule excludes a test entirely. Do
	// not use it to force a classification for the measured sessions.
	await replay(site, [
		{ ...fast[0], body: { ...fast[0].body, marker: "e2e-run" } },
	]);
	if (full) {
		const slow = await chromium(page, site, collector, [2200, 4100, 1700]);
		await add("slow Chromium", "scripted", slow);
		await add(
			"no flag replay",
			"scripted",
			fast.map((view) => ({
				...view,
				body: { ...view.body, automation: undefined },
			})),
		);
	}
	const fixture = (name, type, { pages, automation = [] }) =>
		add(
			name,
			type,
			pages.map(([at, path], i) => ({
				at,
				userAgent: "Example/1",
				body: {
					type: "pageview",
					url: site + path,
					...(i === 0 && automation.length ? { automation } : {}),
				},
			})),
		);
	await fixture("synthetic navigation", "synthetic", {
		pages: [
			[0, "/"],
			[8500, "/pricing"],
			[33200, "/"],
		],
	});
	await fixture("synthetic refresh", "synthetic", {
		pages: Array.from({ length: 20 }, (_, i) => [i * 3000, "/"]),
	});
	const recordings = loadRecordings(
		fileURLToPath(new URL("../scripts/bots/human/", import.meta.url)),
	);
	for (const [i, recording] of recordings.entries())
		await fixture(`session ${i + 1}`, "recorded", recording);
	console.log(
		"Bench",
		new Date().toISOString().slice(0, 10),
		"rules",
		VERSION,
		"Chromium",
		browser.version(),
	);
	console.log("| Visit | Source | Outcome | Signs |");
	console.log("| --- | --- | --- | --- |");
	for (const row of rows)
		console.log(
			`| ${row.name} | ${row.type} | ${row.outcome} | ${row.reasons || "—"} |`,
		);
	if (!recordings.length)
		console.log("Recorded human sessions: none. False positives unmeasured.");
	return rows;
}
