"use client";

import { useEffect, useState } from "react";
import { readLiveDay } from "@/lib/api/server";
import { type TrafficValueModel, trafficValue } from "@/lib/traffic-value";
import { TrafficValue } from "./traffic-value";

export function LiveDay({
	id,
	csrf,
	extended,
	signup,
	paused,
}: {
	id: string;
	csrf: string;
	extended: boolean;
	signup: boolean;
	paused: boolean;
}) {
	const [state, setState] = useState<
		{ model: TrafficValueModel; unavailable: boolean } | null | "failed"
	>(null);
	useEffect(() => {
		if (paused) return;
		let timer: number | undefined;
		let request: AbortController | undefined;
		async function load() {
			const controller = new AbortController();
			request = controller;
			const started = performance.now();
			let delay = 60000;
			try {
				const result = await readLiveDay(id, csrf, extended, controller.signal);
				if (controller.signal.aborted) return;
				const model = trafficValue({ ...result, live: true, signup });
				if (!model) throw new Error("Day changed");
				setState({ model, unavailable: extended && !result.revenue });
				// Align refreshes to the server's next minute, including local midnight.
				const asOf = Date.parse(result.totals.freshness.as_of);
				delay = 60000 - (asOf % 60000);
			} catch {
				if (controller.signal.aborted) return;
				setState("failed");
			}
			timer = window.setTimeout(
				load,
				Math.max(1000, delay - (performance.now() - started)),
			);
		}
		function stop() {
			window.clearTimeout(timer);
			request?.abort();
		}
		function sync() {
			stop();
			if (!document.hidden) {
				setState(null);
				void load();
			}
		}
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => {
			stop();
			document.removeEventListener("visibilitychange", sync);
		};
	}, [id, csrf, extended, signup, paused]);

	return (
		<section aria-label="Today" className="min-w-0 space-y-3">
			<div className="flex items-baseline gap-2 flex-wrap">
				<h2 className="text-lg font-semibold tracking-tight">Today</h2>
				{state && state !== "failed" ? (
					<span className="text-sm text-muted-foreground">
						Through {state.model.time} · {state.model.zone} · Hourly
					</span>
				) : null}
				{state && state !== "failed" && state.model.compare ? (
					<span className="text-xs text-muted-foreground sm:ml-auto">
						Totals compared with all of yesterday
					</span>
				) : null}
			</div>
			{state && state !== "failed" ? (
				<TrafficValue model={state.model} unavailable={state.unavailable} />
			) : (
				<p className="rounded-2xl border bg-card p-6 text-sm text-muted-foreground">
					{state === "failed"
						? "Today’s chart is unavailable."
						: paused
							? "Chart updates paused."
							: "Loading today’s chart…"}
				</p>
			)}
		</section>
	);
}
