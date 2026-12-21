"use client";

import { useState } from "react";
import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { VisitorText } from "@/components/visitor-text";
import { DisconnectNote, GrantNote, managed } from "@/edition/search";
import type {
	SearchChoice,
	SearchGrant,
	SearchHandoff,
	SearchOAuth,
} from "@/lib/api/server";
import { formatUtc } from "@/lib/format";

const quiet = "text-muted-foreground";
const input = "h-9 min-w-0 max-w-full rounded-lg border bg-background px-2";
const problems = {
	denied:
		"Google access was declined. Check the account and try again when you are ready.",
	no_matches:
		"No matching properties. Check the verified property, your Google account and the hosts attached to this site. An existing setting limits the choice to that property.",
	expired:
		"This request expired. Start again and finish in the same browser within ten minutes.",
	failed:
		"Google access could not be verified. Check your account and try again.",
	stale:
		"The site or connection changed. Review the current settings and start again.",
};

export type GoogleAction =
	| { type: "start" | "disconnect" }
	| { type: "cancel"; flow: string }
	| { type: "confirm"; choice: SearchChoice };
type Props = {
	grant: SearchGrant;
	review: SearchOAuth | null;
	handoff: SearchHandoff | null;
	busy: boolean;
	run: (action: GoogleAction) => void;
};

function Choice({
	review,
	grant,
	run,
}: Pick<Props, "grant" | "run"> & { review: SearchOAuth }) {
	const [property, setProperty] = useState("");
	const [schedule, setSchedule] = useState<"" | "manual" | "daily">("");
	const [days, setDays] = useState(review.refresh_days);
	return (
		<>
			<div className="flex flex-wrap gap-3">
				<label className="grid min-w-0 flex-auto gap-1">
					Search Console property
					<select
						className={input}
						value={property}
						onChange={(e) => setProperty(e.target.value)}
					>
						<option value="">Choose a property</option>
						{review.properties.map((p) => (
							<option key={p} value={p}>
								{p}
							</option>
						))}
					</select>
				</label>
				<label className="grid gap-1">
					Import schedule
					<select
						className={input}
						value={schedule}
						onChange={(e) =>
							setSchedule(
								e.target.value === "daily"
									? "daily"
									: e.target.value === "manual"
										? "manual"
										: "",
							)
						}
					>
						<option value="">Choose a schedule</option>
						<option value="manual">Manual</option>
						<option value="daily">Daily</option>
					</select>
				</label>
				<label className="grid gap-1">
					Refresh window
					<select
						className={input}
						value={days}
						onChange={(e) => setDays(Number(e.target.value))}
					>
						{[1, 2, 3, 4, 5, 6, 7].map((n) => (
							<option key={n} value={n}>
								{n} {n === 1 ? "day" : "days"}
							</option>
						))}
					</select>
				</label>
			</div>
			{property ? (
				<div className="space-y-1">
					<VisitorText
						value={property}
						className="whitespace-normal [overflow-wrap:anywhere]"
					/>
					<p className={quiet}>
						{property.startsWith("sc-domain:")
							? "This Domain property includes subdomains across protocols."
							: "This URL prefix covers one protocol, host and path prefix."}
					</p>
				</div>
			) : null}
			<p className={quiet}>
				Confirm to save this property and schedule.{" "}
				{grant.revision
					? "It replaces the current access for this property."
					: null}
			</p>
			<Button
				type="button"
				disabled={!property || !schedule}
				onClick={() => {
					if (schedule && property)
						run({
							type: "confirm",
							choice: { property, schedule, refresh_days: days },
						});
				}}
			>
				Confirm connection
			</Button>
		</>
	);
}

export function GoogleSetup({ grant, review, handoff, busy, run }: Props) {
	const [disconnect, setDisconnect] = useState(false);
	const flow = handoff?.flow_id ?? review?.flow_id;
	const live = Boolean(flow);
	const ready = review?.state === "ready";
	const problem =
		!review ||
		handoff ||
		review.state === "idle" ||
		review.state === "pending" ||
		review.state === "ready"
			? null
			: problems[review.state];
	const current = grant.revision && grant.property;
	const title = disconnect
		? "Disconnect Search Console?"
		: ready
			? "Review Google access"
			: live
				? "Continue setup"
				: current
					? grant.state === "connected"
						? "Search Console connected"
						: "Google connection"
					: "Connect Search Console";
	const access =
		review?.method === "oauth"
			? "Google account"
			: review?.method === "service_account"
				? "Service account"
				: "Saved access";
	return (
		<section className="space-y-3 rounded-xl border bg-card p-5 text-sm leading-6 [overflow-wrap:anywhere]">
			<div className="flex items-center gap-1">
				<h3 className="text-base font-semibold">{title}</h3>
				{ready && !disconnect ? (
					<Help label="import schedule">
						Manual waits for you to start an import. Daily refreshes the
						selected number of completed days in Pacific time.
					</Help>
				) : null}
			</div>
			<fieldset disabled={busy} className="min-w-0 max-w-3xl space-y-3">
				{problem ? (
					<p role="status">
						{problem}{" "}
						{current
							? "This attempt did not replace the saved connection."
							: null}
					</p>
				) : null}
				{current ? (
					<div>
						{access} · <VisitorText value={current} />
						{review ? (
							<>
								{" "}
								· {review.schedule} · {review.refresh_days}{" "}
								{review.refresh_days === 1 ? "day" : "days"}
							</>
						) : null}
					</div>
				) : null}
				{ready || disconnect ? (
					<div className="flex flex-wrap gap-x-2">
						Site hosts{" "}
						{grant.hosts.map((host) => (
							<VisitorText key={host} value={host} />
						))}
					</div>
				) : null}
				{disconnect ? (
					<>
						<p className={quiet}>
							<DisconnectNote />
						</p>
						<p className={quiet}>
							Revoke access separately{" "}
							{managed
								? "in your Google Account. This can affect other sites using the same app."
								: review?.method === "service_account"
									? "in Search Console and retire the service account key."
									: review?.method === "oauth"
										? "in your Google Account. This can affect other sites using the same app."
										: "in your Google Account or remove the service account from Search Console."}
						</p>
						<div className="flex flex-wrap gap-2">
							<Button type="button" onClick={() => run({ type: "disconnect" })}>
								Confirm disconnect
							</Button>
							<Button
								type="button"
								variant="outline"
								onClick={() => setDisconnect(false)}
							>
								Keep connection
							</Button>
						</div>
					</>
				) : live ? (
					<>
						{handoff ? (
							<>
								<p className={quiet}>
									Choose an account at Google. Return here in the same browser
									within ten minutes to review the property and schedule.
								</p>
								<Button asChild>
									<a href={handoff.url} rel="noreferrer">
										Continue to Google
									</a>
								</Button>
							</>
						) : (
							<>
								<p className={quiet}>
									{ready
										? "Confirm only if this property covers the intended site."
										: "Waiting for Google. Finish in the original tab or cancel and start again."}{" "}
									{review?.expires_at
										? `Expires ${formatUtc(review.expires_at)}.`
										: null}
								</p>
								{review && ready ? (
									<Choice review={review} grant={grant} run={run} />
								) : null}
							</>
						)}{" "}
						<Button
							type="button"
							variant="outline"
							onClick={() => flow && run({ type: "cancel", flow })}
						>
							Cancel setup
						</Button>
						<p className={quiet}>
							Canceling discards this request. Revoke Google permission
							separately in your Google Account.
						</p>
					</>
				) : (
					<>
						{review?.enabled ? (
							<p className={quiet}>
								<GrantNote connected={!!current} />
							</p>
						) : (
							<p className={quiet}>
								{review
									? "Ask your operator to check the Google client and callback address before reconnecting."
									: "Check the property and site hosts before reconnecting."}
							</p>
						)}
						<div className="flex flex-wrap gap-2">
							{review?.enabled ? (
								<Button type="button" onClick={() => run({ type: "start" })}>
									{current ? "Reconnect with Google" : "Connect with Google"}
								</Button>
							) : null}
							{current ? (
								<Button
									type="button"
									variant="outline"
									onClick={() => setDisconnect(true)}
								>
									Disconnect
								</Button>
							) : null}
						</div>
					</>
				)}
			</fieldset>
		</section>
	);
}
