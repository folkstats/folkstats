// Server-side application records. Keep page and placement ids stable.
// A rename changes path only. Path is never used as a report filter.
export function profiles() {
	return new Map([
		[
			"p_01",
			{
				owner: "fern",
				name: "Fern",
				path: "/profiles/fern-renamed",
				links: new Map([
					["l_01", "Main profile"],
					["l_02", "Booking"],
				]),
			},
		],
		[
			"p_02",
			{
				owner: "moss",
				name: "Moss",
				path: "/profiles/moss",
				links: new Map([
					["l_03", "Moss journal"],
					["l_04", "Contact"],
				]),
			},
		],
	]);
}
const DAY = 86400000;
function calendar(value) {
	return (
		typeof value === "string" &&
		/^(20\d\d|2100)-\d\d-\d\d$/.test(value) &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString().slice(0, 10) === value
	);
}
function days(from, to) {
	return (Date.parse(to) - Date.parse(from)) / DAY + 1;
}
function selection(params) {
	const allowed = ["range", "from", "to", "sources"];
	for (const key of params.keys()) {
		if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
	}
	const page = params.get("sources") ?? "1";
	if (!/^[1-9]\d{0,2}$/.test(page) || Number(page) > 200) return null;
	const offset = (Number(page) - 1) * 5;
	const from = params.get("from"),
		to = params.get("to");
	if (from !== null || to !== null) {
		if (
			params.has("range") ||
			!calendar(from) ||
			!calendar(to) ||
			from > to ||
			days(from, to) > 366
		)
			return null;
		return { range: { from, to }, offset };
	}
	const preset = params.get("range") ?? "7d";
	return ["7d", "30d"].includes(preset) ? { range: { preset }, offset } : null;
}

// A slot spans reading and validating the answer. Reject excess backlog
// rather than creating an unbounded queue on a busy application.
function slots(parallel) {
	const queue = [];
	let active = 0;
	return async (job) => {
		if (active < parallel) active++;
		else {
			if (queue.length >= 64) return { status: "busy" };
			await new Promise((resolve) => queue.push(resolve));
		}
		try {
			return await job();
		} finally {
			const next = queue.shift();
			if (next) next();
			else active--;
		}
	};
}

function count(n) {
	if (!Number.isSafeInteger(n) || n < 0)
		throw new Error("Missing or invalid count.");
	return n;
}
function traffic(metrics) {
	return { visitors: count(metrics.visitors), views: count(metrics.pageviews) };
}
function actions(metrics) {
	return { clicks: count(metrics.events), clickers: count(metrics.visitors) };
}
function trend(data, from, to) {
	if (
		data.interval !== "day" ||
		!Array.isArray(data.points) ||
		data.points.length !== days(from, to)
	)
		throw new Error("Incomplete daily series.");
	return {
		daily: data.points.map(({ label, metrics }, index) => {
			if (!calendar(label) || days(from, label) !== index + 1)
				throw new Error("Unexpected bucket.");
			return { day: label, ...traffic(metrics) };
		}),
	};
}
function breakdown(data, body, links) {
	const { dimension, limit, offset } = body;
	if (
		data.dimension !== dimension ||
		data.property_key !== (body.property_key ?? null) ||
		data.offset !== offset ||
		data.limit !== limit ||
		!Array.isArray(data.rows) ||
		data.rows.length > limit ||
		typeof data.has_more !== "boolean" ||
		(data.has_more && (links || data.rows.length !== limit))
	)
		throw new Error("Incomplete breakdown.");
	const seen = new Set();
	const rows = data.rows.map(({ value, metrics }) => {
		if (seen.has(value) || (value !== null && typeof value !== "string"))
			throw new Error("Unexpected label.");
		seen.add(value);
		if (links) {
			if (!links.has(value)) throw new Error("Unknown placement.");
			return { label: links.get(value), ...actions(metrics) };
		}
		return { label: value, visitors: count(metrics.visitors) };
	});
	if (links) return { rows };
	const result = { rows, more: data.has_more };
	if (dimension === "country") {
		const lookup = data.country_lookup?.status;
		result.lookup = ["current", "stale", "unconfigured"].includes(lookup)
			? lookup
			: "unknown";
	}
	return result;
}

function readRange(answer, requested) {
	const { from_date: from, to_date: to, time_zone: zone } = answer;
	if (!calendar(from) || !calendar(to) || typeof zone !== "string" || !zone)
		throw new Error("Invalid dates.");
	if (
		requested.preset
			? days(from, to) !== Number.parseInt(requested.preset, 10)
			: requested.from !== from || requested.to !== to
	)
		throw new Error("Wrong range.");
	return { from, to, zone };
}

function client({ origin, siteId, key, parallel = 2, send = fetch }) {
	if (!URL.canParse(origin)) throw new Error("Check the Folkstats origin.");
	const url = new URL(origin);
	if (
		(url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
			)) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/" ||
		!key ||
		!/^[a-f0-9-]{36}$/i.test(siteId)
	)
		throw new Error("Check the Folkstats origin, site id and read key.");
	if (!Number.isInteger(parallel) || parallel < 1 || parallel > 32)
		throw new Error("Invalid concurrency.");
	const run = slots(parallel);
	return (route, body, project) =>
		run(async () => {
			try {
				const response = await send(
					`${url.origin}/v1/sites/${siteId}/query/${route}`,
					{
						method: "POST",
						headers: {
							authorization: `Bearer ${key}`,
							"content-type": "application/json",
						},
						redirect: "error",
						signal: AbortSignal.timeout(10000),
						body: JSON.stringify(body),
					},
				);
				if (response.status === 503 || response.status === 504) {
					await response.body?.cancel();
					return { status: response.status === 503 ? "busy" : "timeout" };
				}
				const data = await response.json();
				if (
					response.status === 400 &&
					["device", "country"].includes(body.dimension) &&
					data.error?.code === "validation_failed" &&
					data.error.fields?.includes("dimension")
				)
					return { status: "unsupported" };
				if (!response.ok || data.site_id !== siteId)
					return { status: "unavailable" };
				const result = project(data, readRange(data.range, body.range));
				if (JSON.stringify(result).includes(key))
					return { status: "unavailable" };
				return { status: "ok", ...result };
			} catch (error) {
				return {
					status: error?.name === "TimeoutError" ? "timeout" : "unavailable",
				};
			}
		});
}

async function collect(ask, id, links, selection) {
	const filters = [
		{
			dimension: "event_property",
			property_key: "page_id",
			operator: "eq",
			value: id,
		},
	];
	const metrics = ["visitors", "pageviews"];
	// Pin the remaining reads to the exact local days resolved by Folkstats.
	const total = await ask(
		"totals",
		{ range: selection.range, metrics, filters },
		(data, dates) => ({ ...dates, ...traffic(data.metrics) }),
	);
	if (total.status !== "ok") return total;
	const { from, to, zone } = total;
	const range = { from, to };
	const outbound = {
		range,
		metrics: ["events", "visitors"],
		filters: [
			...filters,
			{ dimension: "event_name", operator: "eq", value: "outbound_click" },
			{
				dimension: "event_property",
				property_key: "link_id",
				operator: "in",
				values: [...links.keys()],
			},
		],
	};
	const query = (route, body, project) =>
		ask(route, body, (data, dates) => {
			if (dates.zone !== zone) throw new Error("Site zone changed.");
			return project(data);
		});
	const ranked = (dimension, offset = 0) => {
		const body = {
			dimension,
			range,
			metrics: ["visitors"],
			filters,
			limit: 5,
			offset,
			sort_by: "visitors",
			direction: "desc",
		};
		return query("breakdown", body, (data) => breakdown(data, body));
	};
	const placements = {
		...outbound,
		dimension: "event_property",
		property_key: "link_id",
		limit: links.size,
		offset: 0,
		sort_by: "events",
		direction: "desc",
	};
	const [series, sources, countries, devices, clicks, byLink] =
		await Promise.all([
			query(
				"timeseries",
				{ range, metrics, filters, interval: "day" },
				(data) => trend(data, from, to),
			),
			ranked("source", selection.offset),
			ranked("country"),
			ranked("device"),
			query("totals", outbound, (data) => actions(data.metrics)),
			query("breakdown", placements, (data) =>
				breakdown(data, placements, links),
			),
		]);
	const sections = [series, sources, countries, devices, clicks, byLink];
	return {
		...total,
		status: sections.every((section) => section.status === "ok")
			? "ok"
			: "partial",
		daily: series.daily ?? null,
		dailyStatus: series.status,
		sources,
		countries,
		devices,
		clicks,
		links: byLink,
	};
}

/** One instance per backend, with its own immutable Folkstats configuration.
 * The application supplies the authenticated owner, never the URL. */
export function createReports(options) {
	const { pages, siteId, cacheMs = 0, now = Date.now } = options;
	if (!Number.isInteger(cacheMs) || cacheMs < 0 || cacheMs > 15000)
		throw new Error("Invalid cache lifetime.");
	const ask = client(options);
	const cache = new Map();
	return async function read(owner, id, params) {
		const page = pages.get(id);
		if (!owner || !page || page.owner !== owner) return { status: "missing" };
		const selected = selection(params);
		if (!selected) return { status: "invalid" };
		const links = new Map(page.links);
		if (!links.size || links.size > 50) return { status: "unavailable" };
		const fingerprint = () =>
			JSON.stringify([
				siteId,
				owner,
				id,
				page.name,
				page.path,
				[...page.links],
				selected,
			]);
		const key = fingerprint();
		const hit = cache.get(key);
		const started = now();
		if (hit && hit.until > started) {
			if (!selected.range.preset) return structuredClone(hit.report);
			const local = new Intl.DateTimeFormat("en-CA", {
				timeZone: hit.report.zone,
			});
			if (local.format(hit.started) === local.format(started))
				return structuredClone(hit.report);
		}
		const report = await collect(ask, id, links, selected);
		// An owner or the visible placements may have changed during the reads.
		if (pages.get(id) !== page || page.owner !== owner || fingerprint() !== key)
			return { status: "missing" };
		if (cacheMs && report.status === "ok") {
			cache.delete(key);
			if (cache.size >= 128) cache.delete(cache.keys().next().value);
			cache.set(key, {
				started,
				until: started + cacheMs,
				report: structuredClone(report),
			});
		}
		return report;
	};
}
