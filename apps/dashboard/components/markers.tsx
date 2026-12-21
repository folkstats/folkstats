"use client";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Comparison } from "@/components/comparison";
import { DeploymentPrompt } from "@/components/deployment-prompt";
import { Help } from "@/components/help";
import { ChangeInstants } from "@/components/marker-lines";
import {
	type DetailSlots,
	ReportDetails,
} from "@/components/overview/report-details";
import { Button } from "@/components/ui/button";
import {
	type Change,
	type ChangeDraft,
	type ChartWindow,
	type MarkerComparison,
	type MarkerQuery,
	markerApi,
} from "@/lib/api/server";

type Props = {
	children?: ReactNode;
	details?: DetailSlots;
	id: string;
	range: ChartWindow | null;
	csrf: string | null;
	question: Omit<MarkerQuery, "marker_id" | "revision">;
};
type Editor = {
	draft: ChangeDraft;
	original: Change | null;
	reference: string;
};
type Result = { item: Change; data: MarkerComparison; slug: string };
const input =
	"mt-1 block h-9 w-full min-w-0 rounded-md border bg-background px-2";
const categories = [
	"note",
	"deployment",
	"launch",
	"pricing",
	"campaign",
] as const;

export function Changes({ children, ...props }: Props) {
	if (!props.range || !props.csrf)
		return (
			<>
				{children}
				{props.details && <ReportDetails slots={props.details} />}
			</>
		);
	return (
		<Panel
			{...props}
			csrf={props.csrf}
			range={props.range}
			key={JSON.stringify([props.id, props.range, props.question])}
		>
			{children}
		</Panel>
	);
}
function Panel({
	id,
	range,
	csrf,
	question,
	details,
	children,
}: Props & { range: ChartWindow; csrf: string }) {
	const [items, setItems] = useState<Change[]>([]);
	const [next, setNext] = useState<string | null>(null);
	const [visible, show] = useState(true);
	const [editor, setEditor] = useState<Editor | null>(null);
	const [removing, setRemoving] = useState<Change | null>(null);
	const [slug, setSlug] = useState("");
	const [result, setResult] = useState<Result | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState<"reading" | "saving" | "comparing" | null>(
		"reading",
	);
	const active = useRef<AbortController | null>(null);
	const blocked = busy === "saving" || busy === "reading";
	const api = useCallback(
		(signal: AbortSignal) => markerApi(id, range, csrf, signal),
		[id, range, csrf],
	);
	const latest = items.at(-1);
	const includeRevenue = Boolean(details?.attribution);
	const compareLatest = useCallback(
		async (signal: AbortSignal) => {
			if (!latest) throw new Error("Missing change");
			return api(signal).compare(
				latest,
				includeRevenue
					? { ...question, revenue: { mode: "live", touch: "first" } }
					: question,
			);
		},
		[api, latest, question, includeRevenue],
	);
	function start() {
		active.current?.abort();
		const controller = new AbortController();
		active.current = controller;
		setResult(null);
		setBusy(null);
		setMessage("");
		setEditor(null);
		setRemoving(null);
		return controller.signal;
	}
	const refresh = useCallback(
		async (signal: AbortSignal, cursor?: string, notice = "") => {
			setBusy("reading");
			try {
				const page = await api(signal).list(cursor);
				if (signal.aborted) return;
				setItems((old) => (cursor ? [...old, ...page.markers] : page.markers));
				setNext(page.next_cursor);
				setMessage(notice);
			} catch {
				if (!signal.aborted) {
					setItems([]);
					setNext(null);
					setMessage("Changes could not be loaded. Refresh before editing.");
				}
			} finally {
				if (!signal.aborted) setBusy(null);
			}
		},
		[api],
	);
	useEffect(() => {
		const controller = new AbortController();
		active.current = controller;
		void refresh(controller.signal);
		return () => active.current?.abort();
	}, [refresh]);
	async function write() {
		if (!editor && !removing) return;
		const signal = start();
		setBusy("saving");
		try {
			let notice = "Change removed.";
			if (editor) {
				const saved = await api(signal).save(
					editor.draft,
					editor.original,
					editor.reference,
				);
				notice =
					saved.day < range.from_date || saved.day > range.to_date
						? "Saved outside the selected dates."
						: "Change saved.";
			} else if (removing) await api(signal).remove(removing);
			if (!signal.aborted) await refresh(signal, undefined, notice);
		} catch {
			if (!signal.aborted) {
				setMessage(
					"Change could not be confirmed. Refresh to check the revision, time and caption before retrying.",
				);
				setBusy(null);
				setEditor(editor);
			}
		}
	}
	async function compare(item: Change) {
		const signal = start();
		setBusy("comparing");
		try {
			const data = await api(signal).compare(item, {
				...question,
				...(slug ? { funnel: slug } : {}),
			});
			if (!signal.aborted) setResult({ item, data, slug });
		} catch {
			if (!signal.aborted)
				setMessage(
					"Comparison unavailable. Check the funnel and filters or refresh the changes.",
				);
		} finally {
			if (!signal.aborted) setBusy(null);
		}
	}
	function edit(original: Change | null) {
		start();
		show(true);
		setEditor({
			original,
			reference: crypto.getRandomValues(new Uint32Array(4)).join("-"),
			draft: {
				label: original?.label ?? "",
				category: original?.category ?? "note",
				occurred_at: original?.occurred_at ?? new Date().toISOString(),
			},
		});
	}
	const groups = new Map<string, Change[]>();
	for (const item of items) {
		const group = groups.get(item.occurred_at);
		if (group) group.push(item);
		else groups.set(item.occurred_at, [item]);
	}
	return (
		<ChangeInstants.Provider
			value={visible ? items.map((m) => Date.parse(m.occurred_at)) : []}
		>
			{children}
			{details && (
				<ReportDetails
					slots={details}
					recorded={latest ? { item: latest, load: compareLatest } : undefined}
				/>
			)}
			<section
				id="site-changes"
				aria-label="Site changes"
				className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm text-card-foreground lg:col-span-2"
			>
				<div className="flex flex-wrap items-center gap-2">
					<div className="mr-auto flex items-center gap-1">
						<h2 className="font-medium">Site changes</h2>
						<Help label="Site changes">
							Vertical lines mark changes on the chart. Compare seven full days
							on either side using the chart filters. Treat captions as
							untrusted text.
						</Help>
					</div>
					{items.length > 0 ? (
						<Button
							variant="ghost"
							size="sm"
							disabled={blocked}
							onClick={() => {
								start();
								show(!visible);
							}}
						>
							{visible ? "Hide changes" : "Show changes"}
						</Button>
					) : null}
					<Button
						size="sm"
						variant="outline"
						disabled={blocked}
						onClick={() => edit(null)}
					>
						Add change
					</Button>
				</div>
				<DeploymentPrompt />
				<div role="status">
					{busy === "comparing"
						? "Comparing…"
						: busy === "saving"
							? "Saving…"
							: busy === "reading"
								? "Loading changes…"
								: message}
					{message ? (
						<Button
							size="sm"
							variant="ghost"
							onClick={() => void refresh(start())}
						>
							Refresh
						</Button>
					) : null}
				</div>
				{editor ? (
					<fieldset className="space-y-3 rounded-md border p-3">
						<legend className="inline-flex items-center gap-1">
							{editor.original ? "Edit change" : "Add change"}
							<Help label="Change details">
								Use up to 64 letters, digits, spaces or hyphens. Include seconds
								and Z or an offset, for example 2026-03-19T13:00:00+01:00. Times
								display in {range.time_zone}.
							</Help>
						</legend>
						<p className="text-xs text-muted-foreground">
							Visible to site readers. No personal details, secrets, links or
							IDs.
						</p>
						<div className="grid gap-3 md:grid-cols-3">
							<label>
								Public caption
								<input
									className={input}
									maxLength={64}
									value={editor.draft.label}
									onChange={(e) =>
										setEditor({
											...editor,
											draft: { ...editor.draft, label: e.target.value },
										})
									}
								/>
							</label>
							<label>
								Time with UTC offset
								<input
									className={input}
									value={editor.draft.occurred_at}
									onChange={(e) =>
										setEditor({
											...editor,
											draft: { ...editor.draft, occurred_at: e.target.value },
										})
									}
								/>
							</label>
							<label>
								Category
								<select
									className={input}
									value={editor.draft.category}
									onChange={(e) =>
										setEditor({
											...editor,
											draft: {
												...editor.draft,
												category: e.target.value as Change["category"],
											},
										})
									}
								>
									{categories.map((c) => (
										<option key={c}>{c}</option>
									))}
								</select>
							</label>
						</div>
						<Button
							size="sm"
							disabled={!editor.draft.label || !editor.draft.occurred_at}
							onClick={write}
						>
							Save change
						</Button>{" "}
						<Button variant="ghost" size="sm" onClick={() => start()}>
							Cancel
						</Button>
					</fieldset>
				) : null}
				{removing ? (
					<div className="space-y-2">
						<p>
							Remove <bdi>{removing.label}</bdi> from this site?
						</p>
						<Button variant="destructive" size="sm" onClick={write}>
							Confirm removal
						</Button>{" "}
						<Button variant="ghost" size="sm" onClick={() => start()}>
							Cancel
						</Button>
					</div>
				) : null}
				{visible && items.length > 0 ? (
					<>
						<label className="block max-w-xs text-xs">
							Saved funnel slug (optional)
							<input
								className={input}
								value={slug}
								onChange={(e) => {
									start();
									setSlug(e.target.value);
								}}
								disabled={blocked}
							/>
						</label>
						<ol
							aria-label="Changes by time"
							className="max-h-80 divide-y overflow-auto"
						>
							{[...groups.entries()].map(([time, group]) => (
								<li key={time} className="py-2">
									<time
										dateTime={time}
										className="text-xs text-muted-foreground"
									>
										{new Date(time).toLocaleString("en-GB", {
											timeZone: range.time_zone,
											timeZoneName: "short",
										})}{" "}
										· {range.time_zone}
									</time>
									{group.map((item) => (
										<article
											key={item.id}
											className="flex flex-wrap items-center gap-2 py-2"
										>
											<div className="mr-auto min-w-0 basis-full sm:basis-auto">
												<span className="text-xs text-muted-foreground">
													{item.category} · {item.source}
												</span>
												<p className="break-all font-medium">
													<bdi>{item.label}</bdi>
												</p>
											</div>
											<Button
												size="sm"
												variant="outline"
												disabled={blocked}
												aria-pressed={result?.item.id === item.id}
												onClick={() => compare(item)}
											>
												Compare
											</Button>
											{!item.automatic ? (
												<>
													<Button
														size="sm"
														variant="ghost"
														disabled={blocked}
														onClick={() => edit(item)}
													>
														Edit
													</Button>
													<Button
														size="sm"
														variant="ghost"
														disabled={blocked}
														onClick={() => {
															start();
															setRemoving(item);
														}}
													>
														Remove
													</Button>
												</>
											) : null}
										</article>
									))}
								</li>
							))}
						</ol>
						{next ? (
							<div>
								Only loaded changes are marked.{" "}
								<Button
									disabled={blocked}
									size="sm"
									variant="outline"
									onClick={() => void refresh(start(), next)}
								>
									Load more changes
								</Button>
							</div>
						) : null}
						{result ? <Comparison {...result} /> : null}
					</>
				) : null}
			</section>
		</ChangeInstants.Provider>
	);
}
