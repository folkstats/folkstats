import type {
	BreakdownAnswer,
	Change,
	SeriesAnswer,
	TotalsAnswer,
} from "./api/server";
import { formatInZone } from "./format";
import type { RevenueSeries } from "./revenue";

export function matches(
	totals: TotalsAnswer,
	data: SeriesAnswer | RevenueSeries | BreakdownAnswer,
) {
	return (
		data.site_id === totals.site_id &&
		data.range.from === totals.range.from &&
		data.range.to === totals.range.to &&
		data.range.time_zone === totals.range.time_zone
	);
}

/** Never zip independent series by local clock labels. A repeated hour can occur twice. */
export function netSeries(
	traffic: Pick<SeriesAnswer, "points" | "interval">,
	revenue: RevenueSeries,
) {
	const currency = revenue.base_currency;
	const amounts = revenue.points.map((point) =>
		point.currencies.find((entry) => entry.currency === currency),
	);
	if (
		!revenue.livemode ||
		revenue.interval !== traffic.interval ||
		revenue.touch !== "first" ||
		traffic.points.length !== revenue.points.length ||
		traffic.points.some(
			({ start, end }, i) =>
				start !== revenue.points[i]?.start || end !== revenue.points[i]?.end,
		) ||
		!amounts[0] ||
		amounts.some(
			(item) =>
				!item ||
				item.minor_unit_digits !== amounts[0]?.minor_unit_digits ||
				!Number.isSafeInteger(item.net_revenue),
		)
	)
		return null;
	const digits = amounts[0].minor_unit_digits;
	const values = amounts.flatMap((item) => (item ? [item.net_revenue] : []));
	const total = Number(values.reduce((acc, x) => acc + BigInt(x), 0n));
	if (!Number.isSafeInteger(total)) return null;
	return {
		currency,
		digits,
		values,
		total,
		others: revenue.points.some((p) =>
			p.currencies.some((item) => item.currency !== currency),
		),
		warnings: revenue.payment_warnings.length > 0,
	};
}

/**
 * Pair hourly points by local day offset, wall time and occurrence. The
 * server labels are local calendar values. The UTC suffix only makes the
 * subtraction independent of the dashboard host's own zone. A repeated
 * hour consumes a second match if one exists, otherwise it stays blank.
 */
export function comparisonPoints(answer: SeriesAnswer) {
	const previous = answer.comparison;
	if (!previous) return [];
	if (answer.interval !== "hour") return previous.points;
	const offset = (label: string, firstDay: string) =>
		Date.parse(`${label}Z`) - Date.parse(firstDay);
	const byHour = new Map<number, SeriesAnswer["points"]>();
	for (const point of previous.points) {
		const key = offset(point.label, previous.range.from_date);
		const matches = byHour.get(key) ?? [];
		matches.push(point);
		byHour.set(key, matches);
	}
	return answer.points.map((point) =>
		byHour.get(offset(point.label, answer.range.from_date))?.shift(),
	);
}

type Value = number | undefined | null;
type Key =
	| "visitors"
	| "goals"
	| "rate"
	| "pageviews"
	| "sessions"
	| "avg_session_duration"
	| "bounce_rate"
	| "net";
export interface SignalMetric {
	key: Key;
	label: string;
	value: Value;
	prior: Value;
	money?: { currency: string; digits: number };
}
type Args = {
	changes?: Pick<Change, "label" | "occurred_at">[];
	totals: TotalsAnswer;
	traffic: SeriesAnswer;
	revenue?: RevenueSeries | null;
	priorRevenue?: RevenueSeries | null;
	signup?: boolean;
	live?: boolean;
	compare?: boolean;
};
type Period = Pick<TotalsAnswer, "metrics" | "conversions">;

function values(period: Period | undefined | null, net?: number) {
	return {
		visitors: period?.metrics.visitors,
		goals: period?.conversions?.visitors,
		rate: period?.conversions?.rate,
		sessions: period?.metrics.sessions,
		avg_session_duration: period?.metrics.avg_session_duration,
		pageviews: period?.metrics.pageviews,
		bounce_rate: period?.metrics.bounce_rate,
		net,
	};
}

const dayLabel = new Intl.DateTimeFormat("en-US", {
	month: "short",
	day: "numeric",
	timeZone: "UTC",
});

// The axis spans the full local day, including short and long clock-change days.
// Only elapsed buckets can reach the renderer, table, or either vertical scale.
export function trafficValue({
	changes = [],
	totals,
	traffic,
	revenue,
	priorRevenue,
	signup = false,
	live = false,
	compare = true,
}: Args) {
	if (!matches(totals, traffic) || (live && traffic.interval !== "hour"))
		return null;
	const { range } = totals;
	const from = Date.parse(range.from),
		to = Date.parse(range.to);
	const until = live
		? Math.min(
				Date.parse(totals.freshness.as_of),
				Date.parse(traffic.freshness.as_of),
			)
		: to;
	if (!(to > from && until >= from && (!live || until < to))) return null;
	const fraction = (instant: number) => (instant - from) / (to - from);
	const current = traffic.points.filter(
		(point) => Date.parse(point.start) < until,
	);
	const prior = compare ? totals.comparison : null;
	const priorTraffic =
		prior &&
		traffic.comparison &&
		traffic.comparison.range.from === prior.range.from &&
		traffic.comparison.range.to === prior.range.to
			? traffic.comparison
			: null;
	const previous = priorTraffic ? comparisonPoints(traffic) : [];
	const amounts =
		revenue && matches(totals, revenue) ? netSeries(traffic, revenue) : null;
	const earlier =
		amounts &&
		priorTraffic &&
		priorRevenue?.site_id === totals.site_id &&
		priorRevenue.range.from === priorTraffic.range.from &&
		priorRevenue.range.to === priorTraffic.range.to &&
		priorRevenue.range.time_zone === range.time_zone
			? netSeries(priorTraffic, priorRevenue)
			: null;
	const priorAmounts =
		earlier &&
		earlier.currency === amounts?.currency &&
		earlier.digits === amounts.digits
			? earlier
			: null;
	const elapsed = amounts?.values.slice(0, current.length);
	const hasRevenue =
		amounts &&
		elapsed &&
		(elapsed.some((v) => v !== 0) || priorAmounts?.values.some((v) => v !== 0));
	const net = hasRevenue
		? Number(elapsed.reduce((acc, x) => acc + BigInt(x), 0n))
		: null;
	const money =
		amounts && net != null && Number.isSafeInteger(net)
			? { currency: amounts.currency, digits: amounts.digits }
			: undefined;
	const now = values(totals, net ?? undefined),
		before = values(prior, priorAmounts?.total);
	const labels = {
		visitors: "Visitors",
		goals: signup ? "Signups" : "Converted visitors",
		rate: signup ? "Signup rate" : "Goal rate",
		pageviews: "Page views",
		sessions: "Sessions",
		avg_session_duration: "Session duration",
		bounce_rate: "Bounce rate",
		net: "Net revenue",
	};
	const candidates: Key[] = totals.conversions
		? ["visitors", "goals", "rate", "pageviews", "sessions"]
		: ["visitors", "sessions", "pageviews", "bounce_rate"];
	const keys = candidates
		.filter((k) => now[k] !== undefined)
		.slice(0, money ? 3 : 4);
	if (money) keys.push("net");
	const additional: Key[] = live
		? []
		: ["sessions", "pageviews", "bounce_rate", "avg_session_duration"];
	const metrics: SignalMetric[] = [
		...keys,
		...additional.filter(
			(key) => !keys.includes(key) && now[key] !== undefined,
		),
	].map((key) => ({
		key,
		label: labels[key],
		value: now[key],
		prior: before[key],
		...(key === "net" && { money }),
	}));
	const bars =
		metrics.find((m) => m.key === "net") ??
		metrics.find((m) => m.key === "goals") ??
		metrics.find((m) => m.key === "pageviews") ??
		metrics.find((m) => m.key === "sessions");
	const hourly = traffic.interval === "hour";
	const time = live
		? formatInZone(new Date(until).toISOString(), range.time_zone)?.slice(
				11,
				16,
			)
		: undefined;
	const priorMoney = new Map(
		priorTraffic?.points.map((p, i) => [p.start, priorAmounts?.values[i]]),
	);
	const rows = current.map((point, i) => {
		const start = Date.parse(point.start),
			end = Math.min(Date.parse(point.end), until);
		const prev = previous[i];
		const label = live
			? point.label.slice(11)
			: hourly
				? point.label.replace("T", " ")
				: point.label;
		return {
			start,
			end,
			left: fraction(start),
			right: fraction(end),
			label,
			current: values(point, elapsed?.[i]),
			previous: values(prev, prev ? priorMoney.get(prev.start) : undefined),
		};
	});
	if (
		rows.some(
			(r, i) =>
				!(
					r.start === (rows[i - 1]?.end ?? from) &&
					r.end > r.start &&
					r.end <= until
				),
		) ||
		(rows.at(-1)?.end ?? from) !== until
	)
		return null;
	const ticks = live
		? [
				{ x: 0, label: "00:00" },
				...traffic.points.flatMap((point) => {
					const label = point.label.slice(11);
					return ["06:00", "12:00", "18:00"].includes(label)
						? [{ x: fraction(Date.parse(point.start)), label }]
						: [];
				}),
				{ x: 1, label: "23:59" },
			]
		: rows.flatMap((row, i) => {
				const stride = Math.ceil(rows.length / 6);
				if (
					i !== rows.length - 1 &&
					(i % stride !== 0 || (i > 0 && rows.length - 1 - i < stride * 0.65))
				)
					return [];
				return [
					{
						x: (row.left + row.right) / 2,
						label: hourly
							? row.label.slice(11)
							: dayLabel.format(Date.parse(row.label)),
					},
				];
			});
	return {
		metrics,
		primaryCount: keys.length,
		changes: changes
			.flatMap((change) => {
				const at = Date.parse(change.occurred_at);
				return at >= from && at < until
					? [
							{
								x: fraction(at),
								label: change.label,
								time: formatInZone(change.occurred_at, range.time_zone)?.slice(
									11,
									16,
								),
							},
						]
					: [];
			})
			.sort((a, b) => a.x - b.x),
		bars,
		rows,
		ticks,
		time,
		zone: range.time_zone,
		progress: fraction(until),
		compare: !!priorTraffic,
		warnings: amounts?.warnings,
		others: amounts?.others,
		missing: !!revenue && !amounts,
	};
}

export type TrafficValueModel = NonNullable<ReturnType<typeof trafficValue>>;
