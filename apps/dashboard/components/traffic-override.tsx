import { ChevronDown } from "lucide-react";
import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { type Decision, FORM_ACTIONS } from "@/lib/api/server";
import type { TimelineActor } from "@/lib/timeline-view";

export function TrafficOverride({
	siteId,
	actor,
	csrf,
	decision,
	testMode = false,
	stopBots = false,
}: {
	siteId: string;
	actor: TimelineActor;
	csrf: string | null;
	decision: Decision | null | undefined;
	testMode?: boolean;
	stopBots?: boolean;
}) {
	if (!csrf || decision === undefined)
		return (
			<p className="text-sm text-muted-foreground">
				Classification unavailable.
			</p>
		);
	return (
		<form
			data-testid="override"
			method="post"
			action={FORM_ACTIONS.decision(siteId)}
			className="space-y-2 text-xs"
		>
			<input type="hidden" name="csrf_token" value={csrf} />
			{testMode ? <input type="hidden" name="mode" value="test" /> : null}
			<input type="hidden" name="type" value={actor.type} />
			<input type="hidden" name="actor" value={actor.actor} />
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<div className="flex items-center gap-1">
					<span className="text-sm">
						{decision
							? `Marked as ${decision.kind}`
							: "Automatic classification"}
					</span>
					<Help label="traffic classification">
						{actor.type === "visitor"
							? "People can share a visitor ID. A visit linked to an account follows that account’s label."
							: "A label applies across this account’s devices."}{" "}
						Removing a manual label restores automatic classification.
					</Help>
				</div>
				{decision ? (
					<span className="wrap-anywhere text-muted-foreground">
						{decision.by === "owner"
							? "Site owner"
							: decision.key_id
								? `API key ${decision.key_id}`
								: "API key"}{" "}
						· {decision.at.slice(0, 16).replace("T", " ")} UTC
					</span>
				) : null}
			</div>
			<details className="group">
				<summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1 rounded-md text-sm font-medium hover:underline [&::-webkit-details-marker]:hidden">
					Change label
					<ChevronDown
						aria-hidden="true"
						className="size-4 group-open:rotate-180"
					/>
				</summary>
				<p className="mb-2 text-sm text-muted-foreground">
					{actor.type === "visitor"
						? "Applies to past and future visits with this visitor ID unless they’re linked to an account."
						: "Applies to all past and future visits and server events linked to this account."}
				</p>
				{stopBots ? (
					<p className="mb-2 text-sm">
						This site may discard future bot activity. Discarded events cannot
						be recovered.
					</p>
				) : null}
				<div className="flex flex-wrap gap-2">
					<Button
						type="submit"
						name="kind"
						value="person"
						size="sm"
						variant="outline"
						disabled={decision?.kind === "person"}
					>
						Mark as person
					</Button>
					<Button
						type="submit"
						name="kind"
						value="bot"
						size="sm"
						variant="outline"
						disabled={decision?.kind === "bot"}
					>
						Mark as bot
					</Button>
					{decision ? (
						<Button
							type="submit"
							name="kind"
							value="clear"
							size="sm"
							variant="ghost"
						>
							Use automatic labels
						</Button>
					) : null}
				</div>
			</details>
		</form>
	);
}
