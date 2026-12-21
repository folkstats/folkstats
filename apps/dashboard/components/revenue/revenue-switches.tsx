import { FlaskConical } from "lucide-react";
import Link from "next/link";
import { Help } from "@/components/help";
import { hrefWith } from "@/lib/query-state";
import {
	MODES,
	type RevenueView,
	TOUCHES,
	withMode,
	withTouch,
} from "@/lib/revenue-view";

const LINK =
	"rounded-md px-2.5 py-1 text-muted-foreground hover:text-foreground aria-[current=true]:bg-accent aria-[current=true]:text-foreground";

/**
 * The two switches of the Revenue page (#70), the touch the money is credited
 * to and live or test money. Each choice is a link to this same page with a
 * changed query, so the view stays in the address.
 */
export function RevenueSwitches({
	pathname,
	params,
	view,
}: {
	pathname: string;
	params: URLSearchParams;
	view: RevenueView;
}) {
	return (
		<div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
			<nav
				aria-label="Credit money to"
				className="flex flex-wrap items-center gap-1"
			>
				<span className="inline-flex items-center gap-1 text-muted-foreground">
					Credit money to
					<Help label="revenue attribution">
						First touch credits the earliest eligible visit. Last touch credits
						the latest non-direct visit in the lookback window and falls back to
						Direct. Filters use the credited channel, source, campaign and
						landing page.
					</Help>
				</span>
				{TOUCHES.map((touch) => (
					<Link
						key={touch.value}
						href={hrefWith(pathname, withTouch(params, touch.value))}
						aria-current={touch.value === view.touch ? "true" : undefined}
						className={LINK}
					>
						{touch.label}
					</Link>
				))}
			</nav>
			<nav aria-label="Money" className="flex flex-wrap items-center gap-1">
				<span className="pr-1 text-muted-foreground">Money</span>
				{MODES.map((mode) => (
					<Link
						key={mode.value}
						href={hrefWith(pathname, withMode(params, mode.value))}
						aria-current={mode.value === view.mode ? "true" : undefined}
						className={LINK}
					>
						{mode.label}
					</Link>
				))}
			</nav>
		</div>
	);
}

/**
 * The band that says the page shows test money. It is drawn in the inverse of
 * the page, the foreground as its background, so it stands out in both themes
 * and in a greyscale screenshot without a colour of its own. It sits above
 * every number. Live money has no band at all.
 */
export function TestMoneyBand({ touch }: { touch?: string }) {
	return (
		<div
			data-testid="test-money"
			role="note"
			className="flex items-start gap-3 rounded-xl bg-foreground px-4 py-3 text-background"
		>
			<FlaskConical aria-hidden="true" className="mt-0.5 size-5 shrink-0" />
			<div className="space-y-0.5">
				<p className="font-semibold">
					Test money{touch ? ` · ${touch}` : null}
				</p>
				<p className="text-sm">
					Every amount on this page comes from the payment provider's test mode.
					None of it is real money.
				</p>
			</div>
		</div>
	);
}
