import Link from "next/link";
import type { ReactNode } from "react";
import { Help } from "@/components/help";
import { Badge } from "@/components/ui/badge";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { VisitorText } from "@/components/visitor-text";
import type { ActorRow } from "@/lib/api/server";
import { CHANNEL_LABELS } from "@/lib/channels";
import { formatInZone, formatNumber } from "@/lib/format";
import { timelineHref } from "@/lib/timeline-view";
import { ACTOR_SORTS, type ActorSort } from "@/lib/visitors-view";

export type VisitorRow = Pick<
	ActorRow,
	| "actor"
	| "kind"
	| "type"
	| "first_seen"
	| "last_seen"
	| "sessions"
	| "first_source"
	| "shared"
>;

/** The hex characters of a visitor id that the table shows. */
const SHORT_ID = 8;

/**
 * Where each column goes on a narrow screen. The table drops columns in a
 * stated order as the width falls (docs/design.md): first seen below 1024
 * pixels, then kind below 768, then the first source below 640. Who, last
 * seen and sessions always stay, so the table is whole at 320 pixels with no
 * sideways scroll.
 */
const DROP = {
	firstSeen: "hidden lg:table-cell",
	kind: "hidden md:table-cell",
	firstSource: "hidden sm:table-cell",
} as const;

/** The columns that stay on a narrow screen sit closer together there. */
const PAD = "px-1.5 max-[390px]:px-1 sm:px-2";

/**
 * Text in a row sits above the row's link and lets a press through to it,
 * except a button of VisitorText, which opens the whole of a long value.
 */
const ABOVE_LINK =
	"pointer-events-none relative [&_button]:pointer-events-auto";

/**
 * One page of the actors list (#68) as a table (#78). A user id and a source
 * are text a stranger may have written, so they go through VisitorText and
 * never into an attribute. A visitor is the word and the first characters of
 * its id, which the server made. Each row is one link laid over the row to
 * that actor's timeline (#80). `timelineHref` puts the actor into the query
 * as a value, with the range and the filters of the page, and never into the
 * path. The link is named by the row's Who cell. The times are in the site's
 * zone, the one the range is cut in.
 */
export function VisitorsTable({
	rows,
	timeZone,
	slug,
	params,
	sort,
}: {
	sort?: {
		current: ActorSort;
		link: (option: (typeof ACTOR_SORTS)[number]) => ReactNode;
	};
	rows: readonly VisitorRow[];
	timeZone: string;
	slug: string;
	/** The page's query, whose range and filters the links carry. */
	params: URLSearchParams;
}) {
	const anyShared = rows.some((row) => row.shared);
	return (
		<Table aria-label="Visitors">
			<TableHeader>
				<TableRow className="hover:bg-transparent">
					<TableHead className={PAD}>
						Who
						{anyShared ? (
							<Help label="shared visitors" className="ml-1">
								Shared means two users signed in under one visitor id. This row
								may include both people.
							</Help>
						) : null}
					</TableHead>
					<TableHead className={DROP.kind}>Kind</TableHead>
					<TableHead className={DROP.firstSource}>First source</TableHead>
					<TableHead className={DROP.firstSeen}>First seen</TableHead>
					{ACTOR_SORTS.map((option) => (
						<TableHead
							key={option.value}
							className={
								option.value === "sessions" ? `${PAD} text-right` : PAD
							}
							aria-sort={
								sort?.current === option.value ? "descending" : undefined
							}
						>
							{sort ? sort.link(option) : option.label}
						</TableHead>
					))}
				</TableRow>
			</TableHeader>
			<TableBody>
				{rows.map((row, index) => (
					<TableRow
						key={`${row.type} ${row.actor}`}
						data-slot="actor-row"
						className="relative"
					>
						<TableCell
							data-slot="actor-who"
							data-kind={row.kind}
							className={`${PAD} after:block after:text-xs after:capitalize after:text-muted-foreground after:content-[attr(data-kind)] md:after:hidden`}
						>
							<Link
								href={timelineHref(slug, row, params)}
								aria-labelledby={`actor-${index}`}
								className="absolute inset-0 rounded-md outline-offset-[-2px]"
							/>
							<span id={`actor-${index}`} className={ABOVE_LINK}>
								<Who row={row} />
							</span>
						</TableCell>
						<TableCell className={DROP.kind}>
							<span className="capitalize">{row.kind}</span>
						</TableCell>
						<TableCell className={DROP.firstSource}>
							<span className={ABOVE_LINK}>
								<FirstSource source={row.first_source} />
							</span>
						</TableCell>
						<TableCell className={`${DROP.firstSeen} ${PAD}`}>
							<When iso={row.first_seen} timeZone={timeZone} />
						</TableCell>
						<TableCell className={PAD}>
							<When iso={row.last_seen} timeZone={timeZone} />
						</TableCell>
						<TableCell
							data-slot="actor-sessions"
							className={`${PAD} text-right tabular-nums`}
						>
							{formatNumber(row.sessions)}
						</TableCell>
					</TableRow>
				))}
			</TableBody>
		</Table>
	);
}

function Who({ row }: { row: VisitorRow }) {
	if (row.type === "user") {
		return (
			<span className="flex max-w-32 min-w-0 max-[390px]:max-w-20 sm:max-w-64">
				<VisitorText
					value={row.actor}
					className="max-[390px]:[&:is(span)]:wrap-anywhere max-[390px]:[&:is(span)]:whitespace-normal"
				/>
			</span>
		);
	}
	return (
		<span className="flex flex-wrap items-center gap-x-2 gap-y-1">
			<span className="whitespace-nowrap max-[390px]:whitespace-normal">
				Visitor{" "}
				<span className="font-mono text-muted-foreground max-[390px]:block">
					{row.actor.slice(0, SHORT_ID)}
				</span>
			</span>
			{row.shared ? <Badge variant="outline">Shared</Badge> : null}
		</span>
	);
}

/**
 * A time as the day and the minute in the site's zone. On a narrow screen the
 * minute goes under the day, so the column stays narrow and keeps the year.
 */
function When({ iso, timeZone }: { iso: string; timeZone: string }) {
	const text = formatInZone(iso, timeZone);
	if (text === null) return null;
	const [day, ...rest] = text.split(" ");
	const minute = rest.join(" ");
	return (
		<span className="tabular-nums">
			<span className="block sm:inline">{day}</span>{" "}
			<span className="block text-muted-foreground sm:inline sm:text-foreground">
				{minute}
			</span>
		</span>
	);
}

function FirstSource({ source }: { source: VisitorRow["first_source"] }) {
	if (source === null)
		return <span className="text-muted-foreground">No session</span>;
	return (
		<span className="flex max-w-56 min-w-0 items-baseline gap-1.5">
			<span className="shrink-0">{CHANNEL_LABELS[source.channel]}</span>
			{source.source === null ? null : (
				<>
					{" "}
					<span className="min-w-0 text-muted-foreground">
						<VisitorText value={source.source} />
					</span>
				</>
			)}
		</span>
	);
}
