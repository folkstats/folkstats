import { Banknote, Server } from "lucide-react";
import type { ReactNode } from "react";
import { ReferrerLink } from "@/components/referrer-link";
import { VisitorText } from "@/components/visitor-text";
import { botReason } from "@/lib/bot-reason";
import { CHANNEL_LABELS } from "@/lib/channels";
import { formatMoney } from "@/lib/currency";
import { formatInZone } from "@/lib/format";
import {
	dayIn,
	type JourneyItem,
	type JourneyProperty,
	type JourneyRevenue,
	type JourneyServerEvent,
	type JourneySession,
	type JourneyStep,
	PROOF_WORDS,
	placedAt,
	REVENUE_WORDS,
	signedMinor,
} from "@/lib/timeline";

/**
 * The items of one page of a journey (#80), grouped by the day they are
 * placed on in the site's zone. A session is a group with a solid border, the
 * words "Browser session", its source and its steps. A server event is a
 * line with a dashed border, a server icon and the words "Server event", so
 * the two differ in words, an icon and a shape, and never by colour alone.
 * Money (#210) is a quiet row with no border, a banknote icon, its type in
 * words and its amount through the one money formatter, with a refund and a
 * dispute as a negative amount. Nothing in it is text anyone wrote.
 * Every value a visitor or the site's backend wrote goes through VisitorText,
 * and a referrer through ReferrerLink. Nothing else here makes a link.
 */
export function JourneyItems({
	items,
	timeZone,
}: {
	items: readonly JourneyItem[];
	timeZone: string;
}) {
	const days: { day: string; items: JourneyItem[] }[] = [];
	for (const item of items) {
		const day = dayIn(placedAt(item), timeZone) ?? "";
		const last = days[days.length - 1];
		if (last !== undefined && last.day === day) last.items.push(item);
		else days.push({ day, items: [item] });
	}
	return (
		<ol aria-label="Journey" className="space-y-6">
			{days.map((group) => (
				<li
					// The journey is in order of time, so a day comes once on a page.
					key={group.day}
					className="space-y-3"
				>
					<h3 className="text-xs font-medium text-muted-foreground tabular-nums">
						{group.day}
					</h3>
					<ol className="space-y-3">
						{group.items.map((item) =>
							item.kind === "session" ? (
								<SessionItem
									key={`s ${item.session_id}`}
									session={item}
									timeZone={timeZone}
								/>
							) : item.kind === "revenue" ? (
								<RevenueItem
									key={`r ${item.revenue_id}`}
									money={item}
									timeZone={timeZone}
								/>
							) : (
								<ServerEventItem
									key={`x ${item.event_id}`}
									event={item}
									timeZone={timeZone}
								/>
							),
						)}
					</ol>
				</li>
			))}
		</ol>
	);
}

/** The minute of a time in the site's zone, with the day when it is not `day`. */
function Time({
	iso,
	timeZone,
	day,
}: {
	iso: string;
	timeZone: string;
	day: string | null;
}) {
	const text = formatInZone(iso, timeZone);
	if (text === null) return null;
	const shown = text.slice(0, 10) === day ? text.slice(11) : text;
	return <time className="tabular-nums">{shown}</time>;
}

function SessionItem({
	session,
	timeZone,
}: {
	session: JourneySession;
	timeZone: string;
}) {
	const day = dayIn(session.started_at, timeZone);
	return (
		<li
			data-item="session"
			data-session-id={session.session_id}
			data-continued={session.continued ? "true" : undefined}
			className="min-w-0 space-y-3 rounded-lg border p-3 sm:p-4"
		>
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
				<span className="font-medium">Browser session</span>{" "}
				<span className="text-muted-foreground">
					<Time iso={session.started_at} timeZone={timeZone} day={day} /> to{" "}
					<Time iso={session.ended_at} timeZone={timeZone} day={day} />
				</span>{" "}
				{session.continued ? (
					<span className="text-xs text-muted-foreground">
						Continued from the page before
					</span>
				) : null}
			</div>
			<div className="space-y-1 text-xs">
				<strong className="capitalize">{session.actor_kind}</strong>
				{session.bot_reasons?.map((reason) => (
					<p key={reason}>{botReason(reason)}</p>
				))}
			</div>
			<SessionSource session={session} />
			{session.link !== null ? (
				<p
					data-slot="identity-link"
					className="flex min-w-0 flex-wrap items-baseline gap-x-1 text-sm"
				>
					<span>Signed in as</span>{" "}
					<span className="max-w-full min-w-0 font-medium">
						<VisitorText value={session.link.user} />
					</span>{" "}
					<span className="tabular-nums">
						at {formatInZone(session.link.linked_at, timeZone)}.
					</span>{" "}
					<span className="text-muted-foreground">
						{PROOF_WORDS[session.link.proof]}
					</span>
				</p>
			) : null}
			{session.steps.length > 0 ? (
				<ol aria-label="Steps" className="space-y-2 border-l pl-3">
					{session.steps.map((step) => (
						<StepItem
							key={step.event_id}
							step={step}
							timeZone={timeZone}
							day={day}
						/>
					))}
				</ol>
			) : null}
		</li>
	);
}

/** Where a session came from and where it landed. */
function SessionSource({ session }: { session: JourneySession }) {
	const rows: { label: string; value: ReactNode }[] = [];
	rows.push({
		label: "From",
		value:
			session.channel === null ? (
				<span className="text-muted-foreground">Not recorded</span>
			) : (
				<span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
					<span>{CHANNEL_LABELS[session.channel]}</span>{" "}
					{session.source === null ? null : (
						<span className="max-w-full min-w-0 text-muted-foreground">
							<VisitorText value={session.source} />
						</span>
					)}
				</span>
			),
	});
	if (session.referrer_host !== null)
		rows.push({
			label: "Referrer",
			value: <ReferrerLink value={session.referrer_host} />,
		});
	if (session.utm_campaign !== null)
		rows.push({
			label: "Campaign",
			value: <VisitorText value={session.utm_campaign} />,
		});
	if (session.landing_page !== null)
		rows.push({
			label: "Landed on",
			value: <VisitorText value={session.landing_page} />,
		});
	return (
		<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
			{rows.map((row) => (
				<div key={row.label} className="contents">
					<dt className="text-xs leading-5 text-muted-foreground">
						{row.label}
					</dt>
					<dd className="min-w-0">{row.value}</dd>
				</div>
			))}
		</dl>
	);
}

function StepItem({
	step,
	timeZone,
	day,
}: {
	step: JourneyStep;
	timeZone: string;
	day: string | null;
}) {
	const what = step.type === "pageview" ? step.path : step.name;
	return (
		<li
			data-step={step.type}
			data-event-id={step.event_id}
			className="min-w-0 space-y-1 text-sm"
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
				<span className="text-xs text-muted-foreground">
					<Time iso={step.at} timeZone={timeZone} day={day} />
				</span>{" "}
				<span className="text-xs text-muted-foreground">
					{step.type === "pageview" ? "Page view" : "Event"}
				</span>{" "}
				<span className="max-w-full min-w-0">
					{what === null ? (
						<span className="text-muted-foreground">No name</span>
					) : (
						<VisitorText value={what} />
					)}
				</span>
			</div>
			<Properties properties={step.properties} />
		</li>
	);
}

function ServerEventItem({
	event,
	timeZone,
}: {
	event: JourneyServerEvent;
	timeZone: string;
}) {
	const day = dayIn(event.at, timeZone);
	return (
		<li
			data-item="server_event"
			data-event-id={event.event_id}
			className="min-w-0 space-y-1 rounded-lg border border-dashed p-3 text-sm sm:px-4"
		>
			<div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
				<span className="inline-flex items-center gap-1.5 self-center font-medium">
					<Server aria-hidden="true" className="size-3.5 shrink-0" />
					Server event
					<strong className="capitalize">{event.actor_kind}</strong>
				</span>{" "}
				<span className="text-xs text-muted-foreground">
					<Time iso={event.at} timeZone={timeZone} day={day} />
				</span>{" "}
				<span className="max-w-full min-w-0">
					{event.name === null ? (
						<span className="text-muted-foreground">No name</span>
					) : (
						<VisitorText value={event.name} />
					)}
				</span>{" "}
				{event.path === null ? null : (
					<span className="max-w-full min-w-0 text-muted-foreground">
						<VisitorText value={event.path} />
					</span>
				)}
			</div>
			<Properties properties={event.properties} />
		</li>
	);
}

function RevenueItem({
	money,
	timeZone,
}: {
	money: JourneyRevenue;
	timeZone: string;
}) {
	const day = dayIn(money.at, timeZone);
	return (
		<li
			data-item="revenue"
			data-revenue-id={money.revenue_id}
			data-type={money.type}
			className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 px-3 text-sm sm:px-4"
		>
			<span className="inline-flex items-center gap-1.5 self-center font-medium">
				<Banknote aria-hidden="true" className="size-3.5 shrink-0" />
				{REVENUE_WORDS[money.type]}
			</span>{" "}
			<span className="text-xs text-muted-foreground">
				<Time iso={money.at} timeZone={timeZone} day={day} />
			</span>{" "}
			<span
				data-slot="revenue-amount"
				className="ml-auto font-medium tabular-nums whitespace-nowrap"
			>
				{formatMoney(
					signedMinor(money),
					money.currency,
					money.minor_unit_digits,
				)}
			</span>
		</li>
	);
}

/** The properties of an event, each key and value as text. */
function Properties({
	properties,
}: {
	properties: readonly JourneyProperty[];
}) {
	if (properties.length === 0) return null;
	return (
		<ul
			aria-label="Properties"
			className="flex min-w-0 flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground"
		>
			{properties.map((property) => (
				<li
					key={property.key}
					className="flex max-w-full min-w-0 items-baseline gap-1"
				>
					<span className="min-w-0">
						<VisitorText value={property.key} />
					</span>{" "}
					<span className="min-w-0 text-foreground">
						<VisitorText value={String(property.value)} />
					</span>
				</li>
			))}
		</ul>
	);
}
