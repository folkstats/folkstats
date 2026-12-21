import { randomUUID } from "node:crypto";
import { profiles } from "../examples/page-report/report.mjs";

export const hostile = "<img src=x onerror=alert(1)> & Co.";
export function fixture() {
	const key = randomUUID();
	const calls = [];
	const siteId = randomUUID();
	const pages = profiles();
	const passwords = new Map([
		["fern", randomUUID()],
		["moss", randomUUID()],
	]);
	const send = async (url, init) => {
		const body = JSON.parse(init.body);
		const path = new URL(url).pathname;
		calls.push({
			body,
			path,
			method: init.method,
			authenticated: init.headers.authorization === `Bearer ${key}`,
			redirect: init.redirect,
		});
		const date = body.range.preset ? "2026-10-25" : body.range.to;
		const days = body.range.preset
			? Number.parseInt(body.range.preset, 10)
			: 1 + (Date.parse(date) - Date.parse(body.range.from)) / 86400000;
		const labels = Array.from({ length: days }, (_, i) =>
			new Date(Date.parse(date) + (i + 1 - days) * 86400000)
				.toISOString()
				.slice(0, 10),
		);
		const fern = body.filters[0].value === "p_01";
		const points = labels.map((label, i) => ({
			label,
			metrics: {
				visitors: fern ? [4, 9, 10, 7, 14, 16, 11][i % 7] : 1,
				pageviews: fern ? [6, 11, 13, 9, 22, 18, 14][i % 7] : 1,
			},
		}));
		const metrics = {
			visitors: fern ? 68 : 1,
			pageviews: points.reduce((a, p) => a + p.metrics.pageviews, 0),
		};
		const common = {
			site_id: siteId,
			range: { from_date: labels[0], to_date: date, time_zone: "Europe/Oslo" },
			visitor_id: "private-id",
			revenue: "private-money",
		};
		if (path.endsWith("/totals"))
			return Response.json({
				...common,
				metrics: body.metrics.includes("events")
					? { events: fern ? 25 : 1, visitors: fern ? 12 : 1 }
					: metrics,
			});
		if (path.endsWith("/timeseries"))
			return Response.json({ ...common, points, interval: "day" });
		const { dimension, limit, offset } = body;
		const names = {
			source: fern
				? ["Search", "Newsletter", hostile, "Direct", "Community", "Reader"]
				: ["Moss private"],
			country: ["NO", "DE", "US"],
			device: ["Desktop", "Mobile", "Tablet"],
			event_property: fern ? ["l_01", "l_02"] : ["l_03"],
		}[dimension];
		const rows = names.slice(offset, offset + limit).map((value, i) => ({
			value,
			metrics:
				dimension === "event_property"
					? { events: fern ? [17, 8][i] : 1, visitors: fern ? [10, 6][i] : 1 }
					: { visitors: [22, 16, 12, 8, 7][i] },
			raw: "private-data",
		}));
		return Response.json({
			...common,
			dimension,
			property_key: body.property_key ?? null,
			offset,
			limit,
			rows,
			has_more: names.length > offset + limit,
		});
	};
	return {
		calls,
		options: {
			origin: "http://127.0.0.1:1",
			key,
			siteId,
			pages,
			passwords,
			send,
		},
	};
}
