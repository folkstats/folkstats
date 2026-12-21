"use client";

import { CalendarDays, ChevronDown } from "lucide-react";
import { type ReactNode, Suspense, useId, useState } from "react";
import { Help } from "@/components/help";
import { AdvancedButton } from "@/components/shell/advanced-button";
import { DateRange, type PickerRange } from "@/components/shell/date-range";
import { FilterChips } from "@/components/shell/filter-chips";
import { SiteHeading } from "@/components/shell/site-heading";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { RANGES } from "@/lib/query-state";

function RangePicker({ range }: { range: PickerRange }) {
	const [open, setOpen] = useState(false);
	const id = useId();
	const label =
		range.kind === "dates"
			? `${range.from} to ${range.to}`
			: RANGES.find((preset) => preset.value === range.preset)?.name;
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="outline"
					aria-label="Date range"
					aria-describedby={id}
					className="max-w-full max-sm:gap-1 max-sm:has-[>svg]:px-2"
				>
					<CalendarDays aria-hidden="true" className="hidden sm:block" />
					<span id={id} className="truncate">
						{label}
					</span>
					<ChevronDown
						aria-hidden="true"
						className="size-3.5 text-muted-foreground"
					/>
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				collisionPadding={8}
				aria-label="Choose dates"
				className="max-h-(--radix-popover-content-available-height) w-max min-w-48 max-w-[90vw] overflow-y-auto p-1"
			>
				<DateRange current={range} onPick={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	);
}

/** Only disclosure state lives here. The selected values stay in the URL. */
export function ReportToolbar({
	hostname,
	name,
	range,
	zone,
	dates,
	count,
	showAudience,
	children,
}: {
	hostname: string | undefined;
	name: string;
	range: PickerRange | null;
	zone?: string;
	dates: string | null;
	count: number;
	showAudience?: boolean;
	children: ReactNode;
}) {
	const [expanded, setExpanded] = useState(false);
	const id = useId();
	return (
		<div className="flex flex-wrap items-center gap-x-2 gap-y-3">
			<div className="mr-auto flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-1 sm:flex-1">
				<SiteHeading name={name} hostname={hostname} />
				{range && zone ? (
					<span
						data-testid="range-label"
						className="inline-flex items-center gap-1 text-sm wrap-anywhere text-muted-foreground"
					>
						{zone}
						{dates ? <Help label="reporting dates">{dates}</Help> : null}
					</span>
				) : null}
			</div>
			{range ? <RangePicker range={range} /> : null}
			<AdvancedButton
				id={id}
				expanded={expanded}
				setExpanded={setExpanded}
				count={count}
			/>
			{showAudience && (
				<Suspense fallback={null}>
					<FilterChips summary />
				</Suspense>
			)}
			<div
				id={id}
				hidden={!expanded}
				className="min-w-0 basis-full space-y-2 rounded-xl border p-3 text-sm [&_nav]:text-sm [&_fieldset]:text-sm [&_[data-slot=badge]]:text-sm"
			>
				{children}
			</div>
		</div>
	);
}
