"use client";
import { track } from "@folkstats/web/browser";
import type { MouseEvent } from "react";
import { placements, profiles } from "./profiles";

const href =
	process.env.NEXT_PUBLIC_EXAMPLE_SHOP || "https://destination.example/shop";

export function OutboundLinks({ slug }: { slug: string }) {
	const page_id = profiles.get(slug);
	function handlers(link_type: "primary" | "secondary") {
		function activate(event: MouseEvent<HTMLAnchorElement>) {
			if (
				event.defaultPrevented ||
				!page_id ||
				location.pathname !== `/profiles/${slug}` ||
				new URLSearchParams(location.search).has("preview")
			)
				return;
			const link_id = placements.get(page_id)?.[link_type];
			if (link_id) track("outbound_click", { page_id, link_id, link_type });
		}
		return {
			onClick(event: MouseEvent<HTMLAnchorElement>) {
				if (event.button === 0) activate(event);
			},
			onAuxClick(event: MouseEvent<HTMLAnchorElement>) {
				if (event.button === 1) activate(event);
			},
		};
	}
	return (
		<>
			<p>
				<a href={href} id="primary" rel="noreferrer" {...handlers("primary")}>
					<svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20">
						<path d="M4 16L16 4M4 4H16V16" stroke="currentColor" fill="none" />
					</svg>
					Visit shop
				</a>
			</p>
			<p>
				<a
					href={href}
					id="secondary"
					target="_blank"
					rel="noreferrer"
					{...handlers("secondary")}
				>
					Open shop in a new tab
				</a>
			</p>
		</>
	);
}
