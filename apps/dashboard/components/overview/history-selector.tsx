import Link from "next/link";
import { Help } from "@/components/help";
import { VisitorText } from "@/components/visitor-text";
import { summary } from "@/lib/history";
import type { Overview } from "@/lib/overview";
import { hrefWith, type View, withHistory } from "@/lib/query-state";

export function HistorySelector({
	pathname,
	params,
	history,
}: {
	pathname: string;
	params: URLSearchParams;
	history: View["history"];
}) {
	const defaults = withHistory(params, history ?? "native");
	defaults.delete("kinds");
	return (
		<nav
			aria-label="Data source"
			className="flex flex-wrap items-center gap-1 text-xs"
		>
			<span className="inline-flex items-center gap-1 text-muted-foreground">
				Data source
				<Help label="Data source">
					Imported days follow Plausible’s rules. Combined shows imported days
					before the first native day. Journeys and conversion reports use only
					native data.
				</Help>
			</span>
			{(["native", "combined", "imported"] as const).map((mode) => (
				<Link
					key={mode}
					prefetch={false}
					aria-current={(history ?? "native") === mode ? "true" : undefined}
					href={hrefWith(pathname, withHistory(params, mode))}
					className="rounded-md border border-transparent px-2 py-1.5 font-medium capitalize text-muted-foreground hover:bg-muted aria-[current=true]:border-border aria-[current=true]:text-foreground"
				>
					{mode[0]?.toUpperCase()}
					{mode.slice(1)}
				</Link>
			))}
			{history && params.has("kinds") ? (
				<Link
					prefetch={false}
					href={hrefWith(pathname, defaults)}
					className="text-muted-foreground underline underline-offset-2"
				>
					Use source defaults
				</Link>
			) : null}
		</nav>
	);
}
export function CoverageLine({
	overview,
	filtered,
}: {
	overview: Overview;
	filtered: boolean;
}) {
	const data = overview.headline.ok
		? overview.headline.data.history
		: undefined;
	const chart = overview.chart;
	const daily =
		chart !== "skipped" && chart.ok ? chart.data.history : undefined;
	return (
		<div
			data-testid="history-coverage"
			className="space-y-1 text-xs text-muted-foreground"
		>
			{data ? (
				<p className="break-words">
					{data.source ? (
						<>
							Plausible · <VisitorText value={data.source} /> ·{" "}
						</>
					) : (
						"No active import. "
					)}
					{daily
						? `Daily coverage includes ${summary(daily)}.`
						: "Daily coverage unavailable."}
					{data.days.some((d) => d.report === "total")
						? " The period total is independent of daily coverage."
						: null}
				</p>
			) : (
				<p>Coverage could not be read.</p>
			)}
			{filtered ? <p>Traffic kind filters only work on native days.</p> : null}
		</div>
	);
}
