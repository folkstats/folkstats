import { setTimeout as wait } from "node:timers/promises";
import { inTurns } from "../timing/helpers.mjs";
import { buildRequests, windowDates } from "../timing/requests.mjs";
import { ingestPass } from "./score.mjs";

export function reports({ id: siteId, actors }, end, ask) {
	const range = windowDates(end, 30);
	const details = { siteId, ...range };
	const { lines } = buildRequests(details);
	const overview = lines.find((r) => r.name === "overview_load");
	const summary = lines.find((r) => r.name === "sites_summary");
	const funnel = buildRequests({ ...details, funnel: true });
	const post = (path, body) =>
		ask({ method: "POST", path: `/v1/sites/${siteId}/query/${path}`, body });
	return {
		setup: funnel.setup,
		queries: {
			async overview() {
				const totals = await ask(overview.first);
				const [live, chart, channels, pages] = await inTurns(
					overview.turns.limit,
					overview.turns.requests.map((req) => () => ask(req)),
				);
				return (
					totals?.metrics?.visitors === actors &&
					Number.isInteger(live?.visitors) &&
					chart?.points?.length > 0 &&
					channels?.rows?.length > 0 &&
					pages?.rows?.length > 0
				);
			},
			async funnel() {
				return funnel.check(await ask(funnel.lines[0].request)) !== null;
			},
			async revenue() {
				const result = await post("revenue/breakdown", {
					range,
					dimension: "channel",
					touch: "first",
				});
				return (
					result?.rows?.reduce((n, row) => n + row.purchases, 0) ===
					actors / 100
				);
			},
			async journey() {
				const result = await post("journey", {
					type: "user",
					actor: "buyer-100",
				});
				return ["session", "revenue"].every((kind) =>
					result?.items?.some((item) => item.kind === kind),
				);
			},
			async sites() {
				const data = await ask(summary.request);
				return (
					data?.sites?.length === 20 && data.totals?.previous_pageviews > 0
				);
			},
		},
	};
}

export async function request(url, options) {
	try {
		const response = await fetch(url, {
			...options,
			signal: AbortSignal.timeout(30000),
			redirect: "error",
		});
		return { status: response.status, text: await response.text() };
	} catch {
		return { status: 0, text: "" };
	}
}

// Keep the load driver outside the shared CPU budget. Issue on the clock,
// not in response to the last answer. Count only flushed rows as throughput.
export async function ingest(origin, headers, sites, counters, sample) {
	const statuses = {},
		traffic = [],
		pages = [],
		memory = [];
	let dashboards = 0;
	const send = async (site) => {
		const { status } = await request(`${origin}/api/event`, {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent":
					"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36",
			},
			body: JSON.stringify({
				site: site.siteKey,
				type: "pageview",
				consent: true,
				url: `https://${site.hostnames[0]}/sizing`,
			}),
		});
		statuses[status] = (statuses[status] ?? 0) + 1;
	};
	const dashboard = async () => {
		const { status, text } = await request(`${origin}/`, { headers });
		if (status === 200 && text.includes(`/s/${sites[0].slug}`)) dashboards++;
	};
	const start = performance.now();
	for (let i = 0; i < 6000; i++) {
		await wait(Math.max(0, start + i * 10 - performance.now()));
		traffic.push(send(sites[i % sites.length]));
		if (i % 500 === 0) pages.push(dashboard());
		if (i % 500 === 250) memory.push(sample().catch(() => ({})));
	}
	await Promise.all(traffic);
	// Event batches and drop counters flush on separate one-second timers.
	await wait(2200);
	const { stored, drops } = counters();
	const seconds = (performance.now() - start) / 1000;
	await Promise.all(pages);
	const data = {
		statuses,
		accepted: statuses[202] ?? 0,
		dashboards,
		memory: await Promise.all(memory),
		stored,
		drops,
		seconds,
		rate: stored / seconds,
	};
	return { ...data, pass: ingestPass(data) };
}
