import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type { Dates, Question } from "@/lib/founder";
import { hrefWith } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";
import { cn } from "@/lib/utils";
export const panel = "min-w-0 rounded-2xl border bg-card p-4 sm:p-5 shadow-sm";
export const note = "text-sm text-muted-foreground";
export const subtle = "text-xs text-muted-foreground";
export const segment =
	"inline-flex min-h-9 items-center rounded-lg px-3 py-1 text-sm hover:bg-muted aria-current:bg-accent aria-current:text-accent-foreground aria-current:font-medium";
export const line = "flex flex-wrap items-center justify-between gap-3";
export const row =
	"rounded-lg p-2 text-sm tabular-nums hover:bg-muted aria-current:bg-accent/65 aria-current:font-medium";
export const title = "text-base font-semibold tracking-tight";
export function tone(n: number) {
	return n > 0
		? "text-[var(--positive)]"
		: n < 0
			? "text-destructive"
			: "text-muted-foreground";
}
export function period(d: Dates) {
	return d.from === d.to ? d.from : `${d.from} to ${d.to}`;
}
export function choices(
	base: URLSearchParams,
	changes: Record<string, string | number | null>,
) {
	const next = new URLSearchParams(base);
	for (const [k, v] of Object.entries(changes)) {
		if (v == null) next.delete(k);
		else next.set(k, String(v));
	}
	return next;
}
export type Destination =
	| "acquisition"
	| "conversion"
	| "changes"
	| "events"
	| "funnels"
	| "search"
	| "revenue"
	| "";
export function ReportLink({
	q,
	report,
	query = q.params,
	children,
	current = false,
	className,
	label,
	testId,
}: {
	q: Question;
	report: Destination;
	query?: URLSearchParams;
	children: ReactNode;
	current?: boolean;
	className?: string;
	label?: string;
	testId?: string;
}) {
	const path = report ? siteHref(q.slug, report) : siteHref(q.slug);
	return (
		<Link
			href={hrefWith(path, query)}
			prefetch={false}
			scroll={!className}
			aria-current={current ? "true" : undefined}
			aria-label={label}
			data-testid={testId}
			className={
				className ??
				"inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
			}
		>
			{children}
			{className ? null : (
				<ArrowUpRight className="size-4" aria-hidden="true" />
			)}
		</Link>
	);
}
export function Brief({
	question,
	heading,
	children,
}: {
	question?: ReactNode;
	heading: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="space-y-2 rounded-2xl bg-gradient-to-r from-accent/75 to-muted/70 p-5 sm:p-6">
			{question ? (
				<div className="flex items-center gap-2 text-sm font-medium text-accent-foreground">
					{question}
				</div>
			) : null}
			<h2 className="text-balance text-[1.625rem] leading-tight tracking-[-0.05em] wrap-anywhere sm:text-4xl">
				{heading}
			</h2>
			<div className="text-sm">{children}</div>
		</section>
	);
}
export function Message({
	title: heading,
	children,
	error = false,
}: {
	title: string;
	children: ReactNode;
	error?: boolean;
}) {
	return (
		<section
			className={cn(panel, "space-y-2")}
			role={error ? "alert" : undefined}
		>
			<h2 className={title}>{heading}</h2>
			<div className={note}>{children}</div>
		</section>
	);
}
export function Meter({
	value,
	max,
	color = "var(--chart-line)",
}: {
	value: number;
	max: number;
	color?: string;
}) {
	return (
		<svg
			aria-hidden="true"
			width="100%"
			height="9"
			className="rounded-sm bg-muted"
		>
			<rect
				width={`${max > 0 ? (100 * Math.abs(value)) / max : 0}%`}
				height="9"
				rx="3"
				fill={color}
			/>
		</svg>
	);
}
