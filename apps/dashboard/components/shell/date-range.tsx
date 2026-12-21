"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { buttonVariants } from "@/components/ui/button";
import {
	hrefWith,
	parseRangeChoice,
	RANGES,
	type RangeChoice,
	withRange,
} from "@/lib/query-state";
import { cn } from "@/lib/utils";

export type PickerRange = RangeChoice & { menuLabel?: string };

/** Reports can resolve dates even when the address has no range. Only the
 * standalone control defaults to the API's preset in that case. */
export function DateRange({
	current,
	onPick,
}: {
	current?: PickerRange;
	onPick?: () => void;
}) {
	const pathname = usePathname();
	const params = useSearchParams();
	const choice = current ?? parseRangeChoice(params);
	const active = choice.kind === "preset" ? choice.preset : null;
	return (
		<nav
			aria-label="Date range"
			className={
				onPick ? "grid gap-0.5" : "flex flex-wrap items-center gap-0.5"
			}
		>
			{choice.kind === "dates" ? (
				<span
					aria-current="true"
					className={cn(
						buttonVariants({ variant: "ghost", size: "sm" }),
						"bg-accent px-2.5 text-foreground",
						onPick && "h-auto min-h-9 justify-start whitespace-normal",
					)}
				>
					{current?.menuLabel ?? `${choice.from} to ${choice.to}`}
				</span>
			) : null}
			{RANGES.map((range) => (
				<Link
					key={range.value}
					onClick={onPick}
					href={hrefWith(pathname, withRange(params, range.value))}
					aria-current={range.value === active ? "true" : undefined}
					aria-label={range.name}
					title={range.name}
					className={cn(
						buttonVariants({ variant: "ghost", size: "sm" }),
						"px-2.5 text-muted-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground",
						onPick && "h-9 justify-start",
					)}
				>
					{onPick ? range.name : range.label}
				</Link>
			))}
		</nav>
	);
}
