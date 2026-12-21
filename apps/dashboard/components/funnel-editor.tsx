"use client";

import { Pencil, Star } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useState, useTransition } from "react";
import { choice, FunnelSteps } from "@/components/funnel-steps";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { VisitorText } from "@/components/visitor-text";
import { funnelApi, PermissionError, type SavedFunnel } from "@/lib/api/server";
import {
	draftFor,
	parseDraft,
	purposes,
	suggestSlug,
} from "@/lib/funnel-draft";
import { hrefWith } from "@/lib/query-state";
import { siteHref } from "@/lib/site-href";

type Props = {
	id: string;
	siteSlug: string;
	csrf: string;
	privacy: boolean;
	query: string;
	definition?: SavedFunnel;
	primarySlug?: string;
	listOnly?: boolean;
	children?: ReactNode;
};

export function FunnelEditor({
	id,
	siteSlug,
	csrf,
	privacy,
	query,
	definition,
	primarySlug,
	listOnly,
	children,
}: Props) {
	const router = useRouter();
	const [busy, start] = useTransition();
	const [error, setError] = useState("");
	// Keep the exact revision the owner started editing, even if a refresh
	// delivers another version while the form is open.
	const [editing, setEditing] = useState<SavedFunnel | null>(null);
	const [draft, setDraft] = useState(() => draftFor());
	const path = siteHref(siteSlug, "funnels");
	const active = definition?.slug === primarySlug;
	const alert = error && (
		<p role="alert" className="text-sm text-destructive">
			{error}
		</p>
	);

	function write(operation: () => Promise<string | null>, created?: string) {
		if (busy) return;
		setError("");
		start(async () => {
			try {
				const message = await operation();
				if (message) return setError(message);
				if (created) {
					const params = new URLSearchParams(query);
					params.set("funnel", created);
					router.replace(hrefWith(path, params));
				}
				setEditing(null);
				router.refresh();
			} catch (reason) {
				setError(
					reason instanceof PermissionError
						? "Reload and sign in again before saving."
						: "Couldn’t confirm the change. Check the saved funnel before trying again.",
				);
			}
		});
	}

	if (listOnly)
		return primarySlug ? (
			<div className="space-y-2 rounded-xl border bg-card p-4">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<span className="min-w-0 text-sm">
						Primary funnel · <VisitorText value={primarySlug} wrap />
					</span>
					<Button
						type="button"
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => write(() => funnelApi(id, csrf).primary(null))}
					>
						Clear primary
					</Button>
				</div>
				{alert}
			</div>
		) : null;
	if (definition && !editing)
		return (
			<>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="min-w-0 text-sm text-muted-foreground">
						{active ? (
							<span className="inline-flex items-center gap-1.5 font-medium text-foreground">
								<Star className="size-4 fill-current" aria-hidden="true" />
								Primary funnel
							</span>
						) : primarySlug ? (
							<>
								Current primary · <VisitorText value={primarySlug} />
							</>
						) : (
							"No primary funnel selected"
						)}
						<p className="text-xs">
							The primary funnel is the default for founder reports.
						</p>
					</div>
					<div className="flex flex-wrap gap-2">
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() =>
								write(() =>
									funnelApi(id, csrf).primary(active ? null : definition.slug),
								)
							}
						>
							{active
								? "Clear primary"
								: primarySlug
									? "Replace primary"
									: "Set as primary"}
						</Button>
						{definition.managed_by === "dashboard" && definition.revision && (
							<Button
								type="button"
								size="sm"
								disabled={busy}
								onClick={() => {
									setError("");
									setDraft(draftFor(definition));
									setEditing(definition);
								}}
							>
								<Pencil aria-hidden="true" />
								Edit funnel
							</Button>
						)}
					</div>
				</div>
				{alert}
				{children}
			</>
		);

	return (
		<form
			className="mx-auto max-w-3xl"
			autoComplete="off"
			noValidate
			aria-busy={busy}
			onSubmit={(event) => {
				event.preventDefault();
				const input = parseDraft(draft, privacy);
				if (typeof input === "string") return setError(input);
				write(
					() => funnelApi(id, csrf).save(input, editing),
					editing ? undefined : input.slug,
				);
			}}
		>
			<fieldset disabled={busy} className="min-w-0 space-y-5">
				<div className="space-y-1">
					<h2 className="text-xl font-semibold tracking-tight">
						{editing ? "Edit funnel" : "New funnel"}
					</h2>
					<p className="text-sm text-muted-foreground">
						{privacy
							? "Privacy counts sessions. Use public paths, declared events and public text properties."
							: "Extended counts linked accounts or unlinked visitor IDs. Use exact event names and page paths, or end a path with /*."}
					</p>
				</div>
				<div className="grid gap-4 rounded-xl border bg-card p-4 text-sm sm:grid-cols-2">
					<div className="space-y-1.5">
						<label htmlFor="funnel-name" className="font-medium">
							Name
						</label>
						<Input
							id="funnel-name"
							value={draft.name}
							required
							maxLength={100}
							placeholder="Pricing to signup"
							onChange={(e) => setDraft({ ...draft, name: e.target.value })}
						/>
					</div>
					<div className="space-y-1.5">
						<label htmlFor="funnel-slug" className="font-medium">
							Slug
						</label>
						<Input
							id="funnel-slug"
							value={draft.slug ?? suggestSlug(draft.name)}
							disabled={!!editing}
							required
							maxLength={63}
							placeholder="pricing-to-signup"
							onChange={(e) => setDraft({ ...draft, slug: e.target.value })}
						/>
						<p className="text-xs text-muted-foreground">
							The slug stays fixed after creation.
						</p>
					</div>
					<div className="space-y-1.5">
						<label htmlFor="funnel-purpose" className="font-medium">
							Purpose
						</label>
						<select
							id="funnel-purpose"
							className={choice}
							value={draft.purpose}
							onChange={(e) => setDraft({ ...draft, purpose: e.target.value })}
						>
							<option value="">Unspecified</option>
							{Object.entries(purposes).map(([key, label]) => (
								<option key={key} value={key}>
									{label}
								</option>
							))}
						</select>
						<p className="text-xs text-muted-foreground">
							Optional. Labels the outcome in reports.
						</p>
					</div>
					<div className="space-y-1.5">
						<label htmlFor="funnel-days" className="font-medium">
							Window in days
						</label>
						<Input
							id="funnel-days"
							type="number"
							min={1}
							max={90}
							required
							value={draft.days}
							onChange={(e) => setDraft({ ...draft, days: e.target.value })}
						/>
						<p className="text-xs text-muted-foreground">
							Allow 1 to 90 days from the first step.
						</p>
					</div>
				</div>
				<FunnelSteps
					steps={draft.steps}
					privacy={privacy}
					onChange={(steps) => setDraft({ ...draft, steps })}
				/>
				{editing && (
					<p className="text-sm text-muted-foreground">
						Saving recalculates past results using these steps and this window.
					</p>
				)}
				{alert}
				<div className="flex justify-end gap-2 border-t pt-4">
					<Button
						type="button"
						variant="outline"
						onClick={() => {
							setError("");
							if (editing) setEditing(null);
							else router.replace(hrefWith(path, new URLSearchParams(query)));
						}}
					>
						Cancel
					</Button>
					<Button type="submit">
						{busy ? "Saving…" : editing ? "Save changes" : "Create funnel"}
					</Button>
				</div>
			</fieldset>
		</form>
	);
}
