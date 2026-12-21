import { difference } from "@/components/comparison";
import { VisitorText } from "@/components/visitor-text";
import type { Funnel } from "@/lib/api/server";
import { formatNumber as count, formatDuration } from "@/lib/format";
import {
	aligned,
	type Dates,
	type Question,
	rate,
	signed,
} from "@/lib/founder";
import { purposes } from "@/lib/funnel-draft";
import { funnelView, readFunnel } from "@/lib/funnels";
import {
	choices,
	line,
	Meter,
	note,
	panel,
	ReportLink,
	row,
	subtle,
	title,
	tone,
} from "./shared";

export function StepName({ step }: { step: Funnel["steps"][number] }) {
	return <VisitorText value={"event" in step ? step.event : step.path} wrap />;
}
export function purposeLabel(f: Funnel, q: Question) {
	const label = f.purpose ? purposes[f.purpose] : "General";
	return f.slug === q.site.primaryFunnel ? `${label} · Primary` : label;
}

export async function compareFunnel(q: Question, slug: string, by?: string) {
	const params = choices(q.params, { funnel: slug, by: by ?? null });
	const view = funnelView(params, q.privacy, q.kinds);
	const load = (dates: Dates) =>
		readFunnel(
			q.id,
			{ ...view, dates: { kind: "dates", ...dates } },
			by ? 100 : 4,
		);
	const [now, earlier] = await Promise.all([load(q.dates), load(q.prior)]);
	if (typeof now === "string") return now;
	if (!aligned(q, q.dates, now.result))
		return "Funnel dates changed. Refresh to try again.";
	const prior =
		typeof earlier !== "string" &&
		aligned(q, q.prior, earlier.result) &&
		earlier.definition.revision === now.definition.revision
			? earlier.result
			: null;
	return { ...now, prior };
}
type Snapshot = Awaited<ReturnType<typeof compareFunnel>>;
export type Comparison = Exclude<Snapshot, string>;

function FunnelChoice({
	q,
	f,
	selected,
	snapshot,
	base,
}: {
	q: Question;
	f: Funnel;
	selected: boolean;
	snapshot: Snapshot | null;
	base: URLSearchParams;
}) {
	const current = typeof snapshot === "string" ? null : snapshot;
	const def = current?.definition ?? f;
	const a = current?.prior?.overall_conversion,
		b = current?.result.overall_conversion;
	const delta = a != null && b != null ? (b - a) * 100 : null;
	const steps = current?.result.steps;
	const start = steps?.[0]?.actors,
		end = steps?.at(-1)?.actors;
	return (
		<ReportLink
			q={q}
			report="conversion"
			query={choices(base, { funnel: f.slug })}
			testId="funnel-choice"
			current={selected}
			className={`${row} grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1.3fr)_2fr] sm:items-center`}
		>
			<span className="flex min-w-0 flex-col gap-1">
				<strong>
					<VisitorText value={def.name} wrap />
				</strong>
				<span className={subtle}>
					{purposeLabel(def, q)} · {def.window_days}d
				</span>
			</span>
			{current ? (
				<span className="grid grid-cols-4 gap-1 text-right text-xs sm:text-sm">
					{[
						["Entrants", start == null ? "–" : count(start)],
						["Finished", end == null ? "–" : count(end)],
						["Rate", rate(b)],
						["Change", difference(delta)],
					].map(([key, v]) => (
						<span
							key={key}
							className="flex min-w-0 flex-col gap-1 wrap-anywhere"
						>
							<span className={`${subtle} sm:hidden`}>{key}</span>
							<span className={key === "Change" ? tone(delta ?? 0) : ""}>
								{v}
							</span>
						</span>
					))}
				</span>
			) : (
				<span className={note}>Results unavailable</span>
			)}
		</ReportLink>
	);
}

// Bound the number of paired reports even for sites with many saved paths.
export async function FunnelBoard({
	q,
	list,
	selected,
	base,
	after,
}: {
	q: Question;
	list: { funnels: Funnel[]; next_after: string | null };
	selected: Snapshot | null;
	base: URLSearchParams;
	after: string | null;
}) {
	const page = list.funnels.slice(0, 4);
	const next =
		list.funnels.length > page.length ? page.at(-1)?.slug : list.next_after;
	const slug = typeof selected === "object" ? selected?.definition.slug : null;
	const snapshots = new Map<string, Snapshot | null>();
	for (const f of page)
		snapshots.set(
			f.slug,
			slug === f.slug ? selected : await compareFunnel(q, f.slug),
		);
	return (
		<section className={panel}>
			<div className={line}>
				<h2 className={title}>
					{selected === null ? "Choose a funnel" : "Saved funnels"}
				</h2>
				<ReportLink
					q={q}
					report="funnels"
					query={choices(q.params, { new: 1 })}
				>
					New funnel
				</ReportLink>
			</div>
			<p className={note}>
				{q.privacy ? "Sessions" : "Accounts or unlinked visitor IDs"} · Change
				from the prior period in percentage points
			</p>
			<div className="mt-3 hidden grid-cols-[minmax(0,1.3fr)_2fr] gap-2 px-2 text-right text-xs text-muted-foreground sm:grid">
				<span className="text-left">Path</span>
				<span className="grid grid-cols-4 gap-1">
					<span>Entrants</span>
					<span>Finished</span>
					<span>Rate</span>
					<span>Change</span>
				</span>
			</div>
			<div className="mt-2 grid gap-1">
				{page.map((f) => (
					<FunnelChoice
						key={f.slug}
						q={q}
						f={f}
						selected={slug === f.slug}
						snapshot={snapshots.get(f.slug) ?? null}
						base={base}
					/>
				))}
			</div>
			{after || next ? (
				<div className={`${line} mt-3`}>
					{after ? (
						<ReportLink
							q={q}
							report="conversion"
							query={choices(base, { after: null })}
						>
							First funnels
						</ReportLink>
					) : null}
					{next ? (
						<ReportLink
							q={q}
							report="conversion"
							query={choices(base, { after: next })}
						>
							More funnels
						</ReportLink>
					) : null}
				</div>
			) : null}
		</section>
	);
}

export function StepComparisons({ data }: { data: Comparison }) {
	const { result, definition, prior } = data;
	const points = result.steps.slice(1).map((step, i) => {
		const previous = prior?.steps[i + 1];
		const n = result.steps[i]?.actors;
		const expected =
			n != null && previous?.conversion != null
				? Math.round(n * previous.conversion)
				: null;
		return { name: definition.steps[i + 1], step, previous, expected, i };
	});
	const max = Math.max(
		1,
		...points.flatMap(({ step, previous }) => [
			step.median_seconds ?? 0,
			previous?.median_seconds ?? 0,
		]),
	);
	const time = (v?: number | null) =>
		v == null ? "–" : v > 0 && v < 0.5 ? "<1s" : formatDuration(v);
	return (
		<div className="grid min-w-0 gap-4 lg:grid-cols-2">
			<section className={panel}>
				<h2 className={title}>Expected vs actual</h2>
				<p className={note}>
					How many would have made each step at its prior rate?
				</p>
				<div className="mt-4 divide-y">
					{points.map(({ name, i, step, expected }) =>
						name ? (
							<div
								key={i + 2}
								className="grid grid-cols-[1fr_auto] items-center gap-3 py-3 text-sm tabular-nums"
							>
								<div className="min-w-0">
									{i + 2}. <StepName step={name} />
									<p className={subtle}>
										{expected == null
											? "No prior rate"
											: `${count(expected)} expected`}{" "}
										· {count(step.actors)} actual
									</p>
								</div>
								<strong
									className={tone(
										expected == null ? 0 : step.actors - expected,
									)}
								>
									{expected == null ? "–" : signed(step.actors - expected)}
								</strong>
							</div>
						) : null,
					)}
				</div>
			</section>
			<section className={panel}>
				<h2 className={title}>Time to next step</h2>
				<p className={note}>Median for those who advanced · Prior → Current</p>
				<div className="mt-4 divide-y">
					{points.map(({ name, i, step, previous }) =>
						name ? (
							<div key={i + 2} className="space-y-1 py-3 text-sm">
								<div className={line}>
									<span className="min-w-0">
										{i + 1} → {i + 2} · <StepName step={name} />
									</span>
									<span className="tabular-nums">
										<span className={subtle}>
											{time(previous?.median_seconds)} →{" "}
										</span>
										{time(step.median_seconds)}
									</span>
								</div>
								{step.median_seconds == null ? null : (
									<Meter
										max={max}
										value={step.median_seconds}
										color="var(--chart-rate)"
									/>
								)}
							</div>
						) : null,
					)}
				</div>
			</section>
		</div>
	);
}
