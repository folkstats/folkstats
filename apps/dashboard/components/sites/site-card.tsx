import { Banknote, Pin, SquareTerminal, UsersRound } from "lucide-react";
import Link from "next/link";
import { Help } from "@/components/help";
import { PinForm } from "@/components/sites/pin-form";
import { Sparkline } from "@/components/sites/sparkline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { VisitorText } from "@/components/visitor-text";
import type { SiteSummaryRow } from "@/lib/api/server";
import { formatMoney } from "@/lib/currency";
import { formatNumber } from "@/lib/format";
import { awaitingFirstEvent } from "@/lib/freshness";
import { siteHref } from "@/lib/site-href";
import { cn } from "@/lib/utils";

/**
 * One site of the Sites page, a card in the page's grid (#168). It holds the
 * host name, the visitors of the last 24 hours, net live revenue
 * and the line of the hours, and nothing else. A site that went silent shows it
 * in its line, which runs flat to the end, and the card has no freshness words.
 * A site that never received an event has a dashed border and says it waits
 * for the first event, with no visitor count or line. Live money
 * can arrive before the first visit. A connected site shows its net for each
 * currency, even at zero (#171).
 *
 * The name stays in the accessible label even when the host alone is visible.
 * The whole card is one link to the site's Overview, laid over the
 * card and named by the card's own text with `aria-labelledby`, as the rows of
 * the Overview's cards are. The domain wraps so a press anywhere
 * on it opens Overview. A long saved name has its own expansion button. The slug
 * goes into an address only through `siteHref`.
 *
 * With the owner's session the card has a pin button in its corner (#147),
 * above the link, and outside the text that names the link. Without one, as on
 * a page that could not read the session, it has none.
 */
export function SiteCard({
	site,
	index,
	sortByName,
	csrfToken,
}: {
	site: SiteSummaryRow;
	index: number;
	sortByName: boolean;
	csrfToken: string | null;
}) {
	const needsEvent = awaitingFirstEvent(site.freshness);
	const id = `site-card-${index}`;
	const archived = site.archived_at !== null;
	// No request for an icon leaves the dashboard. Use only a single letter
	// or digit from the host, or the slug if there is no host.
	const initial = (site.hostname || site.slug)
		.replace(/^www\./, "")
		.charAt(0)
		.toUpperCase();
	return (
		<li
			data-testid="site-card"
			data-slug={site.slug}
			data-pinned={site.pinned ? "true" : "false"}
			className={cn(
				"relative flex min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 hover:bg-accent/40",
				needsEvent && "border-dashed",
				archived && "opacity-70",
			)}
		>
			<Link
				prefetch={false}
				href={siteHref(site.slug)}
				aria-labelledby={id}
				className="absolute inset-0 rounded-xl"
			/>
			<div className="pointer-events-none relative flex min-w-0 items-center gap-2">
				<span
					data-testid="card-icon"
					aria-hidden="true"
					className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-xs font-semibold"
				>
					{/^[A-Z0-9]$/.test(initial) ? initial : "•"}
				</span>
				<div id={id} className="flex min-w-0 flex-1 items-center gap-2">
					<div className="min-w-0 text-sm font-medium [&_button]:pointer-events-auto">
						{site.hostname ? (
							<p data-testid="card-hostname">
								<VisitorText value={site.hostname} wrap />
							</p>
						) : null}
						{sortByName || !site.hostname ? (
							<p
								data-testid="card-name"
								className={cn(
									"truncate",
									site.hostname && "text-xs font-normal text-muted-foreground",
								)}
							>
								<VisitorText value={site.name} />
							</p>
						) : (
							<bdi data-testid="card-name" className="sr-only">
								{site.name}
							</bdi>
						)}
					</div>
					{site.pinned ? <span className="sr-only">Pinned</span> : null}
					{archived ? (
						<Badge variant="outline" className="shrink-0">
							Archived
						</Badge>
					) : null}
				</div>
				{csrfToken !== null ? (
					<div className="pointer-events-auto -my-1 -mr-1 flex shrink-0">
						{!archived && (
							<Button
								asChild
								variant="ghost"
								size="icon-sm"
								className="text-muted-foreground"
							>
								<Link
									href={`/setup/${encodeURIComponent(site.slug)}`}
									prefetch={false}
									aria-label={`Set up ${site.hostname || site.slug}`}
									title="Site setup"
								>
									<SquareTerminal aria-hidden="true" />
								</Link>
							</Button>
						)}
						<PinForm site={site} csrfToken={csrfToken} />
					</div>
				) : site.pinned ? (
					<Pin
						aria-hidden="true"
						fill="currentColor"
						className="mr-1 size-4 shrink-0"
					/>
				) : null}
			</div>
			<dl className="pointer-events-none relative flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
				{needsEvent ? (
					<div className="text-sm text-muted-foreground">
						<dt className="sr-only">Visitors</dt>
						<dd>Waiting for the first event</dd>
					</div>
				) : (
					<div className="flex min-w-0 items-center gap-1">
						<dt>
							<Help
								label="Visitors"
								className="pointer-events-auto -ml-1"
								icon={<UsersRound aria-hidden="true" className="size-4" />}
							>
								Visitors in the last 24 hours.
							</Help>
						</dt>
						<dd
							data-testid="card-visitors"
							className="text-lg font-semibold tabular-nums wrap-anywhere"
						>
							{formatNumber(site.last_24h.visitors)}
						</dd>
					</div>
				)}
				{site.analytics_mode !== "extended" ? (
					<div className="min-w-0">
						<dt className="sr-only">Mode</dt>
						<dd className="mt-1">
							<Badge variant="outline">
								{site.analytics_mode === "privacy"
									? "Privacy mode"
									: "Unavailable"}
							</Badge>
						</dd>
					</div>
				) : !needsEvent || site.revenue ? (
					<div
						data-testid="card-revenue"
						className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1"
					>
						<dt>
							<Help
								label="Net revenue"
								className="pointer-events-auto"
								icon={<Banknote aria-hidden="true" className="size-4" />}
							>
								Net revenue in the last 24 hours, by currency. Live payments
								only.
							</Help>
						</dt>
						{site.revenue ? (
							site.revenue.last_24h.map(
								({ currency, net_minor, minor_unit_digits }) => (
									<dd
										key={currency}
										className="col-start-2 text-right text-lg font-semibold tabular-nums wrap-anywhere"
									>
										{net_minor === null
											? `${currency} unavailable`
											: formatMoney(
													net_minor,
													currency,
													minor_unit_digits,
													"symbol",
												)}
									</dd>
								),
							)
						) : (
							<dd className="text-xs leading-7 text-muted-foreground">
								Not connected
							</dd>
						)}
					</div>
				) : null}
			</dl>
			{!needsEvent ? (
				<div className="pointer-events-none relative mt-auto">
					<Sparkline values={site.hourly.map((point) => point.visitors)} />
				</div>
			) : null}
		</li>
	);
}
