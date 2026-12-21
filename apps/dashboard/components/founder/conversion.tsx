import { Check, Route } from "lucide-react";
import { difference } from "@/components/comparison";
import { Help } from "@/components/help";
import { Country } from "@/components/shell/country";
import { VisitorText } from "@/components/visitor-text";
import type { FunnelResult } from "@/lib/api/server";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import { formatNumber as count } from "@/lib/format";
import {
	breakdown,
	chooseFunnel,
	type Question,
	question,
	rate,
	signed,
} from "@/lib/founder";
import { listFunnels } from "@/lib/funnels";
import { exceedsFilterLimit, withFilter } from "@/lib/query-state";
import { hasVisibleCharacter } from "@/lib/visible-text";
import { Context, EntryTable, PageContext } from "./conversion-context";
import {
	compareFunnel,
	FunnelBoard,
	purposeLabel,
	StepComparisons,
	StepName,
} from "./funnel-summary";
import {
	Brief,
	choices,
	line,
	Message,
	Meter,
	note,
	panel,
	period,
	ReportLink,
	row,
	segment,
	subtle,
	title,
	tone,
} from "./shared";

async function EntryPages({ q }: { q: Question }) {
	const [now, prior] = await Promise.all([
		breakdown(q, q.dates, "landing_page"),
		breakdown(q, q.prior, "landing_page"),
	]);
	if (!now)
		return (
			<Message title="Conversion" error>
				Entry pages could not be read for this audience.
			</Message>
		);
	// A blank VisitorText has its own disclosure button, so never wrap it in a link.
	const entries = now.rows.filter(
		(r) => r.value && hasVisibleCharacter(r.value),
	);
	const entry =
		entries.find((r) => r.value === q.query.get("entry"))?.value ??
		entries[0]?.value;
	const marked = now.rows.some((r) => r.conversions);
	const sessionRate = now.rows.some((r) => r.metrics.bounce_rate != null);
	const label = marked ? "Goal rate" : sessionRate ? "Bounce rate" : "Visitors";
	const value = (r: (typeof now.rows)[number]) =>
		marked
			? rate(r.conversions?.rate)
			: sessionRate
				? rate(r.metrics.bounce_rate)
				: r.metrics.visitors != null
					? count(r.metrics.visitors)
					: "–";
	const max = Math.max(0, ...now.rows.map((r) => r.metrics.visitors ?? 0));
	return (
		<>
			<section className={panel}>
				<div className={line}>
					<div className="flex items-center gap-1">
						<h2 className={title}>Top entry pages</h2>
						{now.rows.length ? (
							<Help label="entry pages">
								{marked
									? "Goal rate is the share of visitors who reached a marked goal. "
									: ""}
								Prior shows the{" "}
								{label === "Visitors" ? "visitor count" : label.toLowerCase()}{" "}
								for {period(q.prior)}. A dash means the metric is unavailable or
								the page was outside the top ten for those dates.
							</Help>
						) : null}
					</div>
					<div className="flex items-center gap-1">
						<ReportLink
							q={q}
							report="funnels"
							query={choices(q.params, { new: 1 })}
						>
							New funnel
						</ReportLink>
						<Help label="new funnel">
							Funnels show where people drop off between steps.
						</Help>
					</div>
				</div>
				{!now.rows.length ? (
					<p className="mt-4">No entry pages in this period.</p>
				) : (
					<table className="mt-4 w-full table-fixed text-right text-xs tabular-nums sm:text-sm">
						<thead className="text-muted-foreground">
							<tr>
								<th className="w-1/3 pl-5 text-left sm:pl-6">Entry page</th>
								<th>{marked || sessionRate ? "Visitors" : "Volume"}</th>
								<th>{label}</th>
								<th className="pr-1">Prior</th>
							</tr>
						</thead>
						<tbody>
							{now.rows.map((r) => {
								const prev = prior?.rows.find((p) => p.value === r.value);
								const selected = entry === r.value;
								return (
									<tr
										key={JSON.stringify(r.value)}
										className={`relative border-t ${selected ? "bg-accent/70" : "has-[a:hover]:bg-muted/70"}`}
									>
										<td className="h-11 pr-1 pl-5 text-left sm:pl-6">
											{r.value && hasVisibleCharacter(r.value) ? (
												<ReportLink
													q={q}
													report="conversion"
													testId="inspect-entry"
													query={choices(q.params, { entry: r.value })}
													current={selected}
													className="flex min-h-11 items-center py-2 font-medium text-primary after:absolute after:inset-0 hover:underline focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-primary"
												>
													{selected ? (
														<Check
															aria-hidden="true"
															className="absolute left-0.5 size-4 sm:left-1"
															strokeWidth={3}
														/>
													) : null}
													<VisitorText value={r.value} wrap />
												</ReportLink>
											) : r.value ? (
												<VisitorText value={r.value} />
											) : (
												"No entry page"
											)}
										</td>
										{/* Keep numbers selectable with a mouse above the stretched link. */}
										<td>
											{marked || sessionRate ? (
												<span className="pointer-fine:relative">
													{count(r.metrics.visitors ?? 0)}
												</span>
											) : null}
											<Meter max={max} value={r.metrics.visitors ?? 0} />
										</td>
										<td>
											<span className="pointer-fine:relative">{value(r)}</span>
										</td>
										<td className="pr-1">
											<span className="pointer-fine:relative">
												{prev ? value(prev) : "–"}
											</span>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				)}
			</section>
			{entry ? await EntryChannels({ q, entry }) : null}
			{now.country_lookup ? <Country lookup={now.country_lookup} /> : null}
		</>
	);
}

async function EntryChannels({ q, entry }: { q: Question; entry: string }) {
	const params = withFilter(q.params, {
		dimension: "landing_page",
		operator: "eq",
		value: entry,
	});
	if (exceedsFilterLimit(params, true)) return null;
	const scoped = question(q.site, params);
	if (
		!scoped.filters.some(
			(f) =>
				f.dimension === "landing_page" &&
				f.operator === "eq" &&
				f.value === entry,
		)
	)
		return null;
	const channels = await breakdown(
		scoped,
		q.dates,
		"channel",
		scoped.where,
		false,
	);
	if (!channels)
		return (
			<Message title="Visitors by channel">
				Channel results for this entry page are unavailable.
			</Message>
		);
	return (
		<section className={panel}>
			<div className={line}>
				<h2 id="entry-channels" className={`${title} min-w-0`}>
					Visitors by channel for <VisitorText value={entry} wrap />
				</h2>
				<ReportLink q={q} report="acquisition" query={params}>
					Inspect in Acquisition
				</ReportLink>
			</div>
			{channels.rows.length ? (
				<EntryTable
					headingId="entry-channels"
					columns={["Channel", "Views per visitor", "Visitors"]}
					rows={channels.rows.map(
						({ value, metrics: { visitors, pageviews } }) => ({
							key: value,
							name:
								value && Object.hasOwn(CHANNEL_LABELS, value)
									? CHANNEL_LABELS[value as Channel]
									: (value ?? "No channel"),
							detail:
								visitors && pageviews != null
									? (pageviews / visitors).toFixed(2)
									: "–",
							current: visitors,
						}),
					)}
				/>
			) : (
				<p className="mt-4 text-sm">No matching visits.</p>
			)}
		</section>
	);
}
function Connector({
	now,
	before,
}: {
	now: number | null;
	before: number | null;
}) {
	if (now == null) return <span className="hidden sm:block" />;
	const x = (n: number) => `${n * 100}%`;
	const color =
		before == null || before === now
			? "var(--chart-line)"
			: now < before
				? "var(--destructive)"
				: "var(--chart-bar)";
	return (
		<svg
			aria-hidden="true"
			width="100%"
			height="16"
			className="hidden overflow-visible sm:block"
		>
			<line
				x1="0"
				x2="100%"
				y1="8"
				y2="8"
				stroke="var(--border)"
				strokeWidth="2"
			/>
			{before != null ? (
				<>
					<line
						x1={x(before)}
						x2={x(now)}
						y1="8"
						y2="8"
						stroke={color}
						strokeWidth="3"
					/>
					<circle
						cx={x(before)}
						cy="8"
						r="4"
						fill="var(--card)"
						stroke="var(--muted-foreground)"
						strokeWidth="2"
					/>
				</>
			) : null}
			<circle cx={x(now)} cy="8" r="5" fill={color} />
		</svg>
	);
}

async function Events({
	q,
	dimension,
	value,
}: {
	q: Question;
	dimension: "device" | "channel" | "browser" | "country";
	value: string;
}) {
	const params = withFilter(q.params, { dimension, operator: "eq", value });
	if (exceedsFilterLimit(params, true)) return null;
	const { where, filters } = question(q.site, params);
	if (
		!filters.some(
			(f) =>
				f.dimension === dimension && f.operator === "eq" && f.value === value,
		)
	)
		return null;
	const [now, before] = await Promise.all([
		breakdown(q, q.dates, "event_name", where),
		breakdown(q, q.prior, "event_name", where),
	]);
	if (!now)
		return (
			<p className={note}>Related events are unavailable for this group.</p>
		);
	const declared = now.rows.filter((r) => r.declared && r.value);
	const errors = declared.filter((r) =>
		/(^|[_.-])(error|errors|failed|failure)([_.-]|$)/i.test(r.value ?? ""),
	);
	const events = (errors.length ? errors : declared).slice(0, 5);
	if (!events.length) return null;
	return (
		<div className="mt-4 border-t pt-4">
			<div className={line}>
				<h3 className="font-medium">
					{errors.length ? "Possible friction" : "Declared events"}
				</h3>
				<ReportLink q={q} report="events" query={params}>
					Inspect events
				</ReportLink>
			</div>
			<p className={subtle}>
				{errors.length ? "Names include error or failure terms. " : ""}All
				matching traffic · Includes repeats and visits outside this funnel.
			</p>
			{events.map((event) => {
				const prior = before?.rows.find(
					(r) => r.declared && r.value === event.value,
				);
				return (
					<div
						className={`${line} my-2 text-sm tabular-nums`}
						key={event.value}
					>
						<VisitorText value={event.value ?? ""} wrap />
						<span>
							{prior?.metrics.events != null
								? count(prior.metrics.events)
								: "–"}{" "}
							→ {count(event.metrics.events ?? 0)}
						</span>
					</div>
				);
			})}
		</div>
	);
}

type Steps = FunnelResult["steps"];
export async function Conversion({ q }: { q: Question }) {
	const { id, params, query } = q;
	const after = query.get("after");
	const list = await listFunnels(id, after);
	if (typeof list === "string")
		return (
			<Message title="Conversion" error>
				{list}{" "}
				<ReportLink q={q} report="conversion">
					Reset selection
				</ReportLink>
			</Message>
		);
	const slug = chooseFunnel(
		list,
		q.site.primaryFunnel,
		query.get("funnel"),
		after,
	);
	const by =
		(["device", "channel", "browser", "country"] as const).find(
			(v) => v === query.get("by"),
		) ?? "device";
	const base = choices(params, { funnel: slug ?? null, by, after });
	if (!slug && !after && !list.funnels.length) {
		const entries = await EntryPages({ q });
		const context = await PageContext({ q });
		return (
			<>
				{entries}
				{context}
				<Context q={q} />
			</>
		);
	}
	const now = slug ? await compareFunnel(q, slug, by) : null;
	const board = await FunnelBoard({ q, list, selected: now, base, after });
	if (!now || !slug)
		return (
			<>
				{board}
				<Context q={q} />
			</>
		);
	if (typeof now === "string")
		return (
			<>
				<Message title="Conversion" error>
					{now}{" "}
					<ReportLink q={q} report="conversion">
						Reset funnel
					</ReportLink>
				</Message>
				{board}
			</>
		);
	const { result, definition, prior } = now;
	const index = Number(query.get("step")) - 1;
	const step =
		Number.isInteger(index) && result.steps[index]
			? index
			: result.steps.length - 1;
	const name = definition.steps[step],
		selectedStep = result.steps[step],
		first = result.steps[0],
		previousStep = definition.steps[step - 1];
	if (!name || !selectedStep || !first)
		return <Message title="No saved steps">Choose another funnel.</Message>;
	const label = (v: string | null) =>
		v && by === "channel" && Object.hasOwn(CHANNEL_LABELS, v)
			? CHANNEL_LABELS[v as Channel]
			: v
				? v.charAt(0).toUpperCase() + v.slice(1)
				: "No value";
	const score = (r: Steps) =>
		step === 0 ? (r[0]?.actors ?? null) : (r[step]?.conversion ?? null);
	const fmt = (n: number | null) =>
		n == null ? "–" : step === 0 ? count(n) : rate(n);
	const diff = (n: number) => (step === 0 ? signed(n) : difference(n * 100));
	const rows = result.rows.map((r) => {
		const old = prior?.rows.find((p) => p.value === r.value);
		const left = old ? score(old.steps) : null,
			right = score(r.steps);
		const delta = left != null && right != null ? right - left : null;
		const volume = r.steps[Math.max(0, step - 1)]?.actors ?? 0;
		const loss = delta != null ? delta * (step === 0 ? 1 : volume) : null;
		return {
			value: r.value,
			left,
			right,
			delta,
			loss,
			volume,
			reached: r.steps[step]?.actors ?? 0,
		};
	});
	const pick = query.get("focus");
	const focus =
		(pick ? rows.find((r) => r.value === pick) : null) ??
		rows.slice().sort((a, b) => (a.loss ?? Infinity) - (b.loss ?? Infinity))[0];
	const unit = q.privacy ? "sessions" : "accounts or unlinked visitor IDs";
	const total = Math.max(1, first.actors, prior?.steps[0]?.actors ?? 0);
	const purposeQuestion = definition.purpose
		? {
				signup: "Where do people drop off before signup?",
				activation: "Where do people drop off before activation?",
				purchase: "Where do people drop off before purchase?",
				engagement: "Which step loses engagement?",
				custom: "Where are people getting stuck?",
			}[definition.purpose]
		: "Where are people getting stuck?";
	const unclassified = !focus?.value || focus.value === "unknown";
	const caption =
		unclassified && result.overall_conversion != null ? (
			<>
				<VisitorText value={definition.name} wrap /> ·{" "}
				<span className="text-primary">{rate(result.overall_conversion)}</span>{" "}
				completed
			</>
		) : focus && focus.delta != null && focus.delta !== 0 ? (
			<>
				<VisitorText value={label(focus.value)} wrap /> ·{" "}
				<span className={tone(focus.delta)}>{diff(focus.delta)}</span>{" "}
				{step ? "in step completion" : "entrants"}
			</>
		) : (
			<>
				{count(selectedStep.actors)} reached <StepName step={name} />
			</>
		);
	const choice = choices(base, { step: step + 1 });
	const dimensionLabel = {
		device: "Device",
		channel: "Channel",
		browser: "Browser",
		country: "Country",
	}[by];
	const group = focus?.value;
	const fixedGroup =
		group &&
		(by === "channel"
			? Object.hasOwn(CHANNEL_LABELS, group)
			: by === "device"
				? ["mobile", "tablet", "desktop"].includes(group)
				: by === "country"
					? /^[A-Z]{2}$/.test(group)
					: /^[A-Za-z0-9 ._-]{1,60}$/.test(group))
			? group
			: null;
	const events = fixedGroup
		? await Events({ q, dimension: by, value: fixedGroup })
		: null;
	const layout =
		"grid grid-cols-[1fr_1fr_1fr_1fr] sm:grid-cols-[1fr_1fr_1.5fr_1fr_1fr] text-right items-center gap-2 sm:gap-4";
	return (
		<>
			<Brief
				question={
					<>
						<Route className="size-4" />
						{purposeQuestion}
					</>
				}
				heading={caption}
			>
				{unclassified && first.actors ? (
					<>
						{" "}
						{count(selectedStep.actors)} of{" "}
						{count(result.steps[Math.max(0, step - 1)]?.actors ?? 0)} reached{" "}
						<StepName step={name} />.{" "}
						{step > 0 &&
						prior?.steps[step]?.conversion != null &&
						selectedStep.conversion != null ? (
							<>
								Step completion moved from {rate(prior.steps[step]?.conversion)}{" "}
								to {rate(selectedStep.conversion)}.
							</>
						) : null}
					</>
				) : focus ? (
					<>
						<VisitorText value={label(focus.value)} wrap /> ·{" "}
						{count(focus.reached)} {step ? `of ${count(focus.volume)}` : ""}{" "}
						reached <StepName step={name} />.{" "}
						{focus.left != null ? (
							<>
								Previously {fmt(focus.left)}, now {fmt(focus.right)}.
							</>
						) : (
							"No comparable prior value."
						)}
					</>
				) : (
					"No matching entrants in this period."
				)}
			</Brief>
			{board}
			<section className={panel}>
				<div className={line}>
					<h2 className={title}>
						<VisitorText value={definition.name} wrap />
					</h2>
					<ReportLink q={q} report="funnels" query={base}>
						Funnel details
					</ReportLink>
				</div>
				<p className={note}>
					{purposeLabel(definition, q)} · {unit} · {definition.window_days} day
					window
				</p>
				<p className={`mt-4 ${subtle}`}>
					Solid · reached &nbsp; Shaded · lost at this step &nbsp; Dashed ·
					prior period
				</p>
				<div className="mt-2 grid grid-cols-2 gap-1 sm:grid-cols-[repeat(auto-fit,minmax(130px,1fr))]">
					{result.steps.map((point, i) => {
						const pathStep = definition.steps[i];
						if (!pathStep) return null;
						const previous = prior?.steps[i]?.actors;
						const height = (n: number) => (100 * n) / total;
						const loss = point.drop_off ?? 0;
						return (
							<ReportLink
								key={JSON.stringify([i, pathStep])}
								q={q}
								report="conversion"
								query={choices(base, { step: i + 1 })}
								testId="conversion-step"
								current={i === step}
								className={`${row} flex min-w-0 flex-col gap-1`}
							>
								<span className={note}>
									{i + 1}. <StepName step={pathStep} />
								</span>
								<strong className="mt-auto text-xl">
									{count(point.actors)}
								</strong>
								<svg
									aria-hidden="true"
									className="my-1 w-full rounded-md bg-muted"
									height="100"
								>
									<rect
										width="100%"
										y={100 - height(point.actors)}
										height={height(point.actors)}
										fill="var(--chart-line)"
										rx="2"
									/>
									<rect
										width="100%"
										y={100 - height(point.actors + loss)}
										height={height(loss)}
										fill="var(--chart-line)"
										opacity=".17"
									/>
									{previous != null ? (
										<line
											x1="0"
											x2="100%"
											y1={100 - height(previous)}
											y2={100 - height(previous)}
											stroke="var(--foreground)"
											strokeDasharray="5 4"
										/>
									) : null}
								</svg>
								<span>
									{i ? `${rate(point.conversion)} through` : "First step"}
								</span>
								<span className={subtle}>
									{i ? `${count(loss)} lost · ` : ""}
									{previous != null
										? `${count(previous)} prior`
										: "No prior value"}
								</span>
							</ReportLink>
						);
					})}
				</div>
				{!prior ? (
					<p className={note}>
						The earlier period is unavailable or the funnel changed.
					</p>
				) : null}
			</section>
			<section className={panel}>
				<div className={line}>
					<h2 className={title}>
						{previousStep ? (
							<>
								<StepName step={previousStep} /> →{" "}
							</>
						) : null}
						<StepName step={name} />
					</h2>
					<div className="flex flex-wrap items-center gap-1">
						{["Device", "Channel", "Browser", "Country"].map((n) => (
							<ReportLink
								key={n}
								q={q}
								report="conversion"
								current={dimensionLabel === n}
								className={segment}
								query={choices(choice, { by: n.toLowerCase() })}
							>
								{n}
							</ReportLink>
						))}
					</div>
				</div>
				<p className={note}>
					{step ? "Completion from the preceding step" : "Entrants"} · Groups
					use the first step.
				</p>
				<div className={`${layout} p-2 text-xs text-muted-foreground`}>
					<span className="text-left">{dimensionLabel}</span>
					<span>{step ? "Reached" : "Prior"}</span>
					<span className="hidden text-center sm:block">
						{step ? "Prior → Now · 0–100%" : "Entrants"}
					</span>
					<span>{step ? "Rate" : "Now"}</span>
					<span>Change</span>
				</div>
				{rows.map((r) => {
					const body = (
						<>
							<span className="text-left">
								<VisitorText value={label(r.value)} wrap />
							</span>
							<span>
								{step
									? `${count(r.reached)} / ${count(r.volume)}`
									: fmt(r.left)}
							</span>
							{step ? (
								<Connector before={r.left} now={r.right} />
							) : (
								<span className="hidden sm:block">
									<Meter value={r.reached} max={total} />
								</span>
							)}
							<span>{fmt(r.right)}</span>
							<span className={tone(r.delta ?? 0)}>
								{r.delta == null ? "–" : diff(r.delta)}
							</span>
						</>
					);
					return r.value ? (
						<ReportLink
							key={JSON.stringify(r.value)}
							q={q}
							report="conversion"
							query={choices(choice, { focus: r.value })}
							current={focus === r}
							className={`${row} ${layout} max-sm:text-xs`}
						>
							{body}
						</ReportLink>
					) : (
						<div className={`${row} ${layout}`} key={JSON.stringify(r.value)}>
							{body}
						</div>
					);
				})}
				{focus && step !== 0 && focus.left != null && focus.volume ? (
					<p className={`mt-3 ${note}`}>
						At the prior rate, {count(Math.round(focus.left * focus.volume))}{" "}
						would have completed this step. {count(focus.reached)} did.
						{focus.volume < 30 ? " Small sample." : ""}
					</p>
				) : null}
				{result.has_more || prior?.has_more ? (
					<p className={note}>
						Only the leading 100 groups per period are compared.
					</p>
				) : null}
				{events}
				{by === "channel" && fixedGroup ? (
					<ReportLink
						q={q}
						report="acquisition"
						query={choices(params, { channel: fixedGroup, funnel: slug })}
					>
						Inspect in Acquisition
					</ReportLink>
				) : null}
			</section>
			<StepComparisons data={now} />
			<Context q={q} />
			{result.country_lookup ? (
				<Country lookup={result.country_lookup} />
			) : null}
		</>
	);
}
