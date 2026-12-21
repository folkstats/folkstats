"use client";
import { Pause, Play } from "lucide-react";
import { useEffect, useState } from "react";
import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { readLive } from "@/lib/api/server";
import { formatNumber } from "@/lib/format";
import { LiveDay } from "./live-day";
import { LiveGlobe } from "./live-globe";

type Sample = Awaited<ReturnType<typeof readLive>>;
const STEP = 15000;
const WINDOW = 300000;

// Keep only observations made in this tab. The windows overlap, so adding
// counts together would inflate traffic. Missing observations leave gaps.
function Trend({ samples }: { samples: Sample[] }) {
	const latest = samples.at(-1);
	if (!latest || samples.length < 2) return null;
	const peak = Math.max(...samples.map((s) => s.visitors));
	const x = (at: number) => 990 - ((latest.at - at) / WINDOW) * 980;
	const y = (value: number) => 96 - (value / Math.max(1, peak)) * 92;
	return (
		<div className="space-y-2">
			<div className="flex items-center justify-between text-sm text-muted-foreground">
				<span>{clock(latest.at - WINDOW)}</span>
				<span>Peak {formatNumber(peak)}</span>
				<span>{clock(latest.at)}</span>
			</div>
			<svg
				className="h-28 w-full"
				viewBox="0 0 1000 100"
				preserveAspectRatio="none"
				aria-hidden="true"
			>
				{[4, 50, 96].map((v) => (
					<line
						key={v}
						x1={0}
						x2={1000}
						y1={v}
						y2={v}
						stroke="currentColor"
						opacity={0.1}
					/>
				))}
				{samples.map(({ at, visitors }, i) => {
					const before = samples[i - 1];
					return (
						<g key={at}>
							{before && at - before.at < STEP * 2 ? (
								<line
									x1={x(before.at)}
									y1={y(before.visitors)}
									x2={x(at)}
									y2={y(visitors)}
									stroke="currentColor"
									strokeWidth={2}
									vectorEffect="non-scaling-stroke"
								/>
							) : null}
							<line
								x1={x(at)}
								x2={x(at)}
								y1={y(visitors)}
								y2={y(visitors)}
								stroke="currentColor"
								strokeWidth={5}
								strokeLinecap="round"
								vectorEffect="non-scaling-stroke"
							/>
						</g>
					);
				})}
			</svg>
			<ol className="sr-only" aria-label="Observed visitor counts">
				{samples.map((s) => (
					<li key={s.at}>
						{clock(s.at)} · {formatNumber(s.visitors)}
					</li>
				))}
			</ol>
		</div>
	);
}
function clock(at: number) {
	return `${new Date(at).toISOString().slice(11, 19)} UTC`;
}

export function LiveActivity({
	id,
	csrf,
	extended = false,
	signup = false,
}: {
	id: string;
	csrf?: string | undefined;
	extended?: boolean;
	signup?: boolean;
}) {
	const [paused, setPaused] = useState(false);
	const [samples, setSamples] = useState<Sample[]>([]);
	const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
	useEffect(() => {
		const report = (visitors: number | null) =>
			window.dispatchEvent(
				new CustomEvent("folkstats:live-count", { detail: { id, visitors } }),
			);
		if (paused) {
			report(null);
			return;
		}
		let timer: number | undefined;
		let request: AbortController | undefined;
		// The site navigation may hydrate after a fast first response.
		// Replay only a current observation from this effect's lifetime.
		let latest: { visitors: number; time: number } | undefined;
		function replay() {
			if (
				latest &&
				!document.hidden &&
				performance.now() - latest.time < STEP * 2
			)
				report(latest.visitors);
		}
		async function update() {
			const controller = new AbortController();
			request = controller;
			try {
				const sample = await readLive(id, controller.signal, true);
				if (controller.signal.aborted) return;
				setSamples((previous) => [
					...previous.filter(
						(s) => s.at >= sample.at - WINDOW && sample.at - s.at >= STEP / 2,
					),
					sample,
				]);
				setState("ready");
				latest = { visitors: sample.visitors, time: performance.now() };
				report(sample.visitors);
			} catch {
				if (controller.signal.aborted) return;
				setState("failed");
				latest = undefined;
				report(null);
			}
			timer = window.setTimeout(update, STEP);
		}
		function stop() {
			window.clearTimeout(timer);
			request?.abort();
			latest = undefined;
			report(null);
		}
		function sync() {
			stop();
			if (document.hidden) return;
			setState((current) => (current === "failed" ? current : "loading"));
			void update();
		}
		sync();
		window.addEventListener("folkstats:live-ready", replay);
		document.addEventListener("visibilitychange", sync);
		return () => {
			window.removeEventListener("folkstats:live-ready", replay);
			document.removeEventListener("visibilitychange", sync);
			stop();
		};
	}, [id, paused]);
	const last = samples.at(-1);
	const showReading =
		state === "ready" || (paused && state === "loading" && !!last);
	const toggle = paused ? "Resume updates" : "Pause updates";
	return (
		<>
			<Card className="gap-0 overflow-hidden py-0">
				<LiveGlobe
					countries={showReading ? last?.countries : undefined}
					lookup={showReading ? last?.lookup : undefined}
					paused={paused}
				>
					{/* Reporting and map share a single observation. */}
					<div className="space-y-3">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
							<h2 className="flex items-center gap-1 text-sm font-medium">
								Active visitors
								<Help label="active visitors">
									Each visitor ID counts once per five-minute window. Only
									traffic classified as people counts. IDs can be shared or
									change daily. This tab checks every 15 seconds while visible.
									The glow marks IDs active in the last 15 seconds, including
									repeat visits. Selecting a country or dragging pauses rotation
									for eight seconds. Gaps in the chart mean no reading.
								</Help>
							</h2>
							<div className="ml-auto flex items-center gap-2 text-sm">
								{paused ? <span>Paused</span> : null}
								<Button
									variant="outline"
									type="button"
									size="icon-sm"
									aria-label={toggle}
									title={toggle}
									onClick={() => setPaused(!paused)}
								>
									{paused ? (
										<Play aria-hidden="true" />
									) : (
										<Pause aria-hidden="true" />
									)}
								</Button>
							</div>
						</div>
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<div role="status" aria-atomic="true">
								{showReading && last ? (
									<span
										data-testid="live-count"
										className="text-5xl font-semibold tracking-tight tabular-nums"
									>
										{formatNumber(last.visitors)}
									</span>
								) : state === "failed" ? (
									"Live count unavailable"
								) : paused ? (
									"No reading yet"
								) : (
									"Loading…"
								)}
							</div>
							<p className="text-sm text-muted-foreground tabular-nums">
								<span>Last 5 minutes</span>
								{showReading && last ? (
									<span className="block text-xs">{clock(last.at)}</span>
								) : null}
							</p>
						</div>
						{showReading ? <Trend samples={samples} /> : null}
					</div>
				</LiveGlobe>
			</Card>
			{csrf ? (
				<LiveDay
					id={id}
					csrf={csrf}
					extended={extended}
					signup={signup}
					paused={paused}
				/>
			) : null}
		</>
	);
}
