"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Help } from "@/components/help";
import { NoticeDrafts } from "@/components/notice-drafts";
import { Button } from "@/components/ui/button";
import {
	type Notice,
	PermissionError,
	type PrivacySettings,
	privacyApi,
} from "@/lib/api/server";

type Props = { id: string; slug: string; extended: boolean; csrf: string };
type Changes = Partial<PrivacySettings>;
type Action = "load" | "preview" | "save" | "review";
const reviewState = {
	never: "Never reviewed",
	current: "Reviewed against current facts",
	changed: "Changed since review",
	unavailable: "Unable to check the review",
};
const field = "w-full rounded-md border bg-background px-3 py-2 text-sm";
const muted = "text-sm text-muted-foreground";
const panel = "min-w-0 space-y-3 rounded-xl border bg-card p-4";
const choice = (consent: boolean | null) =>
	consent === null ? "pending" : consent ? "required" : "optional";
const decisions = {
	pending: "Undecided",
	required: "Wait for a grant",
	optional: "Allow before a choice",
};
const words = (s: string) =>
	s === "P1M"
		? "1 calendar month"
		: s.endsWith("M")
			? `${s.slice(1, -1)} calendar months`
			: s.slice(1, -1) + (s === "P1D" ? " day" : " days");
const lifetimes = [
	...Array.from({ length: 13 }, (_, i) => `P${i + 1}M`),
	...Array.from({ length: 365 }, (_, i) => `P${i + 1}D`),
];

export function PrivacyControls({ id, slug, extended, csrf }: Props) {
	const ticket = useRef<AbortController | null>(null);
	const [data, setData] = useState<Notice | null>(null);
	const [changes, setChanges] = useState<Changes>({});
	const [busy, setBusy] = useState<Action | null>("load");
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	const active = useCallback(() => {
		ticket.current?.abort();
		const request = new AbortController();
		ticket.current = request;
		return request.signal;
	}, []);
	const run = useCallback(
		async (action: Action, update?: Changes, before?: Notice) => {
			const signal = active();
			setBusy(action);
			setSaved(false);
			setError("");
			if (action !== "preview") setData(null);
			try {
				const api = privacyApi(id, slug, csrf, signal);
				if (action === "review") {
					if (!before?.review.revision || before.proposal) throw Error();
					await api.review(before.review.revision);
					if (signal.aborted) return;
				}
				let next = await api.read(update);
				if (signal.aborted) return;
				if (action === "save" && update) {
					// A second tab or config apply can change the site while a preview
					// is open. Do not write over any change visible in the reviewed facts.
					if (
						!before?.proposal ||
						JSON.stringify(next) !== JSON.stringify(before)
					) {
						setError(
							"Live facts changed. Reload the settings and review a new preview.",
						);
						return;
					}
					await api.save(update);
					if (signal.aborted) return;
					next = await api.read();
					if (signal.aborted) return;
					if (
						Object.entries(update).some(
							([k, v]) => next.live.settings[k as keyof PrivacySettings] !== v,
						)
					)
						throw Error();
					setSaved(true);
				}
				if (
					next.live.settings.analytics_mode !==
					(extended ? "extended" : "privacy")
				)
					throw Error();
				setData(next);
				if (action !== "preview") setChanges({});
			} catch (e) {
				if (!signal.aborted) {
					setData(null);
					setError(
						e instanceof PermissionError
							? "Permission unavailable. Check your owner session and site access."
							: action === "review"
								? "Could not confirm the review. Facts may have changed. Reload the drafts and check again."
								: action === "save"
									? "Could not confirm the change. Reload live settings before trying again."
									: "Could not read the drafts. Reload live settings to try again.",
					);
				}
			} finally {
				if (!signal.aborted) setBusy(null);
			}
		},
		[active, id, slug, csrf, extended],
	);
	useEffect(() => {
		const refresh = () => void run("load");
		const hide = () => {
			ticket.current?.abort();
			setData(null);
		};
		refresh();
		// A restored page must recheck the current owner and live facts.
		const show = (event: PageTransitionEvent) => {
			if (event.persisted) refresh();
		};
		window.addEventListener("pagehide", hide);
		window.addEventListener("pageshow", show);
		return () => {
			ticket.current?.abort();
			window.removeEventListener("pagehide", hide);
			window.removeEventListener("pageshow", show);
		};
	}, [run]);
	const live = data?.live.settings;
	const current = live ? { ...live, ...changes } : null;
	const dirty = Object.keys(changes).length > 0;
	const proposed = dirty ? data?.proposal : null;
	const draft = proposed ? proposed.draft : dirty ? null : data?.live;
	function edit(update: Changes) {
		if (!live || busy === "save") return;
		ticket.current?.abort();
		setBusy(null);
		setSaved(false);
		const edited = { ...changes, ...update };
		if (edited.identity_mode === "cookieless") delete edited.cookie_lifetime;
		for (const key of Object.keys(edited) as (keyof PrivacySettings)[])
			if (live[key] === edited[key]) delete edited[key];
		setChanges(edited);
		setData((previous) => (previous ? { ...previous, proposal: null } : null));
	}
	return (
		<div className="space-y-4">
			<h2 className="text-xl font-semibold tracking-tight">
				Privacy &amp; consent
			</h2>
			<div className="grid gap-4 lg:grid-cols-2">
				<section className={panel}>
					<div className="flex items-center gap-1">
						<h3 className="font-semibold">Collection choices</h3>
						<Help label="collection choices">
							Previewing and copying leave the site unchanged. Match your
							tracker settings to the server.
						</Help>
					</div>
					{current && live ? (
						<fieldset
							disabled={busy === "save"}
							className="min-w-0 space-y-3 text-sm"
						>
							<label className="block space-y-1.5">
								<span>Consent before collection</span>
								<select
									className={field}
									value={choice(current.require_consent)}
									onChange={(event) =>
										edit({
											require_consent:
												event.target.value === "pending"
													? null
													: event.target.value === "required",
										})
									}
								>
									{Object.entries(decisions).map(([v, label]) => (
										<option key={v} value={v}>
											{label}
										</option>
									))}
								</select>
							</label>
							<p className={muted}>
								{current.require_consent === true
									? "Wait for consent in the tracker and server reports too."
									: "The server can count visits before a choice."}
							</p>
							<label className="flex items-center gap-2">
								<input
									type="checkbox"
									className="size-4 accent-foreground"
									checked={current.respect_gpc}
									onChange={(event) =>
										edit({ respect_gpc: event.target.checked })
									}
								/>
								Respect Global Privacy Control
							</label>
							{extended ? (
								<>
									<label className="flex items-center gap-2">
										<input
											type="checkbox"
											className="size-4 accent-foreground"
											checked={current.identity_mode === "persistent"}
											onChange={(event) =>
												edit({
													identity_mode: event.target.checked
														? "persistent"
														: "cookieless",
												})
											}
										/>
										Recognise returning browsers
									</label>
									{current.identity_mode === "persistent" ? (
										<label className="block space-y-1.5">
											<span>First-party cookie lifetime</span>
											<select
												className={field}
												value={current.cookie_lifetime}
												onChange={(event) =>
													edit({ cookie_lifetime: event.target.value })
												}
											>
												{lifetimes.map((v) => (
													<option key={v} value={v}>
														{words(v)}
													</option>
												))}
											</select>
										</label>
									) : null}
									<p className={muted}>
										A cookie can join visits across days and people on a shared
										browser. Changing identity or duration can invalidate
										existing cookies.
									</p>
								</>
							) : null}
						</fieldset>
					) : null}
					<div className="flex flex-wrap gap-2">
						{error ? (
							<Button size="sm" variant="outline" onClick={() => run("load")}>
								Reload live settings
							</Button>
						) : (
							<>
								<Button
									size="sm"
									variant="outline"
									disabled={!dirty || !!busy}
									onClick={() => run("preview", changes)}
								>
									Preview changes
								</Button>
								{dirty ? (
									<Button
										size="sm"
										variant="ghost"
										disabled={busy === "save"}
										onClick={() => run("load")}
									>
										Discard
									</Button>
								) : null}
							</>
						)}
						<Button
							size="sm"
							disabled={!proposed || !!busy}
							onClick={() => data && run("save", changes, data)}
						>
							Save changes
						</Button>
					</div>
					{error ? (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					) : (
						<p
							role="status"
							className="text-sm text-muted-foreground empty:hidden"
						>
							{busy === "save"
								? "Checking and saving…"
								: busy
									? "Checking settings…"
									: saved
										? "Changes saved."
										: proposed
											? "Saving updates the server only. Check your tracker settings. Nothing is published."
											: dirty
												? "Unsaved choices. Preview them before saving."
												: null}
						</p>
					)}
				</section>
				<section className={panel}>
					<div className="flex flex-wrap items-center gap-2">
						<h3 className="font-semibold">Live settings</h3>
						<span className={muted}>
							{extended ? "Extended" : "Privacy"} · Fixed
						</span>
						<Help label="analytics modes">
							The mode is fixed. Privacy groups visits and can show daily sales
							totals separately. Extended adds journeys and can link accounts
							and payments to visits. Both can stay cookieless. A different mode
							needs a new site. Keep this site for its history.
						</Help>
					</div>
					{live ? (
						<dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
							<dt className={muted}>Consent</dt>
							<dd>{decisions[choice(live.require_consent)]}</dd>
							<dt className={muted}>Global Privacy Control</dt>
							<dd>{live.respect_gpc ? "Respected" : "Off on the server"}</dd>
							<dt className={muted}>Visitor identity</dt>
							<dd>
								{live.identity_mode === "persistent"
									? `First-party cookie · ${words(live.cookie_lifetime)}`
									: "Cookieless"}
							</dd>
						</dl>
					) : null}

					{data && !busy ? (
						<section
							className="space-y-2 border-t pt-3 text-sm"
							aria-label="Disclosure review"
						>
							<div className="flex flex-wrap items-center justify-between gap-3">
								<div>
									<h4 className="font-semibold">
										{reviewState[data.review?.state ?? "unavailable"]}
									</h4>
									{data.review?.reviewed_at ? (
										<p className={muted}>
											Last reviewed{" "}
											{new Date(data.review.reviewed_at).toLocaleString()}
										</p>
									) : null}
								</div>
								{!dirty &&
								data.review?.revision &&
								data.review.state !== "current" ? (
									<Button
										size="sm"
										variant="outline"
										onClick={() => run("review", undefined, data)}
									>
										Mark live drafts reviewed
									</Button>
								) : null}
							</div>
							{data.review?.changes.length ? (
								<p>
									Check these changes in the live drafts.{" "}
									{data.review.changes.join(" · ")}
								</p>
							) : null}
							{proposed?.changes?.length ? (
								<p>
									<strong>Proposed changes to review</strong> ·{" "}
									{proposed.changes.join(" · ")}
								</p>
							) : null}
							<p className={muted}>
								Check both drafts and resolve open questions. A review does not
								publish or verify your site’s text.
							</p>
						</section>
					) : null}
				</section>
			</div>
			{draft && data && !busy ? (
				<NoticeDrafts
					key={proposed ? "proposal" : "live"}
					draft={draft}
					proposed={!!proposed}
					evidence={data.evidence}
				/>
			) : null}
		</div>
	);
}
