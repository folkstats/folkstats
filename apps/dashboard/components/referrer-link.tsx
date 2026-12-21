import { ExternalLink } from "lucide-react";
import { VisitorText } from "@/components/visitor-text";
import { referrerHref } from "@/lib/referrer-link";

/**
 * A referrer host as text, and a link only when the value is a plain host
 * name. The link is built from `referrerHref`, which sets the scheme and keeps
 * nothing but the checked name, and it opens in a new tab with no referrer so
 * the dashboard's address is not sent to a stranger's site. The text is the
 * same value in both cases, so the person sees where the link goes. A value
 * that does not pass is only text.
 */
export function ReferrerLink({ value }: { value: string }) {
	const href = referrerHref(value);
	return (
		<span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
			<VisitorText value={value} />
			{href === null ? null : (
				<a
					href={href}
					target="_blank"
					rel="noreferrer noopener"
					aria-label={`Open ${value} in a new tab`}
					className="shrink-0 text-muted-foreground hover:text-foreground"
				>
					<ExternalLink aria-hidden="true" className="size-3.5" />
				</a>
			)}
		</span>
	);
}
