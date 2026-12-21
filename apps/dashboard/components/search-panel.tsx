"use client";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Help } from "@/components/help";
import { AdvancedButton } from "@/components/shell/advanced-button";
import { CompareLabel } from "@/components/shell/compare-label";
import { Button } from "@/components/ui/button";
import { VisitorText } from "@/components/visitor-text";
import { ImportControls, managed } from "@/edition/search";
import {
	PermissionError,
	priorWindow,
	type SearchAccess,
	SearchChanged,
	SearchDestinationChanged,
	type SearchGrant,
	type SearchHandoff,
	type SearchOAuth,
	SearchPending,
	type SearchReport,
	type SearchSelection,
	type SearchSync,
	type SearchTerms,
	searchApi,
} from "@/lib/api/server";
import { formatUtc } from "@/lib/format";
import { type GoogleAction, GoogleSetup } from "./search-google";
import {
	SearchAI,
	SearchPages,
	SearchTotals,
	TermList,
} from "./search-results";

const quiet = "text-sm text-muted-foreground";
const box = "space-y-3 rounded-xl border bg-card p-5";
const input = "h-9 max-w-full rounded-lg border bg-background px-2 text-sm";
export type ImportProps = {
	sync: SearchSync;
	grant: SearchGrant;
	busy: boolean;
	run: (
		action: { type: "refresh" } | { type: "erase"; connection: string },
	) => void;
};
type Ready = {
	review: SearchOAuth | null;
	grant: SearchGrant;
	sync?: SearchSync;
	report?: SearchReport;
	pending?: true;
	stale?: boolean;
};
const shift = (day: string, n: number) =>
	new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);

// Evaluate at load, in the same time units as the CLI's import health check.
// Web ranking depends on the selected web sample. AI has its own coverage.
export function searchDelayed(sync: SearchSync, now: number) {
	const age = sync.last_success ? now - Date.parse(sync.last_success) : NaN;
	return (
		!Number.isFinite(age) ||
		age < 0 ||
		age > 48 * 3600000 ||
		sync.delay_days == null ||
		sync.delay_days > 7 ||
		sync.delay_days < 1 ||
		!sync.data_through ||
		shift(sync.today, -sync.delay_days) !== sync.data_through ||
		sync.state !== "done" ||
		!!sync.failure ||
		!!sync.next_day ||
		!!sync.retry_at ||
		sync.pending_days.length > 0
	);
}

function SelfHostedSetup({ alternative }: { alternative: boolean }) {
	return (
		<details className="max-w-3xl text-sm leading-6 [overflow-wrap:anywhere] [&_code]:inline-block [&_code]:max-w-full">
			<summary className="cursor-pointer font-medium">
				{alternative ? "Use a service account instead" : "Self-hosted setup"}
			</summary>
			<ol
				aria-label="Self-hosted setup steps"
				className="mt-3 list-decimal space-y-3 pl-5 text-muted-foreground marker:font-medium marker:text-foreground [&_strong]:font-medium [&_strong]:text-foreground"
			>
				<li>
					<strong>Choose a verified property.</strong> In Search Console, select
					an existing public property. A URL prefix covers one protocol, host
					and path prefix. A Domain property includes subdomains across
					protocols.
				</li>
				<li>
					<strong>Check the site and hosts.</strong> In{" "}
					<code>metrics.config.json</code>, set{" "}
					<code>site.settings.search_console</code> to the exact property,
					coverage and <code>manual</code> schedule. Validate, review the plan
					and apply it.
				</li>
				<li>
					<strong>Create a dedicated service account.</strong> In Google Cloud,
					enable the Search Console API. Give the service account no project
					roles.
				</li>
				<li>
					<strong>Grant access to this property only.</strong> In Google Cloud,
					copy the Email field of the enabled service account. In Search
					Console, open Settings → Users and permissions → Add user. Paste that
					email and choose Restricted user.
					<p className="mt-1">
						If Google reports “email not found”, check the address and property.
						New addresses can take hours to appear. Retry the same address
						later. Do not increase permissions.
					</p>
				</li>
				<li>
					<strong>Authorize and check access.</strong> Use a private owner
					session and CSRF token. If key downloads are blocked, stop here. Keep
					the JSON key in a private file outside the repository. Pass it by
					standard input to <code>search-console authorize</code>. Use the
					returned revision with <code>search-console probe</code>.
				</li>
				<li>
					<strong>Start a manual import separately.</strong> With the owner
					session, check dates with <code>search-console preview</code> and
					queue them with <code>search-console backfill</code>. Use a site read
					key to check saved access with <code>search-console status</code> and
					progress with <code>search-console sync</code>.
				</li>
			</ol>
			<p className="mt-4">
				For owner commands and troubleshooting, see{" "}
				<code>docs/search-console.md</code> and <code>docs/search-sync.md</code>
				.
			</p>
		</details>
	);
}

function Recovery({
	review,
	grant,
	sync,
}: {
	review: SearchOAuth | null;
	grant: SearchGrant;
	sync: SearchSync | undefined;
}) {
	const queued = sync?.state === "queued" || sync?.state === "waiting";
	const unavailable = grant.state !== "connected";
	if (grant.state === "disconnected" && review?.enabled)
		return (
			<div className="rounded-xl border px-5 py-3">
				<SelfHostedSetup alternative />
			</div>
		);
	const [title, detail] =
		grant.state === "disconnected"
			? [
					"Connect Search Console",
					"Use your Google Cloud project and run the CLI as the site owner.",
				]
			: unavailable
				? [
						"Check Google access",
						grant.state === "mismatch"
							? "The current property or its coverage no longer matches this site. Check all hosts and disconnect before changing the property."
							: review?.method === "oauth"
								? "Check access to the exact property. Reconnect with the intended Google account for expired or revoked access. Disconnect before changing properties."
								: "Review access to the exact property and run search-console probe. For expired or revoked access, renew the grant with search-console authorize. Disconnect the old property before changing it.",
					]
				: sync?.state === "blocked"
					? [
							"Import with the current grant",
							"Check the property and approved hosts. After a grant change, use search-console refresh or search-console backfill with the current revision. Wait for the import, then reload.",
						]
					: queued
						? [
								"Import in progress",
								"Keep the server jobs running. Check the requested dates and retry time with search-console sync.",
							]
						: sync?.state === "failed"
							? [
									"Import interrupted",
									"Review the last failure and retry the affected dates using search-console backfill.",
								]
							: [
									"Import search results",
									"Use search-console preview to inspect completed dates. Start search-console backfill for the selected range. A paused schedule resumes with a manual refresh or backfill.",
								];
	return (
		<section className={box}>
			<div className="flex items-center gap-1">
				<h3 className="font-semibold">{title}</h3>
				{grant.state === "disconnected" ? (
					<Help label="self-hosted setup">
						No hosted account is needed. This server contacts Google directly.
						Overview and native reports work without Search Console.
					</Help>
				) : null}
			</div>
			<p className={quiet}>{detail}</p>
			{grant.state === "disconnected" ? (
				<SelfHostedSetup alternative={false} />
			) : null}
		</section>
	);
}

function Operations({
	sync,
	grant,
}: {
	grant: SearchGrant;
	sync: SearchSync | undefined;
}) {
	return (
		<details className="rounded-xl border px-5 py-3 text-sm">
			<summary className="cursor-pointer font-medium">
				Connection and recovery
			</summary>
			<div className="mt-4 space-y-3 break-words text-muted-foreground">
				<p>
					Access · {grant.state.replaceAll("_", " ")} · Last check{" "}
					{grant.checked_at ? formatUtc(grant.checked_at) : "unavailable"}
				</p>
				<p>
					Inspect access with{" "}
					<code>folkstats search-console status {grant.site_id}</code>. Confirm
					the property and approved hosts before authorizing or probing.
				</p>
				{grant.hosts.length ? (
					<div className="flex flex-wrap gap-2">
						Hosts ·{" "}
						{grant.hosts.map((host) => (
							<VisitorText value={host} key={host} />
						))}
					</div>
				) : null}
				{grant.state !== "connected" ? (
					<p>
						For service accounts the owner can use{" "}
						<code>search-console authorize</code> for a new grant or{" "}
						<code>search-console probe</code> to check an existing grant.
					</p>
				) : null}
				{sync ? (
					<>
						<p>
							Import · {sync.state} · {sync.schedule} schedule · Last success{" "}
							{(sync.last_success && formatUtc(sync.last_success)) ||
								"unavailable"}
						</p>
						{sync.failure ? (
							<p>
								Last problem · {sync.failure.replaceAll("_", " ")}. Retry{" "}
								{sync.retry_at
									? formatUtc(sync.retry_at)
									: "after checking access and job health"}
								.
							</p>
						) : null}
						<p>
							Pending dates · {sync.pending_days.length}. Check coverage in{" "}
							<code>folkstats search-console sync {grant.site_id}</code>. Use{" "}
							<code>search-console refresh</code> for recent days or{" "}
							<code>search-console backfill</code> for older gaps.
						</p>
					</>
				) : null}
				<p>
					Use a site read key for status and sync. Use a private owner session
					for the other commands listed here. See{" "}
					<code>docs/search-console.md</code> for access and{" "}
					<code>docs/search-sync.md</code> for imports. Keep credentials out of
					chat and command arguments.
				</p>
				<p>
					Removing a local grant with <code>search-console disconnect</code>{" "}
					leaves stored slices. Use <code>search-console remove</code> for a
					reviewed connection. Revoke the account's access separately at Google.
				</p>
			</div>
		</details>
	);
}
export function SearchPanel({
	id,
	extended,
	csrf,
	searchOrigin,
}: SearchAccess) {
	const ticket = useRef<AbortController | null>(null);
	const [data, setData] = useState<Ready | null>(null);
	const [busy, setBusy] = useState<"report" | "terms" | "setup" | null>(
		"report",
	);
	const [handoff, setHandoff] = useState<SearchHandoff | null>(null);
	const [error, setError] = useState("");
	const [terms, setTerms] = useState<SearchTerms | null>(null);
	const [days, setDays] = useState(7);
	const [end, setEnd] = useState("");
	const controls = useId();
	const [expanded, setExpanded] = useState(false);
	const [compare, setCompare] = useState(false);
	const active = useCallback(() => {
		ticket.current?.abort();
		const request = new AbortController();
		ticket.current = request;
		setError("");
		setHandoff(null);
		setTerms(null);
		return request.signal;
	}, []);
	const fail = useCallback((e: unknown, connection: Ready | null = null) => {
		setData(e instanceof PermissionError ? null : connection);
		setError(
			e instanceof PermissionError
				? "Owner permission is required. Check your session and sign in again."
				: e instanceof SearchChanged
					? "The property or report changed. Reload to review the current selection."
					: e instanceof SearchPending
						? "An import or access check is pending. Reload and retry."
						: "Unable to verify search data. Check the connection and try again.",
		);
	}, []);
	const load = useCallback(
		async (
			length: number,
			until?: string,
			patch?: Partial<SearchSelection>,
		) => {
			const signal = active();
			setBusy("report");
			setData(null);
			let connection: Ready | null = null;
			try {
				const api = searchApi({ id, extended, csrf, searchOrigin }, signal);
				const grant = await api.grant();
				if (signal.aborted) return;
				// Optional owner setup must never block the independent service
				// account path or the display of previously imported reports.
				const review = await api.oauth(grant).catch(() => null);
				if (signal.aborted) return;
				// A pending choice has a short lifetime. Never hold it up for a
				// report. If reporting fails later, keep only the reviewed grant.
				connection = { grant, review };
				if (api.imports && grant.state !== "connected" && !review?.flow_id) {
					const sync = await api.imports.progress(grant);
					if (!signal.aborted) setData({ ...connection, sync });
					return;
				}
				if (grant.state !== "connected" || review?.flow_id) {
					setData(connection);
					return;
				}
				const sync = await api.sync(grant);
				if (signal.aborted) return;
				if (
					!sync.data_through ||
					sync.state === "blocked" ||
					sync.state === "disconnected"
				) {
					setData({ grant, review, sync });
					return;
				}
				const to = until || sync.data_through;
				const choice: SearchSelection = {
					sort: "impressions",
					touch: "first",
					offset: 0,
					...patch,
					from: shift(to, 1 - length),
					to,
				};
				setDays(length);
				setEnd(to);
				if (
					sync.pending_days.some(
						(day) => day >= priorWindow(choice).from && day <= to,
					)
				) {
					setExpanded(true);
					setData({ grant, review, sync, pending: true });
					return;
				}
				const report = await api.report(sync, choice);
				if (!signal.aborted)
					setData({
						grant,
						review,
						sync,
						report,
						stale: searchDelayed(sync, Date.now()),
					});
			} catch (e) {
				if (!signal.aborted) fail(e, connection);
			} finally {
				if (!signal.aborted) setBusy(null);
			}
		},
		[id, csrf, extended, active, fail, searchOrigin],
	);
	useEffect(() => {
		void load(7);
		return () => ticket.current?.abort();
	}, [load]);
	const report = data?.report,
		sync = data?.sync;
	function clear() {
		ticket.current?.abort();
		setTerms(null);
		setBusy(null);
	}
	useEffect(() => {
		const erase = () => {
			ticket.current?.abort();
			setTerms(null);
			setHandoff(null);
			setBusy(null);
		};
		window.addEventListener("pagehide", erase);
		return () => window.removeEventListener("pagehide", erase);
	}, []);
	async function setup(
		action:
			| GoogleAction
			| { type: "erase"; connection: string }
			| { type: "refresh" },
	) {
		if (!data || busy === "setup") return;
		const signal = active();
		setBusy("setup");
		try {
			const api = searchApi({ id, extended, csrf, searchOrigin }, signal);
			if (action.type === "refresh" || action.type === "erase") {
				if (!api.imports || !data.sync) throw new PermissionError();
				if (action.type === "refresh") await api.imports.refresh(data.grant);
				else await api.imports.erase(data.sync, action.connection);
			} else if (action.type === "disconnect") await api.disconnect(data.grant);
			else if (!data.review) throw new SearchChanged();
			else if (action.type === "start") {
				const next = await api.start();
				if (!signal.aborted) setHandoff(next);
				return;
			} else if (action.type === "cancel") await api.cancel(action.flow);
			else if (action.type === "confirm")
				await api.confirm(data.review, action.choice);
			if (!signal.aborted) await load(days);
		} catch (e) {
			if (!signal.aborted) {
				setData(null);
				setError(
					e instanceof SearchDestinationChanged
						? "Cannot verify the Google destination. Open the dashboard at the public address configured by your operator, then reload."
						: e instanceof PermissionError
							? "Owner permission is required. Check your session and sign in again."
							: "Cannot verify this change. Reload to review the current connection before trying again.",
				);
			}
		} finally {
			if (!signal.aborted) setBusy(null);
		}
	}
	async function inspect() {
		if (!extended || !sync || !report) return;
		const signal = active();
		setBusy("terms");
		try {
			const api = searchApi({ id, extended, csrf, searchOrigin }, signal);
			const reply = await api.terms(sync, {
				from: report.current.from,
				to: report.current.to,
				sort: report.sort,
				touch: report.touch,
				offset: report.offset,
			});
			if (!signal.aborted) setTerms(reply);
		} catch (e) {
			if (!signal.aborted) fail(e);
		} finally {
			if (!signal.aborted) setBusy(null);
		}
	}
	const setupControls =
		data &&
		(data.review?.enabled ||
			(data.grant.revision &&
				data.grant.property &&
				(data.grant.state === "mismatch" ||
					(data.review && data.review.method !== "service_account")))) ? (
			<GoogleSetup
				grant={data.grant}
				review={data.review}
				handoff={handoff}
				busy={busy === "setup"}
				run={setup}
			/>
		) : null;
	const setupFirst =
		!!handoff ||
		data?.review?.state !== "idle" ||
		data?.grant.state !== "connected";
	const stale = data?.stale ?? true;
	const weak =
		stale ||
		!report ||
		report.current.overall.reported !== report.current.overall.days;
	const change = (patch: Partial<SearchSelection>) =>
		void load(days, report?.current.to, {
			sort: report?.sort ?? "impressions",
			touch: report?.touch ?? "first",
			offset: 0,
			...patch,
		});
	return (
		<div className="min-w-0 space-y-5">
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0 space-y-1">
					<div className="flex items-center gap-1">
						<h2 className="text-lg font-semibold tracking-tight">
							Google Search
						</h2>
						<Help label="Search scope">
							Search Console uses its own Pacific dates and ignores traffic
							filters.
						</Help>
					</div>
					{data?.grant.property ? (
						<div className={quiet}>
							<VisitorText value={data.grant.property} />
						</div>
					) : null}
				</div>
				<Button
					variant="outline"
					type="button"
					size="icon"
					aria-label="Reload"
					title="Reload"
					disabled={busy === "report" || busy === "setup"}
					onClick={() => void load(days)}
				>
					<RefreshCw aria-hidden="true" />
				</Button>
			</header>
			{error ? (
				<p role="alert" className={box}>
					{error}
				</p>
			) : null}
			{busy === "report" ? (
				<p role="status" className={quiet}>
					Checking coverage…
				</p>
			) : null}
			{busy === "setup" ? (
				<p role="status" className={quiet}>
					Checking Google setup…
				</p>
			) : null}
			{data?.review === null ? (
				<p role="status" className={quiet}>
					{managed
						? "Check hostname verification and reload to retry Google setup."
						: "Unable to check Google setup. Reload to retry or check access with the CLI."}
				</p>
			) : null}
			{setupFirst ? setupControls : null}
			{data?.pending ? (
				<section className={box}>
					<h3 className="font-semibold">
						Pending dates overlap this comparison
					</h3>
					<p className={quiet}>
						Wait for the import or select dates clear of the pending range in
						both periods.{" "}
						{managed
							? "Check the import below."
							: "Check search-console sync for failures and retry with search-console backfill."}
					</p>
				</section>
			) : !managed &&
				data &&
				!report &&
				(data.grant.state !== "connected" || sync) ? (
				<Recovery grant={data.grant} sync={sync} review={data.review} />
			) : null}
			{busy !== "setup" && !handoff && sync && (report || data?.pending) ? (
				<div className="space-y-2">
					<div className="flex flex-wrap items-end gap-3">
						<label className="grid gap-1 text-sm text-muted-foreground">
							Period
							<select
								className={input}
								value={days}
								onChange={(e) =>
									void load(Number(e.target.value), report?.current.to ?? end, {
										touch: report?.touch ?? "first",
									})
								}
							>
								{[7, 14, 28].map((n) => (
									<option key={n} value={n}>
										{n} days
									</option>
								))}
							</select>
						</label>
						<AdvancedButton
							id={controls}
							expanded={expanded}
							setExpanded={setExpanded}
							count={
								Number(!!report && compare) +
								Number(report?.touch === "last") +
								Number(!!end && end !== sync.data_through)
							}
						/>
						{report ? (
							<p className={quiet}>
								{report.current.from} to {report.current.to}
								{compare && report.previous
									? ` vs ${report.previous.from} to ${report.previous.to}`
									: null}{" "}
								· Pacific time
								{report.touch === "last" ? " · Last touch" : ""}
							</p>
						) : null}
					</div>
					<div
						id={controls}
						hidden={!expanded}
						className="rounded-xl border p-3"
					>
						<div className="flex flex-wrap items-end gap-3">
							<label className="grid gap-1 text-sm text-muted-foreground">
								Ending in Pacific time
								<input
									type="date"
									className={input}
									max={shift(sync.today, -1)}
									value={end}
									onChange={(e) => {
										clear();
										setEnd(e.target.value);
									}}
								/>
							</label>
							<Button
								variant="outline"
								disabled={
									!end || end === report?.current.to || end >= sync.today
								}
								onClick={() =>
									void load(days, end, { touch: report?.touch ?? "first" })
								}
							>
								Apply dates
							</Button>
							{extended && report ? (
								<label className="grid gap-1 text-sm text-muted-foreground">
									Attribution
									<select
										value={report.touch}
										className={input}
										onChange={(e) =>
											change({
												touch: e.target.value === "last" ? "last" : "first",
											})
										}
									>
										<option value="first">First touch</option>
										<option value="last">Last touch</option>
									</select>
								</label>
							) : null}
							{report ? (
								<button
									type="button"
									role="switch"
									aria-checked={compare}
									className="group inline-flex min-h-9 items-center gap-2 rounded-md text-sm"
									onClick={() => {
										setCompare(!compare);
										if (
											compare &&
											(report.sort === "gains" || report.sort === "losses")
										)
											change({ sort: "impressions" });
									}}
								>
									<CompareLabel />
								</button>
							) : null}
						</div>
					</div>
					<p className={stale ? "text-sm text-warning" : quiet}>
						Google data through {sync.data_through} ·{" "}
						{sync.delay_days === null
							? "Delay unknown"
							: sync.delay_days === 1
								? "1 day behind"
								: `${sync.delay_days} days behind`}
						{stale ? ". Check the import before acting." : ""}
					</p>
				</div>
			) : null}
			{busy !== "setup" && !handoff && report ? (
				<>
					<SearchTotals compare={compare} report={report} />
					<SearchPages
						compare={compare}
						report={report}
						weak={weak}
						change={change}
					/>
					<SearchAI compare={compare} report={report} />
					{extended ? (
						<section className={box}>
							<div className="flex items-center gap-1">
								<h3 className="font-semibold">Search terms</h3>
								<Help label="search terms">
									Google may withhold terms. Each list shows up to 20 web
									results. Changes require 100 impressions in each period. Terms
									cannot explain a specific visit or purchase.
								</Help>
							</div>
							<p className={quiet}>
								Owner only. Loading asks Google for both periods. Terms can be
								sensitive. Keep them private.
							</p>
							{terms || busy === "terms" ? (
								<Button variant="outline" onClick={clear}>
									Clear terms
								</Button>
							) : (
								<Button
									variant="outline"
									disabled={end !== report.current.to}
									onClick={inspect}
								>
									Load search terms
								</Button>
							)}
							{busy === "terms" ? (
								<p role="status" className={quiet}>
									Checking access…
								</p>
							) : null}
							{terms ? <TermList data={terms} /> : null}
						</section>
					) : null}
				</>
			) : null}
			{!setupFirst ? setupControls : null}
			{managed ? (
				data && sync && !handoff ? (
					<ImportControls
						key={sync.connection_id ?? "disconnected"}
						grant={data.grant}
						sync={sync}
						busy={!!busy}
						run={setup}
					/>
				) : null
			) : data ? (
				<Operations grant={data.grant} sync={sync} />
			) : null}
		</div>
	);
}
