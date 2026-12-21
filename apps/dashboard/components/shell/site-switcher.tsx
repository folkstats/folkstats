"use client";

import { ChevronsUpDown } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { siteHref } from "@/lib/site-href";

export type SiteOption = { slug: string; name: string; hostnames?: string[] };

/**
 * The switcher in the top bar. It takes its list as data. A null list means
 * the list could not be read, which is not the same as an install with no
 * sites. Names and slugs are written by the owner and are shown as text. A
 * slug goes into an address only through `siteHref`.
 */
export function SiteSwitcher({
	sites,
	current,
}: {
	sites: SiteOption[] | null;
	current: string | null;
}) {
	const [query, setQuery] = useState("");
	const [open, setOpen] = useState(false);
	const needle = query.trim().toLowerCase();
	const shown =
		sites === null
			? []
			: sites.filter(
					(site) =>
						needle === "" ||
						site.name.toLowerCase().includes(needle) ||
						site.slug.toLowerCase().includes(needle) ||
						(site.hostnames ?? []).some((host) =>
							host.toLowerCase().includes(needle),
						),
				);
	const label =
		sites?.find((site) => site.slug === current)?.name ??
		// With no list, the slug is all there is. With a list that lacks it, the
		// address names no site, so the button does not claim one.
		(sites === null ? current : null) ??
		"All sites";

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setQuery("");
			}}
		>
			<PopoverTrigger asChild>
				<Button
					variant="outline"
					size="sm"
					aria-label={`Choose a site. The current one is ${label}.`}
					className="max-w-48 justify-between"
				>
					<span className="truncate">{label}</span>
					<ChevronsUpDown aria-hidden="true" className="opacity-50" />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-64 space-y-2 p-2">
				<Input
					className="[&::-webkit-search-cancel-button]:hidden"
					type="search"
					role="searchbox"
					aria-label="Search sites"
					placeholder="Search sites"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					autoFocus
				/>
				<ul className="max-h-64 space-y-0.5 overflow-y-auto">
					<li>
						<SiteLink
							href={sites?.length === 1 ? "/?sites=all" : "/"}
							text="All sites"
							active={current === null}
							onNavigate={() => setOpen(false)}
						/>
					</li>
					{shown.map((site) => (
						<li key={site.slug}>
							<SiteLink
								href={siteHref(site.slug)}
								text={site.name}
								title={site.slug}
								active={site.slug === current}
								onNavigate={() => setOpen(false)}
							/>
						</li>
					))}
				</ul>
				<Note count={shown.length} sites={sites} />
			</PopoverContent>
		</Popover>
	);
}

function SiteLink({
	href,
	text,
	title,
	active,
	onNavigate,
}: {
	href: string;
	text: string;
	title?: string;
	active: boolean;
	onNavigate: () => void;
}) {
	return (
		<Link
			href={href}
			title={title}
			aria-current={active ? "page" : undefined}
			onClick={onNavigate}
			className="block truncate rounded-md px-2 py-1.5 text-sm hover:bg-accent aria-[current=page]:font-medium"
		>
			{text}
		</Link>
	);
}

function Note({ count, sites }: { count: number; sites: SiteOption[] | null }) {
	if (sites === null)
		return (
			<p className="px-2 pb-1 text-sm text-muted-foreground">
				The list of sites is not available.
			</p>
		);
	if (sites.length === 0)
		return (
			<p className="px-2 pb-1 text-sm text-muted-foreground">No sites yet.</p>
		);
	if (count === 0)
		return (
			<p className="px-2 pb-1 text-sm text-muted-foreground">
				No site matches.
			</p>
		);
	return null;
}
