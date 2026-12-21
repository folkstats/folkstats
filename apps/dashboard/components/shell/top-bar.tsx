"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { createContext, type ReactNode, useState } from "react";
import type { ThemeChoice } from "@/lib/theme";
import { RouteSiteSwitcher } from "./route-site-switcher";
import { SignOut } from "./sign-out";
import type { SiteOption } from "./site-switcher";
import { ThemeToggle } from "./theme-toggle";

export const SiteControls = createContext<{
	brand: ReactNode;
	switcher: ReactNode;
	theme: ReactNode;
	signOut: ReactNode;
} | null>(null);

/** Reuse the owner's chrome inside the site rail without another sites read. */
export function TopBar({
	children,
	sites,
	theme,
	csrfToken = null,
}: {
	children?: ReactNode;
	sites: SiteOption[] | null;
	theme: ThemeChoice;
	/** The session's CSRF token, or null without a session (#47). */
	csrfToken?: string | null;
}) {
	const { slug } = useParams();
	const [choice, setChoice] = useState(theme);
	const controls = {
		brand: (
			<Link
				prefetch={false}
				href="/"
				aria-label="Folkstats"
				className="inline-flex items-center gap-2 font-display font-[610] tracking-[-0.05em]"
			>
				<svg
					aria-hidden="true"
					width="24"
					height="24"
					viewBox="0 0 512 512"
					fill="currentColor"
				>
					<path
						fillRule="evenodd"
						d="M256 0A256 256 0 1 1 256 512A256 256 0 1 1 256 0ZM90 340 206.61 184 260.61 256.2408 198 340ZM240.5 340 390 340 390 140Z"
					/>
				</svg>
				<span>Folkstats</span>
			</Link>
		),
		switcher: csrfToken !== null ? <RouteSiteSwitcher sites={sites} /> : null,
		theme: <ThemeToggle choice={choice} onChange={setChoice} />,
		signOut: csrfToken !== null ? <SignOut csrfToken={csrfToken} /> : null,
	};
	if (typeof slug === "string" && csrfToken !== null)
		return (
			<SiteControls.Provider value={controls}>{children}</SiteControls.Provider>
		);
	return (
		<>
			<header className="border-b">
				<div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
					{controls.brand}
					{controls.switcher}
					<div className="ml-auto flex items-center gap-1">
						{controls.theme}
						{controls.signOut}
					</div>
				</div>
			</header>
			<main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">{children}</main>
		</>
	);
}
