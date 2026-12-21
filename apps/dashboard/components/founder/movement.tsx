import { difference } from "@/components/comparison";
import { VisitorText } from "@/components/visitor-text";
import { CHANNEL_LABELS, type Channel } from "@/lib/channels";
import { formatMoney } from "@/lib/currency";
import { formatNumber as count } from "@/lib/format";
import {
	breakdown,
	chooseFunnel,
	type Question,
	type Row,
	rate,
	signed,
} from "@/lib/founder";
import { compareGroups, type Period } from "@/lib/founder-period";
import { listFunnels } from "@/lib/funnels";
import { compareFunnel, purposeLabel, StepName } from "./funnel-summary";
import {
	choices,
	line,
	Message,
	note,
	panel,
	ReportLink,
	segment,
	subtle,
	title,
	tone,
} from "./shared";

const splits = {
	channel: "Channel",
	device: "Device",
	landing_page: "Entry page",
};
type Split = keyof typeof splits;
const columns =
	"grid grid-cols-[minmax(0,1.3fr)_1fr_1fr_1fr] items-center gap-2 text-right tabular-nums text-xs sm:text-sm";
const header = (
	<div className={`${columns} mt-4 pb-2 text-muted-foreground`}>
		<span />
		<span>Earlier</span>
		<span>Later</span>
		<span>Change</span>
	</div>
);
const fmt = (n: number | null) => (n == null ? "–" : count(n));

function GroupLabel({ value, by }: { value: string | null; by: Split }) {
	const label =
		value && by === "channel" && Object.hasOwn(CHANNEL_LABELS, value)
			? CHANNEL_LABELS[value as Channel]
			: value;
	return (
		<span className="min-w-0 text-left">
			<VisitorText value={label ?? "No value"} wrap />
		</span>
	);
}

async function pair(q: Question, dimension: Split) {
	const [a, b] = await Promise.all(
		[q.prior, q.dates].map((d) =>
			breakdown(q, d, dimension, q.where, false, 100),
		),
	);
	return a && b ? { a, b } : null;
}
type Groups = Awaited<ReturnType<typeof pair>>;
function Audience({
	groups,
	dimension,
	old,
	now,
}: {
	groups: Groups;
	dimension: "channel" | "device";
	old: number;
	now: number;
}) {
	if (!groups || !old || !now)
		return (
			<Message title="Audience mix">
				Both periods need visitors and a breakdown to compare shares.
			</Message>
		);
	const rows = compareGroups(groups.a, groups.b, (r) => r.metrics.visitors);
	return (
		<section className={panel}>
			<h2 className={title}>Audience mix</h2>
			<p className={note}>
				Share of visitors by {dimension} · Earlier and later
			</p>
			{header}
			{rows
				.filter((r) => r.before || r.after)
				.map(({ value, before, after }) => {
					const a = before == null ? null : before / old,
						b = after == null ? null : after / now;
					const delta = a != null && b != null ? (b - a) * 100 : null;
					return (
						<div key={JSON.stringify(value)} className="border-t py-2">
							<div className={columns}>
								<GroupLabel by={dimension} value={value} />
								<span>{rate(a)}</span>
								<span>{rate(b)}</span>
								<strong>{difference(delta)}</strong>
							</div>
							<svg aria-hidden="true" width="100%" height="13" className="mt-1">
								{a != null ? (
									<rect
										width={`${Math.min(100, a * 100)}%`}
										height="5"
										rx="2"
										fill="var(--chart-line-muted)"
									/>
								) : null}
								{b != null ? (
									<rect
										y="8"
										width={`${Math.min(100, b * 100)}%`}
										height="5"
										rx="2"
										fill="var(--chart-line)"
									/>
								) : null}
							</svg>
						</div>
					);
				})}
			<p className={subtle}>
				A visitor may appear on more than one {dimension}.
			</p>
		</section>
	);
}

function Balance({ delta, peak }: { delta: number; peak: number }) {
	const length = (49 * Math.abs(delta)) / peak;
	return (
		<svg
			aria-hidden="true"
			className="hidden sm:block"
			width="100%"
			height="22"
		>
			<line x1="50%" x2="50%" y1="0" y2="22" stroke="var(--muted-foreground)" />
			<rect
				x={`${delta < 0 ? 50 - length : 50}%`}
				width={`${length}%`}
				y="4"
				height="14"
				rx="3"
				fill={delta < 0 ? "var(--destructive)" : "var(--chart-line)"}
			/>
		</svg>
	);
}
export function changeParams(q: Question) {
	return choices(q.params, {
		marker: q.query.get("marker"),
		funnel: q.query.get("funnel"),
		movement: q.query.get("movement"),
		after: q.query.get("after"),
	});
}

export async function Movement({
	q,
	old,
	now,
	goals,
	views,
	label,
}: {
	q: Question;
	old: number;
	now: number;
	goals: boolean;
	views: boolean;
	label: string;
}) {
	const selected = q.query.get("movement");
	const by =
		selected === "device" || selected === "landing_page" ? selected : "channel";
	const devices = await pair(q, "device");
	const data = by === "device" ? devices : await pair(q, by);
	const knownDevices =
		devices &&
		[...devices.a.rows, ...devices.b.rows].some(
			(r) => r.value && r.value !== "unknown" && r.metrics.visitors,
		);
	const audience = knownDevices
		? devices
		: by === "channel"
			? data
			: await pair(q, "channel");
	const measure = (r: Row) =>
		goals
			? r.conversions?.visitors
			: views
				? r.metrics.pageviews
				: r.metrics.visitors;
	const all = data ? compareGroups(data.a, data.b, measure) : [];
	const ranked = all
		.filter((r) => r.delta !== null)
		.sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));
	const rows = ranked
		.slice(0, 10)
		.sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0));
	const peak = Math.max(1, ...rows.map((r) => Math.abs(r.delta ?? 0)));
	const layout =
		"grid grid-cols-[minmax(0,1.4fr)_1fr_1fr_1fr] gap-2 sm:grid-cols-[minmax(0,1.5fr)_1fr_2fr_1fr_1fr] items-center text-right text-xs sm:text-sm tabular-nums";
	return {
		audience: (
			<Audience
				groups={audience}
				dimension={knownDevices ? "device" : "channel"}
				old={old}
				now={now}
			/>
		),
		movement: (
			<section className={panel}>
				<div className={line}>
					<div>
						<h2 className={title}>Gains and losses</h2>
						<p className={note}>
							{label} by {splits[by].toLowerCase()} · Largest changes
						</p>
					</div>
					<div className="flex flex-wrap">
						{Object.entries(splits).map(([key, name]) => (
							<ReportLink
								key={key}
								q={q}
								report="changes"
								className={segment}
								current={key === by}
								query={choices(changeParams(q), { movement: key })}
							>
								{name}
							</ReportLink>
						))}
					</div>
				</div>
				{rows.length ? (
					<>
						<div className={`${layout} mt-4 pb-2 text-muted-foreground`}>
							<span className="text-left">{splits[by]}</span>
							<span>Earlier</span>
							<span className="hidden text-center sm:block">
								Loss ← 0 → Gain
							</span>
							<span>Later</span>
							<span>Change</span>
						</div>
						{rows.map(({ value, before, after, delta }) => (
							<div
								className={`${layout} border-t py-3`}
								key={JSON.stringify(value)}
							>
								<GroupLabel value={value} by={by} />
								<span>{fmt(before)}</span>
								<Balance delta={delta ?? 0} peak={peak} />
								<span>{fmt(after)}</span>
								<strong className={tone(delta ?? 0)}>
									{signed(delta ?? 0)}
								</strong>
							</div>
						))}
					</>
				) : (
					<p className="mt-4 text-sm">
						{data
							? "No comparable groups."
							: "The breakdown is unavailable for this selection."}
					</p>
				)}
				{data?.a.has_more || data?.b.has_more || all.length > ranked.length ? (
					<p className={subtle}>
						Compared up to 100 groups per period. Missing values in partial
						rankings are excluded.
					</p>
				) : null}
				{goals || !views ? (
					<p className={subtle}>Visitors can belong to multiple groups.</p>
				) : null}
			</section>
		),
	};
}

export async function FunnelChanges({ q }: { q: Question }) {
	const after = q.query.get("after");
	const list = await listFunnels(q.id, after);
	if (typeof list === "string")
		return (
			<Message title="Funnel changes" error>
				{list}{" "}
				<ReportLink
					q={q}
					report="changes"
					query={choices(changeParams(q), { after: null })}
				>
					First funnels
				</ReportLink>
			</Message>
		);
	const slug = chooseFunnel(
		list,
		q.site.primaryFunnel,
		q.query.get("funnel"),
		after,
	);
	if (!slug && !after && !list.funnels.length) return null;
	const current = slug ? await compareFunnel(q, slug) : null;
	const data = typeof current === "string" ? null : current;
	const base = changeParams(q);
	const a = data?.prior?.overall_conversion,
		b = data?.result.overall_conversion;
	return (
		<section aria-label="Funnel changes" className={panel}>
			<h2 className={title}>Funnel changes</h2>
			{list.funnels.length > 1 || after || list.next_after || !data ? (
				<div className="mt-2 flex flex-wrap gap-1">
					{list.funnels.map((f) => (
						<ReportLink
							key={f.slug}
							q={q}
							report="changes"
							current={f.slug === slug}
							query={choices(base, { funnel: f.slug })}
							className={`${segment} max-w-full`}
						>
							<VisitorText value={f.name} wrap />
						</ReportLink>
					))}
					{after ? (
						<ReportLink
							q={q}
							report="changes"
							query={choices(base, { after: null })}
						>
							First funnels
						</ReportLink>
					) : null}
					{list.next_after ? (
						<ReportLink
							q={q}
							report="changes"
							query={choices(base, { after: list.next_after })}
						>
							More funnels
						</ReportLink>
					) : null}
				</div>
			) : null}
			{data ? (
				<>
					<p className={`${note} mt-2`}>
						<VisitorText value={data.definition.name} wrap /> ·{" "}
						{purposeLabel(data.definition, q)} ·{" "}
						{q.privacy ? "Sessions" : "Actors"} · {data.definition.window_days}d
					</p>
					{header}
					{data.definition.steps.map((step, i) => {
						const n = data.result.steps[i]?.actors,
							m = data.prior?.steps[i]?.actors;
						const delta = n != null && m != null ? n - m : null;
						return (
							<div
								className={`${columns} border-t py-3`}
								key={JSON.stringify([i, step])}
							>
								<span className="min-w-0 text-left">
									{i + 1}. <StepName step={step} />
								</span>
								<span>{fmt(m ?? null)}</span>
								<span>{fmt(n ?? null)}</span>
								<strong className={tone(delta ?? 0)}>
									{delta == null ? "–" : signed(delta)}
								</strong>
							</div>
						);
					})}
					<div className={`${columns} border-t py-3 font-medium`}>
						<span className="text-left">Completed</span>
						<span>{rate(a)}</span>
						<span>{rate(b)}</span>
						<span>
							{difference(a != null && b != null ? (b - a) * 100 : null)}
						</span>
					</div>
					{!data.prior ? (
						<p className={note}>
							Earlier results could not be verified against these steps.
						</p>
					) : null}
					<ReportLink
						q={q}
						report="conversion"
						query={choices(q.params, {
							range: null,
							...q.dates,
							funnel: slug ?? null,
						})}
					>
						Inspect later period
					</ReportLink>
				</>
			) : (
				<p className={note}>
					{typeof current === "string"
						? current
						: "Choose a funnel to compare its steps."}
				</p>
			)}
		</section>
	);
}

export function Business({ q, a, b }: { q: Question; a: Period; b: Period }) {
	if (
		!a.net ||
		!b.net ||
		!a.business ||
		!b.business ||
		a.net.currency !== b.net.currency ||
		a.net.digits !== b.net.digits
	)
		return null;
	if (
		!a.business.purchases &&
		!b.business.purchases &&
		!a.net.total &&
		!b.net.total &&
		!a.net.others &&
		!b.net.others
	)
		return null;
	const { currency, digits } = a.net;
	const money = (n: number) => formatMoney(n, currency, digits, "symbol");
	const rows = [
		["New customers", a.business.customers, b.business.customers, count],
		["Payments", a.business.purchases, b.business.purchases, count],
		["Gross sales", a.business.gross, b.business.gross, money],
		["Refunds", a.business.refunds, b.business.refunds, money],
		["Net revenue", a.net.total, b.net.total, money],
	] as const;
	return (
		<section className={panel}>
			<h2 className={title}>Business outcomes</h2>
			{header}
			{rows.map(([name, v, w, format]) => {
				const n = w - v;
				return (
					<div key={name} className={`${columns} wrap-anywhere border-t py-3`}>
						<span className="text-left">{name}</span>
						<span>{format(v)}</span>
						<span>{format(w)}</span>
						<strong className={tone(name === "Refunds" ? -n : n)}>
							{Number.isSafeInteger(n) ? (n > 0 ? "+" : "") + format(n) : "–"}
						</strong>
					</div>
				);
			})}
			<p className={`${subtle} mb-2`}>
				Counts cover all currencies. Amounts in {currency} only.
			</p>
			<ReportLink
				q={q}
				report="revenue"
				query={choices(q.params, { range: null, ...q.dates })}
			>
				Revenue in the later period
			</ReportLink>
		</section>
	);
}
