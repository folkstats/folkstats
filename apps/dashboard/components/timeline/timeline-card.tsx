import Link from "next/link";
import { DataCard } from "@/components/data-card";
import { VisitorText } from "@/components/visitor-text";
import { hrefWith } from "@/lib/query-state";
import {
	type JourneyTrait,
	type LoadedJourney,
	TIMELINE_FAILURE_WORDS,
} from "@/lib/timeline";
import type { TimelineActor } from "@/lib/timeline-view";
import { withAfter, withoutAfter } from "@/lib/visitors-view";
import { JourneyItems } from "./journey-items";

const LINK = "text-muted-foreground hover:text-foreground";

/**
 * The journey of the timeline page (#80). The pages are links to this same
 * page with a changed query, so the view is in the address and no script is
 * needed. "Next" carries the cursor the API gave, as it came, and "Back to
 * the start" drops it, because a signed cursor cannot go backwards. A journey
 * with nothing in it is the card's empty state, and a failure is its error
 * state with a plain sentence.
 */
export function TimelineCard({
	pathname,
	params,
	actor,
	after,
	loaded,
	timeZone,
}: {
	pathname: string;
	params: URLSearchParams;
	actor: TimelineActor;
	after: string | null;
	loaded: LoadedJourney;
	timeZone: string;
}) {
	const start = hrefWith(pathname, withoutAfter(params));
	if (!loaded.ok) {
		return (
			<div className="space-y-3">
				<DataCard
					name="journey"
					title="Timeline"
					state={{
						kind: "error",
						message: TIMELINE_FAILURE_WORDS[loaded.failure],
					}}
				/>
				{after !== null ? (
					<p className="text-sm">
						<Link href={start} className={LINK}>
							Back to the start
						</Link>
					</p>
				) : null}
			</div>
		);
	}
	const { items, next_cursor: next } = loaded.data;
	if (items.length === 0 && after === null) {
		return (
			<DataCard
				name="journey"
				title="Timeline"
				state={{
					kind: "empty",
					message:
						actor.type === "user"
							? "Nothing is recorded for this user."
							: "Nothing is recorded for this visitor.",
				}}
			/>
		);
	}
	return (
		<DataCard name="journey" title="Timeline" state={{ kind: "ready" }}>
			<div className="space-y-4">
				{items.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						There is nothing more in this timeline.
					</p>
				) : (
					<JourneyItems items={items} timeZone={timeZone} />
				)}
				{after !== null || next !== null ? (
					<nav
						aria-label="Journey pages"
						className="flex items-center justify-between text-sm"
					>
						{after !== null ? (
							<Link href={start} className={LINK}>
								Back to the start
							</Link>
						) : (
							<span />
						)}
						{next !== null ? (
							<Link
								href={hrefWith(pathname, withAfter(params, next))}
								className={LINK}
							>
								Next
							</Link>
						) : null}
					</nav>
				) : null}
			</div>
		</DataCard>
	);
}

/**
 * A user's traits (#178), each key and value as text. A value the browser sent
 * is the visitor's word, so it says so.
 */
export function TraitsCard({ traits }: { traits: readonly JourneyTrait[] }) {
	return (
		<DataCard name="traits" title="Traits" state={{ kind: "ready" }}>
			<dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
				{traits.map((trait) => (
					<div key={trait.key} className="contents">
						<dt className="min-w-0 text-muted-foreground">
							<VisitorText value={trait.key} />
						</dt>
						<dd className="flex min-w-0 flex-wrap items-baseline gap-x-2">
							<span className="max-w-full min-w-0">
								<VisitorText value={trait.value} />
							</span>
							{trait.source === "browser" ? (
								<span className="text-xs text-muted-foreground">
									Sent by the browser
								</span>
							) : null}
						</dd>
					</div>
				))}
			</dl>
		</DataCard>
	);
}
