import type { ReactNode } from "react";
import {
	choices,
	line,
	Message,
	Meter,
	note,
	panel,
	ReportLink,
	subtle,
	title,
	tone,
} from "@/components/founder/shared";
import type { BreakdownAnswer } from "@/lib/api/server";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import { formatMoney } from "@/lib/currency";
import { formatNumber as count } from "@/lib/format";
import { type Question, rate, signed } from "@/lib/founder";
import { exceedsFilterLimit, withFilter } from "@/lib/query-state";
import type { RevenueBreakdown } from "@/lib/revenue";
import { UNEXPLAINED } from "@/lib/revenue-present";

type Audience = {
	q: Question;
	query: URLSearchParams;
	data: BreakdownAnswer | null;
};

export function detailQuery(query: URLSearchParams) {
	return choices(query, {
		sources: null,
		pages: null,
		sources_offset: null,
		pages_offset: null,
	});
}

function FilterRow({
	q,
	query,
	value,
	dimension,
	children,
}: {
	q: Question;
	query: URLSearchParams;
	dimension: "country" | "channel";
	value: string | null;
	children: ReactNode;
}) {
	const next = value
		? withFilter(query, { dimension, value, operator: "eq" })
		: null;
	if (
		!next ||
		exceedsFilterLimit(next, true) ||
		next.toString() === query.toString()
	)
		return <div className="p-2">{children}</div>;
	return (
		<ReportLink
			q={q}
			report=""
			query={detailQuery(next)}
			className="block rounded-lg p-2 hover:bg-muted"
		>
			{children}
		</ReportLink>
	);
}

export function Channels({
	q,
	query,
	data,
	signup,
}: Audience & { signup: boolean }) {
	const rows = data?.rows.filter((r) => (r.metrics.visitors ?? 0) > 0) ?? [];
	const max = Math.max(1, ...rows.map((r) => r.metrics.visitors ?? 0));
	const marked = rows.some((r) => r.conversions);
	const events = rows.some((r) => r.metrics.events != null);
	const paid =
		q.money &&
		rows.some((r) =>
			(r.conversions?.revenue ?? r.revenue)?.some((m) => m.net_minor),
		);
	const grid =
		"grid grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.1fr)] items-center gap-2 text-right wrap-anywhere";
	return (
		<section className={panel}>
			<header className={line}>
				<h2 className={title}>Channel performance</h2>
				<ReportLink q={q} report="acquisition">
					Inspect acquisition
				</ReportLink>
			</header>
			{!data ? (
				<p role="alert" className={note}>
					Channel data could not be read.
				</p>
			) : !rows.length ? (
				<p className={note}>No visitors matched this audience.</p>
			) : (
				<>
					<div
						className={`${grid} mt-4 px-2 pb-2 text-xs text-muted-foreground`}
					>
						<span className="text-left">Channel</span>
						<span>Visitors</span>
						<span>
							{marked
								? signup
									? "Signup rate"
									: "Goal rate"
								: events
									? "Events / visitor"
									: "Views / visitor"}
						</span>
						<span>
							{paid
								? "Net revenue"
								: marked
									? signup
										? "Signups"
										: "Converted"
									: events
										? "Events"
										: "Page views"}
						</span>
					</div>
					<ul className="divide-y text-sm tabular-nums">
						{rows.map((r) => {
							const value =
								r.value && Object.hasOwn(CHANNEL_LABELS, r.value)
									? (r.value as Channel)
									: null;
							const visitors = r.metrics.visitors ?? 0;
							const total = events ? r.metrics.events : r.metrics.pageviews;
							const amount = marked ? r.conversions?.visitors : total;
							const amounts = r.conversions?.revenue ?? r.revenue;
							return (
								<li key={r.value}>
									<FilterRow
										q={q}
										query={query}
										dimension="channel"
										value={value}
									>
										<div className={grid}>
											<span className="text-left font-medium">
												{value ? CHANNEL_LABELS[value] : "Unknown"}
											</span>
											<div className="space-y-1">
												{count(visitors)}
												<Meter value={visitors} max={max} />
											</div>
											<span>
												{marked
													? rate(r.conversions?.rate)
													: total == null
														? "–"
														: (total / visitors).toLocaleString("en-US", {
																maximumFractionDigits: 2,
															})}
											</span>
											<strong>
												{paid
													? amounts?.length
														? amounts.map((m) => (
																<span className="block" key={m.currency}>
																	{m.net_minor == null
																		? "–"
																		: formatMoney(
																				m.net_minor,
																				m.currency,
																				m.minor_unit_digits,
																				"symbol",
																			)}
																</span>
															))
														: "–"
													: amount == null
														? "–"
														: count(amount)}
											</strong>
										</div>
									</FilterRow>
								</li>
							);
						})}
					</ul>
				</>
			)}
			<footer className={`${line} mt-3 border-t pt-3`}>
				{!paid ? (
					<span className={subtle}>Select a channel to filter Overview.</span>
				) : null}
				<ReportLink
					q={q}
					report=""
					query={choices(query, { sources: "channel" })}
					className="ml-auto text-sm font-medium text-primary hover:underline"
				>
					Source and page details
				</ReportLink>
			</footer>
		</section>
	);
}

const regions = new Intl.DisplayNames("en", {
	type: "region",
	fallback: "none",
});
export function Countries({
	q,
	query,
	data,
	earlier,
	visitors,
}: Audience & { earlier: BreakdownAnswer | null; visitors: number }) {
	// The brief already reports missing coverage and failed requests.
	if (!data) return null;
	const rows = data.rows.filter((r) => (r.metrics.visitors ?? 0) > 0);
	const max = Math.max(1, ...rows.map((r) => r.metrics.visitors ?? 0));
	if (!rows.some((r) => r.value && /^[A-Z]{2}$/.test(r.value))) return null;
	const previous = new Map(
		earlier?.rows.map((r) => [r.value, r.metrics.visitors]),
	);
	const grid =
		"grid grid-cols-[minmax(0,1.6fr)_1fr_1fr_1fr] items-center gap-2 text-right wrap-anywhere";
	return (
		<section className={panel}>
			<h2 className={title}>Visitors by country</h2>
			<p className={note}>
				{data.has_more ? "Top 100 rows · " : ""}Country reflects the start of a
				session. A visitor can appear in more than one country.
			</p>
			<div className={`${grid} mt-4 px-2 pb-2 text-xs text-muted-foreground`}>
				<span className="text-left">Country</span>
				<span>Visitors</span>
				<span>Share</span>
				<span>{earlier ? "Change" : "Rank"}</span>
			</div>
			<ol className="max-h-96 divide-y overflow-auto text-sm tabular-nums">
				{rows.map(({ value, metrics }, i) => {
					const code = value && /^[A-Z]{2}$/.test(value) ? value : null;
					const name = code
						? (regions.of(code) ?? code)
						: value === "unknown"
							? "Unknown"
							: "No lookup";
					const n = metrics.visitors ?? 0;
					const prior = previous.get(value);
					return (
						<li key={value}>
							<FilterRow
								q={q}
								query={query}
								dimension="country"
								value={code ?? (value === "unknown" ? value : null)}
							>
								<div className={grid}>
									<span className="text-left font-medium">{name}</span>
									<div className="space-y-1">
										{count(n)}
										<Meter value={n} max={max} />
									</div>
									<span>{visitors ? rate(n / visitors) : "–"}</span>
									{!earlier ? (
										<span>#{i + 1}</span>
									) : prior == null ? (
										<span>–</span>
									) : (
										<span className={tone(n - prior)}>{signed(n - prior)}</span>
									)}
								</div>
							</FilterRow>
						</li>
					);
				})}
			</ol>
		</section>
	);
}

export function Attribution({
	q,
	data,
}: {
	q: Question;
	data: RevenueBreakdown | null;
}) {
	if (
		!data ||
		data.has_more ||
		data.offset !== 0 ||
		!UNEXPLAINED.every((u) => data.unexplained.some((r) => r.state === u.state))
	)
		return (
			<Message title="Attribution unavailable" error>
				The complete channel breakdown could not be verified.
			</Message>
		);
	const amounts = [...data.rows, ...data.unexplained].flatMap(
		(r) => r.currencies,
	);
	const currencies = Array.from(new Set(amounts.map((m) => m.currency)));
	return (
		<section className={`${panel} space-y-4`}>
			<header className={line}>
				<h2 className={title}>Revenue attribution</h2>
				<ReportLink q={q} report="revenue">
					Inspect revenue
				</ReportLink>
			</header>
			{currencies.map((currency) => {
				const values = amounts.filter((m) => m.currency === currency);
				const digits = values[0]?.minor_unit_digits;
				if (
					values.some(
						(m) =>
							m.minor_unit_digits !== digits ||
							!Number.isSafeInteger(m.net_revenue),
					)
				)
					return <p key={currency}>Inconsistent amounts for {currency}.</p>;
				const sum = (rows: { currencies: typeof amounts }[]) =>
					Number(
						rows
							.flatMap((r) => r.currencies)
							.reduce(
								(total, m) =>
									m.currency === currency
										? total + BigInt(m.net_revenue)
										: total,
								0n,
							),
					);
				const credited = sum(data.rows),
					unknown = sum(data.unexplained),
					net = credited + unknown;
				if (![credited, unknown, net].every(Number.isSafeInteger))
					return (
						<p key={currency}>
							Choose a shorter range to see {currency} totals.
						</p>
					);
				const money = (n: number) => formatMoney(n, currency, digits);
				const share =
					net > 0 && unknown >= 0 && credited >= 0 ? credited / net : null;
				return (
					<div
						key={currency}
						className="space-y-3 border-t pt-4 text-sm tabular-nums"
					>
						<div className={line}>
							<div>
								<p className={note}>Credited to visits</p>
								<strong className="text-lg">{money(credited)}</strong>
							</div>
							<div className="sm:text-right">
								<p className={note}>Unexplained</p>
								<strong className="text-lg">{money(unknown)}</strong>
							</div>
						</div>
						{share != null ? (
							<>
								<div className="overflow-hidden rounded-sm bg-[var(--chart-rate)] [&>svg]:bg-transparent">
									<Meter value={credited} max={net} color="var(--chart-bar)" />
								</div>
								<p>{rate(share)} of net revenue was credited to visits.</p>
							</>
						) : null}
						<dl className="grid gap-3 sm:grid-cols-3">
							{UNEXPLAINED.map((kind) => (
								<div key={kind.state}>
									<dt className={subtle}>{kind.label}</dt>
									<dd>
										{money(
											sum(
												data.unexplained.filter((r) => r.state === kind.state),
											),
										)}
									</dd>
								</div>
							))}
						</dl>
					</div>
				);
			})}
			{q.filters.length ? (
				<p className={subtle}>
					Traffic filters can exclude unexplained amounts.
				</p>
			) : null}
			{data.payment_warnings.length ? (
				<p className={subtle}>Check payment warnings in Revenue.</p>
			) : null}
		</section>
	);
}
