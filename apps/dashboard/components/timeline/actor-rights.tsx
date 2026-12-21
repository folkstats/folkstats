"use client";
import type { ReactNode } from "react";
import { useState } from "react";
import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { actorApi } from "@/lib/api/server";
import type { TimelineActor } from "@/lib/timeline-view";

export function ActorRights({
	id,
	actor,
	csrf,
	persistent,
	children,
	heading,
}: {
	id: string;
	actor: TimelineActor;
	csrf: string | null;
	persistent: boolean;
	children: ReactNode;
	heading: ReactNode;
}) {
	const [deleted, setDeleted] = useState(false);
	const [pending, setPending] = useState<"delete" | "exclude" | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const user = actor.type === "user";
	async function confirm() {
		if (!pending || busy || !csrf) return;
		setBusy(true);
		setMessage("");
		try {
			await actorApi(id, csrf, pending, actor);
			setMessage(
				pending === "exclude" ? "Exclusion saved." : "History deleted.",
			);
			if (pending === "delete") setDeleted(true);
		} catch {
			setMessage(
				"The change could not be verified. Check the site, your session and the ID before trying again.",
			);
		} finally {
			setBusy(false);
			setPending(null);
		}
	}
	if (!csrf)
		return (
			<>
				{heading}
				{children}
			</>
		);
	if (deleted)
		return (
			<p role="status" className="text-sm">
				History deleted. Accounting records remain.
			</p>
		);
	return (
		<>
			{heading}
			<section
				aria-label="Privacy requests"
				className="space-y-2 border-t pt-3 text-sm"
			>
				<div className="flex items-center gap-1">
					<h3 className="font-medium">Privacy requests</h3>
					{!user && !persistent ? (
						<Help label="visitor exclusion">
							Daily visitor IDs rotate. Use an account ID for exclusion.
						</Help>
					) : null}
				</div>
				{pending ? (
					<div className="max-w-prose space-y-3 rounded-lg border p-3">
						<p>
							Verify the request and the {user ? "account" : "visitor ID"}{" "}
							above. This action cannot be undone.
						</p>
						{pending === "exclude" ? (
							<p>
								{user
									? "Stop collection for this account ID and its linked sessions. Unidentified visits can continue."
									: "Stop collection with this active browser cookie until it expires. This affects everyone using it."}{" "}
								Existing history stays.
							</p>
						) : (
							<p>
								Delete{" "}
								{user
									? "linked sessions, server events and traits for this account"
									: "only unlinked sessions for this visitor ID, which can include visits by other people"}{" "}
								across all dates. Live and test payments lose their link, and
								accounting records stay. Future collection can continue unless
								excluded.
							</p>
						)}
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={() => setPending(null)}
							>
								Cancel
							</Button>
							<Button size="sm" disabled={busy} onClick={confirm}>
								{busy
									? "Saving…"
									: pending === "exclude"
										? "Confirm exclusion"
										: "Confirm deletion"}
							</Button>
						</div>
					</div>
				) : (
					<div className="flex flex-wrap gap-2">
						{user || persistent ? (
							<Button
								size="sm"
								variant="outline"
								onClick={() => {
									setMessage("");
									setPending("exclude");
								}}
							>
								{user ? "Exclude user" : "Exclude visitor"}
							</Button>
						) : null}
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								setMessage("");
								setPending("delete");
							}}
						>
							Delete history
						</Button>
					</div>
				)}
				{message ? <p role="status">{message}</p> : null}
			</section>
			{children}
		</>
	);
}
