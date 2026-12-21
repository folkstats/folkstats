import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { windowDates } from "../timing/requests.mjs";
import { complete, judge, mix, phases } from "./judge.mjs";
import { drive, expected, pages } from "./workload.mjs";

async function http(url, init) {
	const start = performance.now();
	try {
		const response = await fetch(url, {
			...init,
			redirect: "error",
			signal: AbortSignal.timeout(30000),
		});
		const body = await response.json().catch(() => null);
		return { status: response.status, body, ms: performance.now() - start };
	} catch (error) {
		return {
			status: error.name === "TimeoutError" ? 504 : 0,
			body: null,
			ms: performance.now() - start,
		};
	}
}

async function withApp(options, run) {
	const child = fork(new URL("./application.mjs", import.meta.url), [], {
		silent: true,
		env: {},
	});
	async function exchange(value) {
		const signal = AbortSignal.timeout(30000);
		const result = Promise.race([
			once(child, "message", { signal }),
			once(child, "exit", { signal }).then(() => {
				throw new Error("Example exited");
			}),
		]);
		child.send(value);
		return (await result)[0];
	}
	try {
		const { origin } = await exchange(options);
		const report = (r) => {
			const password = options.logins.find(([name]) => name === r.owner)[1];
			const encoded = Buffer.from(`${r.owner}:${password}`).toString("base64");
			return http(origin + r.path, {
				headers: {
					authorization: `Basic ${encoded}`,
					accept: "application/json",
				},
			});
		};
		const data = await run(report);
		return { ...data, ...(await exchange("stop")) };
	} finally {
		child.kill();
	}
}

function liveTraffic({ origin, siteId, key }, siteKey, end) {
	const range = windowDates(end, 30);
	return {
		async collect() {
			const result = await http(`${origin}/api/event`, {
				method: "POST",
				headers: {
					"content-type": "text/plain",
					"user-agent":
						"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
				},
				body: JSON.stringify({
					site: siteKey,
					type: "pageview",
					consent: true,
					url: "https://profiles.test/live",
					properties: { page_id: "p_01" },
				}),
			});
			return result.status === 202;
		},
		async totals() {
			const { status, body, ms } = await http(
				`${origin}/v1/sites/${siteId}/query/totals`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${key}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({ range, metrics: ["pageviews", "visitors"] }),
				},
			);
			return {
				status,
				ms,
				correct:
					body?.metrics?.pageviews === 276 * 30 &&
					body.metrics.visitors === 276 * 30,
			};
		},
	};
}

export function validateSerial(r, b) {
	if (!complete(r, b)) return false;
	const { views, visitors, clicks } = expected(r);
	// Odd placements are primary. A visitor on the quiet page starts
	// with secondary yesterday, then primary two days ago, and so on.
	const links = [...pages().get(r.id).links];
	const labels = links.map(([, label]) => label);
	const sources = links.map(([id]) => `source-${Number(id.slice(2))}.test`);
	const split = (n, i) => (i === 0 ? Math.floor(n / 2) : Math.ceil(n / 2));
	const matches = (group, names) =>
		!group.more &&
		group.rows.length === 2 &&
		names.every((label, i) =>
			group.rows.some(
				(row) => row.label === label && row.visitors === split(visitors, i),
			),
		);
	return (
		matches(b.devices, ["desktop", "mobile"]) &&
		matches(b.countries, ["NO", "DE"]) &&
		matches(b.sources, sources) &&
		b.views === views &&
		b.visitors === visitors &&
		b.clicks.clicks === clicks &&
		b.clicks.clickers === clicks &&
		b.daily.every(
			(d) => d.views === views / r.days && d.visitors === visitors / r.days,
		) &&
		b.links.rows.length === 2 &&
		labels.every((label, i) =>
			b.links.rows.some(
				(row) =>
					row.label === label &&
					row.clickers === row.clicks &&
					row.clicks === split(clicks, i),
			),
		) &&
		b.links.rows.reduce((sum, row) => sum + row.clicks, 0) === clicks
	);
}

export async function deniedForOtherOwner(report, last) {
	const denied = await report({
		...last,
		owner: last.owner === "fern" ? "moss" : "fern",
	});
	return denied.status === 404 && denied.body?.status === "missing";
}

export async function measure(options, siteKey, end, counters) {
	const requests = mix(end);
	const serial = new Map();
	const result = { phases: [] };
	result.baseline = await withApp(
		{ ...options, parallel: 1, cacheMs: 0 },
		async (report) => {
			const samples = [];
			for (const r of requests) {
				if (serial.has(r.path)) continue;
				const { status, body, ms } = await report(r);
				if (status !== 200 || !validateSerial(r, body)) {
					console.error(
						`Invalid reference for ${r.id} (${r.days}d, HTTP ${status})`,
					);
					throw new Error();
				}
				serial.set(r.path, body);
				samples.push({
					path: r.path,
					ms,
					views: body.views,
					visitors: body.visitors,
					links: body.links.rows,
				});
			}
			return { samples };
		},
	);
	const background = liveTraffic(options, siteKey, end);
	for (const phase of phases) {
		const before = counters();
		const data = await withApp({ ...options, ...phase }, async (report) => {
			const samples = await drive(requests, { report, ...background });
			return {
				...samples,
				ownerDenied: await deniedForOtherOwner(report, requests.at(-1)),
			};
		});
		// Both event batches and drop counters flush on a one-second timer.
		await wait(2200);
		const after = counters();
		const score = judge(requests, serial, {
			cacheMs: phase.cacheMs,
			...data,
			stored: after.stored - before.stored,
			drops: after.drops - before.drops,
		});
		result.phases.push({
			...phase,
			...score,
			elapsedMs: data.elapsedMs,
			site: data.site,
			upstream: data.statuses,
			calls: data.calls,
			requests: data.rows.map(({ path, status, ms, body }) => ({
				path,
				status,
				ms,
				dailyStatus: body?.dailyStatus,
				sections: Object.fromEntries(
					["sources", "countries", "devices", "links", "clicks"].map((k) => [
						k,
						body?.[k]?.status,
					]),
				),
			})),
		});
		console.log(phase.name, JSON.stringify(score));
	}
	result.pass = result.phases.every((p) => p.pass);
	return result;
}
