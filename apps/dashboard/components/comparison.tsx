import { Help } from "@/components/help";
import type { Change, MarkerComparison } from "@/lib/api/server";
import { formatMoney } from "@/lib/currency";
import { formatNumber } from "@/lib/format";

type Period = MarkerComparison["before"];
const dash = "—";
const count = (n: number | null) => (n === null ? dash : formatNumber(n));
const fraction = (value: number | null) =>
	value === null
		? dash
		: value.toLocaleString("en-US", {
				style: "percent",
				maximumFractionDigits: 3,
			});
const date = (p: Period) => (
	<>
		<span className="block whitespace-nowrap">{p.from_date}</span>
		<span className="sr-only"> to </span>
		<span className="block whitespace-nowrap">{p.to_date}</span>
	</>
);
export function difference(pp: number | null) {
	if (pp === null) return dash;
	if (pp !== 0 && Math.abs(pp) < 0.01)
		return pp > 0 ? "Up <0.01 pp" : "Down <0.01 pp";
	return `${pp > 0 ? "+" : ""}${pp.toLocaleString("en-US", { maximumFractionDigits: 2 })} pp`;
}
export const comparisonWarnings: Record<
	MarkerComparison["warnings"][number],
	string
> = {
	overlap: "",
	small_sample:
		"Small sample. At least one period has fewer than 30 visitors or funnel entrants.",
	empty_days:
		"Some dates have no matching visits. Low traffic and collection gaps can look alike.",
	incomplete: "Waiting for seven complete days after this change.",
	missing_coverage:
		"Missing evidence or unsupported visitor totals. Unavailable measures stay blank.",
	coverage_change: "Coverage changed between imported and native data.",
	imported:
		"Imported coverage. Conversion, funnel and payment comparisons require two native periods.",
	zero_denominator: "A rate needs at least one visitor or funnel entrant.",
	payment_checks:
		"Check payment warnings on Revenue before interpreting these amounts.",
};
function coverage(p: Period) {
	return [
		["Empty", p.empty_days],
		["Missing", p.missing_days],
		["Imported", p.imported_days],
	] as const;
}
export function Comparison({
	data,
	item,
	slug,
	standalone = false,
}: {
	data: MarkerComparison;
	item: Change;
	slug: string;
	standalone?: boolean;
}) {
	const Heading = standalone ? "h2" : "h3";
	const { before, after, changes_pp: pp } = data;
	const rows: [string, (p: Period) => string, (number | null)?][] = [
		["Visitors", (p) => count(p.visitors)],
		["Converted visitors", (p) => count(p.converted)],
		["Conversion rate", (p) => fraction(p.conversion_rate), pp.conversion],
	];
	if (before.funnel) {
		rows.push(
			["Funnel entries", (p) => count(p.funnel?.entered ?? null)],
			["Completed", (p) => count(p.funnel?.finished ?? null)],
			["Completion rate", (p) => fraction(p.funnel?.rate ?? null), pp.funnel],
		);
	}
	if (before.revenue) {
		rows.push(
			["Purchases", (p) => count(p.revenue?.purchases ?? null)],
			["New customers", (p) => count(p.revenue?.new_customers ?? null)],
			[
				"Customer rate",
				(p) => fraction(p.revenue?.customer_rate ?? null),
				pp.customer,
			],
		);
		for (const currency of new Set(
			[before, after].flatMap(
				(p) => p.revenue?.currencies.map((m) => m.currency) ?? [],
			),
		)) {
			rows.push([
				"Net " + currency,
				(p) => {
					const money = p.revenue?.currencies.find(
						(m) => m.currency === currency,
					);
					return money
						? formatMoney(money.net_minor, currency, money.minor_unit_digits)
						: dash;
				},
			]);
		}
	}
	return (
		<section
			aria-label="Before and after"
			className={
				standalone
					? "min-w-0 space-y-3 rounded-2xl border bg-card p-4 text-sm shadow-sm sm:p-5"
					: "space-y-3 rounded-lg border p-3 sm:p-5"
			}
		>
			<div className="flex items-center gap-1">
				<Heading
					className={
						standalone
							? "min-w-0 wrap-anywhere text-base font-semibold tracking-tight"
							: "min-w-0 break-words font-medium"
					}
				>
					Before and after · <bdi>{item.label}</bdi>
				</Heading>
				<Help label="Before and after">
					Percentage points (pp) compare rates after minus before. A dash means
					unavailable. Conversion counts visitor IDs with a declared conversion
					in a matching session. Daily IDs can count a person more than once.
					{data.counting_unit
						? " Funnel completion counts entrants who finished. Filters select the first step."
						: null}
					{data.revenue
						? " Customer rate divides new customers by visitors. It can exceed 100% because credit can come from older visits. Net amounts stay in their own currencies."
						: null}
				</Help>
			</div>
			<p className="text-xs text-muted-foreground">
				7 days each side · {data.time_zone} · {data.day} excluded. Differences
				cannot establish cause.
			</p>
			{data.warnings.length > 0 ? (
				<ul className="list-disc space-y-1 rounded-md bg-muted px-7 py-3">
					{data.warnings.map((key) => (
						<li key={key}>
							{key === "overlap"
								? `${data.overlaps} other change${data.overlaps === 1 ? "" : "s"} in these 15 days.`
								: comparisonWarnings[key]}
						</li>
					))}
				</ul>
			) : null}
			{data.warnings.includes("incomplete") ? (
				<p>Available on {data.available_on}.</p>
			) : (
				<>
					<table className="w-full table-fixed text-right text-xs tabular-nums sm:text-sm">
						<caption className="sr-only">
							Counts and rates on each side of the change
						</caption>
						<thead>
							<tr>
								<th className="text-left" scope="col">
									Measure
								</th>
								<th scope="col" className="w-[32%]">
									Before
									<br />
									{date(before)}
								</th>
								<th scope="col" className="w-[32%]">
									After
									<br />
									{date(after)}
								</th>
							</tr>
						</thead>
						<tbody>
							{rows.map(([name, show, change]) => (
								<tr key={name} className="border-t">
									<th scope="row" className="py-2 text-left font-medium">
										{name}
									</th>
									<td className="[overflow-wrap:anywhere]">{show(before)}</td>
									<td className="py-2 [overflow-wrap:anywhere]">
										{show(after)}
										{change != null ? (
											<span className="block font-medium">
												{difference(change)}
											</span>
										) : null}
									</td>
								</tr>
							))}
						</tbody>
					</table>
					<div className="space-y-1 text-xs text-muted-foreground">
						{data.counting_unit ? (
							<p>
								Funnel <bdi>{slug}</bdi> ·{" "}
								{data.counting_unit === "actor" ? "Actors" : "Sessions"}
							</p>
						) : null}
						{data.revenue ? (
							<p>
								{data.revenue.mode === "live" ? "Live" : "Test"} money ·{" "}
								{data.revenue.touch} touch
							</p>
						) : null}
						{[before, after].map((p) =>
							coverage(p).map(([name, days]) =>
								days.length ? (
									<p key={p.from_date + name}>
										{name} · {days.join(", ")}
									</p>
								) : null,
							),
						)}
					</div>
				</>
			)}
		</section>
	);
}
