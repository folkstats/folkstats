"use client";
import { useEffect, useState } from "react";
import { readLive } from "@/lib/api/server";
import { formatNumber } from "@/lib/format";

// The rail only observes the rolling total. On Live the full page owns the
// request, so use its notification and never keep polling behind Pause.
export function LiveSignal({ id, onLive }: { id: string; onLive: boolean }) {
	const [samples, setSamples] = useState<number[]>([]);
	useEffect(() => {
		let request: AbortController | undefined;
		let timer: number | undefined;
		let expiry: number | undefined;
		function record(n: number) {
			window.clearTimeout(expiry);
			setSamples((previous) => [...previous.slice(-9), n]);
			// A paused Live view or a stalled request should lose its badge.
			expiry = window.setTimeout(() => setSamples([]), onLive ? 30000 : 40000);
		}
		const clear = () => {
			request?.abort();
			window.clearTimeout(timer);
			window.clearTimeout(expiry);
			setSamples([]);
		};
		async function poll() {
			const controller = new AbortController();
			request = controller;
			try {
				const sample = await readLive(id, controller.signal);
				if (!controller.signal.aborted) record(sample.visitors);
			} catch {
				if (!controller.signal.aborted) setSamples([]);
			}
			if (!controller.signal.aborted) timer = window.setTimeout(poll, 30000);
		}
		function update() {
			clear();
			if (!onLive && !document.hidden) void poll();
		}
		function receive(event: Event) {
			if (
				!(event instanceof CustomEvent) ||
				event.detail?.id !== id ||
				document.hidden
			)
				return;
			const n = event.detail.visitors;
			if (Number.isSafeInteger(n) && n >= 0) record(n);
			else clear();
		}
		update();
		if (onLive) {
			window.addEventListener("folkstats:live-count", receive);
			window.dispatchEvent(new Event("folkstats:live-ready"));
		}
		document.addEventListener("visibilitychange", update);
		return () => {
			request?.abort();
			window.clearTimeout(timer);
			window.clearTimeout(expiry);
			window.removeEventListener("folkstats:live-count", receive);
			document.removeEventListener("visibilitychange", update);
		};
	}, [id, onLive]);
	const value = samples.at(-1);
	if (value === undefined) return null;
	const peak = Math.max(1, ...samples);
	const trend = `Recent five-minute visitor counts in this tab, ${samples.map((n) => formatNumber(n)).join(", ")}`;
	const count = `${formatNumber(value)} active in the last five minutes across the site`;
	return (
		<span className="rail-signal">
			{samples.length > 1 ? (
				<svg viewBox="0 0 42 18" aria-hidden="true">
					<title>{trend}</title>
					<polyline
						fill="none"
						stroke="currentColor"
						strokeWidth="1.7"
						strokeLinejoin="round"
						strokeLinecap="round"
						points={samples
							.map(
								(n, i) =>
									`${1 + (40 * i) / (samples.length - 1)},${16 - (14 * n) / peak}`,
							)
							.join(" ")}
					/>
				</svg>
			) : null}
			<span className="rail-count" title={count}>
				{formatNumber(value)}
			</span>
			<span id="rail-live-summary" className="sr-only">
				{samples.length > 1 ? `${count}. ${trend}` : count}
			</span>
		</span>
	);
}
