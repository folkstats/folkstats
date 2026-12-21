"use client";

import { Copy } from "lucide-react";
import { useState } from "react";
import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import type { Notice } from "@/lib/api/server";

type Draft = Notice["live"];
const observation: Record<keyof Notice["evidence"], string> = {
	browser: "Tracker",
	page_requests: "Server page requests",
	backend_events: "Backend events",
	account_links: "Account links",
	payments: "Live payments",
	payment_links: "Payment links",
	stripe_configured: "Stripe setup",
	polar_configured: "Polar setup",
	identify_configured: "Identification key",
	search_configured: "Search Console connection",
	cookie_issued: "Unexpired visitor credential",
	consent_missing: "Missing consent signals",
	stored_import: "Imported rows",
	import_selected: "Active dataset",
	daily_sales: "Daily sales",
	stored_traits: "Account traits",
};
const state = {
	recent: "Recent",
	stale: "Stale",
	unknown: "Unknown",
	seen: "Seen",
	selected: "Selected",
	not_seen: "No evidence",
};
function CopySection({
	title,
	text,
	review,
	proposed,
}: {
	title: string;
	text: string;
	review: string[];
	proposed: boolean;
}) {
	const [status, setStatus] = useState("");
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(
				[
					(proposed ? "Proposed draft" : "Draft") +
						" · Review before publishing",
					text,
					"Questions to resolve",
					review.map((s) => `- ${s}`).join("\n"),
				].join("\n\n"),
			);
			setStatus("Copied with review questions.");
		} catch {
			setStatus(
				"Clipboard unavailable. Select the draft and questions to copy them.",
			);
		}
	};
	return (
		<section className="space-y-3 rounded-xl border bg-card p-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="font-semibold">{title}</h4>
				<Button variant="outline" size="sm" onClick={copy}>
					<Copy aria-hidden="true" />
					Copy {title.toLowerCase()}
				</Button>
			</div>
			{status ? (
				<p className="text-sm text-muted-foreground" role="status">
					{status}
				</p>
			) : null}
			<div className="space-y-3 text-sm leading-6 [overflow-wrap:anywhere]">
				{text.split("\n\n").map((p) => (
					<p key={p}>{p}</p>
				))}
			</div>
		</section>
	);
}
export function NoticeDrafts({
	draft,
	evidence,
	proposed,
}: {
	draft: Draft;
	evidence: Notice["evidence"];
	proposed: boolean;
}) {
	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-1">
					<h3 className="text-lg font-semibold tracking-tight">
						{proposed ? "Proposed drafts" : "Drafts for live settings"}
					</h3>
					<Help label="copying drafts">
						Each copy includes the review questions. Replace bracketed details
						and verify every purpose and choice before publishing.
					</Help>
				</div>
				<a className="text-sm underline underline-offset-4" href="#integration">
					Integration instructions
				</a>
			</div>
			<div className="grid gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
				<div className="min-w-0 space-y-4">
					<CopySection
						title="Short banner"
						text={draft.short}
						review={draft.review}
						proposed={proposed}
					/>
					<CopySection
						title="Detailed notice"
						text={draft.long}
						review={draft.review}
						proposed={proposed}
					/>
				</div>
				<div className="min-w-0 space-y-4">
					<section className="space-y-3 rounded-xl bg-muted/50 p-4">
						<h4 className="font-semibold">Review before publishing</h4>
						<ul className="list-disc space-y-2 pl-4 text-sm leading-relaxed">
							{draft.review.map((s) => (
								<li key={s}>{s}</li>
							))}
						</ul>
					</section>
					<div className="space-y-2 rounded-xl border p-4 text-sm">
						<p className="text-muted-foreground">
							Retained records cannot prove current use or consent.
						</p>
						<details className="space-y-2">
							<summary className="cursor-pointer font-medium">
								Live evidence
							</summary>
							<p className="text-muted-foreground">
								Recent activity falls within{" "}
								{draft.settings.stale_after_minutes} minutes. Consent drops
								cover today and yesterday in UTC.
							</p>
							<dl className="space-y-2 text-sm">
								{(Object.keys(observation) as (keyof Notice["evidence"])[]).map(
									(k) => (
										<div
											key={k}
											className="flex flex-wrap justify-between gap-2"
										>
											<dt className="text-muted-foreground">
												{observation[k]}
											</dt>
											<dd>{state[evidence[k]] ?? "Unknown"}</dd>
										</div>
									),
								)}
							</dl>
						</details>
					</div>
				</div>
			</div>
			<details className="space-y-3 rounded-xl border px-5 py-3 text-sm [overflow-wrap:anywhere]">
				<summary className="cursor-pointer font-medium">
					Integration instructions
				</summary>
				{/* Target the content so a fragment jump also opens the disclosure. */}
				<p id="integration" className="scroll-mt-20">
					To wait for consent, set <code>data-require-consent</code>. Restore
					the choice on every page. Call <code>consent(true)</code> only after a
					grant and <code>consent(false)</code> on withdrawal.
				</p>
				<p>
					Apply Global Privacy Control and test rejection and withdrawal in both
					the browser and the server. A banner alone cannot stop backend events
					or payments.
				</p>
				{draft.cookie ? (
					<p>
						Persistent tracking requires tracker opt-in, a same-origin HTTPS
						proxy and a working cookie removal path.
					</p>
				) : null}
				<p>
					Update <code>metrics.config.json</code> before the next apply.
				</p>
				<p className="text-muted-foreground">
					See <code>docs/privacy-notice.md</code> for evidence limits and{" "}
					<code>AGENTS.md</code> for installation choices.
					{draft.cookie
						? " See docs/persistent-identity.md for cookie setup."
						: null}
				</p>
			</details>
		</div>
	);
}
