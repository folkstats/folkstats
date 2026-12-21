"use client";
import { ChevronLeft, ChevronRight, Globe2, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { COUNTRY_CREDIT, type LiveCountry } from "@/lib/api/server";
import { globePainter } from "@/lib/draw-globe";
import { formatNumber } from "@/lib/format";
import { activity, areas, Camera, target } from "@/lib/live-globe";

const names = new Intl.DisplayNames("en", { type: "region", fallback: "none" });
type Aim = (lon: number, lat: number) => void;

export function MapView({
	rows,
	paused,
	aim,
	report = false,
}: {
	rows: LiveCountry[] | null | undefined;
	paused: boolean;
	aim: React.RefObject<Aim | null>;
	report?: boolean;
}) {
	const ref = useRef<HTMLCanvasElement>(null);
	const [camera] = useState(() => new Camera());
	const refresh = useRef<(() => void) | null>(null);
	const live = useRef({ data: new Map<string, LiveCountry>(), paused });
	const [period, setPeriod] = useState(report ? 0 : 120);

	useEffect(() => {
		live.current = { data: activity(rows ?? []), paused };
		camera.speed = period;
		refresh.current?.();
	}, [rows, paused, period, camera]);
	useEffect(() => {
		const canvas = ref.current;
		if (!canvas || !window.matchMedia) return;
		const painter = globePainter(canvas);
		if (!painter) return;
		const quiet = window.matchMedia("(prefers-reduced-motion: reduce)");
		const system = window.matchMedia("(prefers-color-scheme: dark)");
		let frame = 0,
			previous = 0,
			inView = true,
			needsSize = true,
			dirty = true,
			settle = 0;
		let grip: { id: number; x: number; y: number } | null = null;
		function schedule() {
			if (!frame && inView && !document.hidden)
				frame = requestAnimationFrame(draw);
		}
		function draw(now: number) {
			frame = 0;
			if (!inView || document.hidden || !canvas || !painter) return;
			const dt = previous
				? Math.min(0.2, Math.max(0, (now - previous) / 1000))
				: 0;
			previous = now;
			const { data, paused } = live.current;
			const moving = !!camera.pan;
			camera.step(dt, paused);
			const rotating = !paused && camera.rotating;
			const state = String(rotating);
			if (canvas.dataset.rotating !== state) canvas.dataset.rotating = state;
			if (!paused) settle = Math.max(0, settle - dt);
			if (dirty || rotating || moving || (!paused && settle > 0)) {
				// Changing a canvas dimension erases its pixels. Resize and
				// paint in the same frame, even when automatic motion is off.
				if (needsSize) {
					painter.resize();
					needsSize = false;
				}
				painter.draw(
					camera,
					data,
					quiet.matches || (dirty && dt === 0) ? Infinity : paused ? 0 : dt,
				);
				dirty = false;
			}
			if (camera.pan || (!paused && (camera.speed > 0 || settle > 0)))
				schedule();
		}
		function changed() {
			dirty = true;
			settle = quiet.matches ? 0 : 6;
			schedule();
		}
		function resize() {
			needsSize = true;
			dirty = true;
			schedule();
		}
		function visible() {
			cancelAnimationFrame(frame);
			frame = 0;
			previous = 0;
			dirty = true;
			schedule();
		}
		function reduce() {
			if (quiet.matches) {
				camera.speed = 0;
				camera.pan = null;
				setPeriod(0);
			}
			changed();
		}
		function down(e: PointerEvent) {
			if (grip || e.button !== 0) return;
			grip = { id: e.pointerId, x: e.clientX, y: e.clientY };
			canvas?.setPointerCapture(e.pointerId);
			camera.dragging = true;
			camera.pan = null;
			dirty = true;
			schedule();
		}
		function drag(e: PointerEvent) {
			if (!grip || grip.id !== e.pointerId || !canvas) return;
			const scale =
				172 / Math.max(1, Math.min(canvas.clientWidth, canvas.clientHeight));
			camera.drag((e.clientX - grip.x) * scale, (e.clientY - grip.y) * scale);
			grip.x = e.clientX;
			grip.y = e.clientY;
			dirty = true;
			schedule();
		}
		function up(e: PointerEvent) {
			if (grip?.id !== e.pointerId) return;
			camera.dragging = false;
			camera.rest = 8;
			grip = null;
			dirty = true;
			schedule();
		}
		aim.current = (lon, lat) => {
			camera.look(lon, lat, quiet.matches);
			dirty = true;
			schedule();
		};
		refresh.current = changed;
		const observer = new ResizeObserver(resize);
		observer.observe(canvas);
		const theme = new MutationObserver(resize);
		theme.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme"],
		});
		const visibility = new IntersectionObserver((entries) => {
			inView = !!entries[0]?.isIntersecting;
			visible();
		});
		visibility.observe(canvas);
		canvas.addEventListener("pointerdown", down);
		canvas.addEventListener("pointermove", drag);
		for (const name of [
			"pointerup",
			"pointercancel",
			"lostpointercapture",
		] as const)
			canvas.addEventListener(name, up);
		document.addEventListener("visibilitychange", visible);
		system.addEventListener("change", resize);
		quiet.addEventListener("change", reduce);
		reduce();
		resize();
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
			visibility.disconnect();
			theme.disconnect();
			canvas.removeEventListener("pointerdown", down);
			canvas.removeEventListener("pointermove", drag);
			for (const name of [
				"pointerup",
				"pointercancel",
				"lostpointercapture",
			] as const)
				canvas.removeEventListener(name, up);
			document.removeEventListener("visibilitychange", visible);
			system.removeEventListener("change", resize);
			quiet.removeEventListener("change", reduce);
			aim.current = null;
			refresh.current = null;
		};
	}, [aim, camera]);
	if (report)
		return (
			<canvas
				ref={ref}
				className="block aspect-square w-full max-w-[218px] cursor-grab touch-none active:cursor-grabbing"
				role="img"
				aria-label="Visitors by country"
			/>
		);
	return (
		<div
			hidden={!rows}
			className="flex min-w-0 flex-col justify-center bg-accent/40 p-3"
		>
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
				<label className="flex items-center gap-1.5 rounded-lg border bg-background px-2">
					<RotateCw aria-hidden="true" className="size-3.5" />
					<select
						className="h-9 bg-background font-medium"
						aria-label="Globe rotation"
						value={period}
						onChange={(e) => {
							camera.rest = -1.6;
							setPeriod(Number(e.target.value));
						}}
					>
						<option value="0">Rotation off</option>
						<option value="240">4 min / turn</option>
						<option value="120">2 min / turn</option>
						<option value="60">1 min / turn</option>
					</select>
				</label>
				<div className="flex">
					<Button
						variant="ghost"
						size="icon"
						aria-label="Rotate west"
						onClick={() => aim.current?.(camera.lon - 45, camera.lat)}
					>
						<ChevronLeft />
					</Button>
					<Button
						variant="ghost"
						size="icon"
						aria-label="Return to initial view"
						onClick={() => aim.current?.(-39, 24)}
					>
						<Globe2 />
					</Button>
					<Button
						variant="ghost"
						size="icon"
						aria-label="Rotate east"
						onClick={() => aim.current?.(camera.lon + 45, camera.lat)}
					>
						<ChevronRight />
					</Button>
				</div>
			</div>
			<canvas
				ref={ref}
				className="my-auto block aspect-square max-h-[34rem] w-full cursor-grab touch-none active:cursor-grabbing"
				role="img"
				aria-label="Recent activity by country"
			/>
			<div className="flex flex-wrap justify-center gap-x-5 gap-y-1 py-2 text-xs">
				<span className="flex items-center gap-2">
					<i className="size-2 rounded-full bg-primary" />
					Active in 5 min
				</span>
				<span className="flex items-center gap-2">
					<i className="size-2 rounded-full bg-[var(--positive)]" />
					Active in 15 sec
				</span>
			</div>
		</div>
	);
}

export function LiveGlobe({
	countries,
	lookup,
	paused,
	children,
}: {
	countries: LiveCountry[] | null | undefined;
	lookup: "unconfigured" | "stale" | "current" | undefined;
	paused: boolean;
	children: ReactNode;
}) {
	const aim = useRef<Aim | null>(null);
	const [expanded, setExpanded] = useState(false);
	const known = (countries ?? [])
		.filter((r): r is LiveCountry & { country: string } => !!r.country)
		.sort(
			(a, b) => b.visitors - a.visitors || a.country.localeCompare(b.country),
		);
	const unknown = countries?.find((c) => c.country === null);
	const largest = known[0]?.visitors ?? 1;
	const lookupWarning = lookup === "unconfigured" || lookup === "stale";
	// A validated empty list already has a zero in Active visitors.
	const showCountries =
		countries !== undefined &&
		(countries === null || countries.length > 0 || lookupWarning);
	return (
		<div className="@container">
			<div className="grid min-w-0 @2xl:grid-cols-[minmax(0,1fr)_19rem]">
				<MapView rows={countries} paused={paused || !countries} aim={aim} />
				<section
					className={
						countries
							? "min-w-0 space-y-5 p-5"
							: "col-span-full min-w-0 space-y-4 p-6"
					}
				>
					{children}
					{showCountries ? (
						<div className="space-y-3 border-t pt-4">
							<h3 className="text-sm font-medium">Countries</h3>
							{lookupWarning ? (
								<p className="text-xs text-muted-foreground">
									{lookup === "stale"
										? "Country lookup is out of date. Estimates may be inaccurate."
										: "Country lookup is off. New visits may have no country."}
								</p>
							) : null}
							{countries === null ? (
								<p className="text-sm text-muted-foreground">
									Country data unavailable
								</p>
							) : null}
							{known.length ? (
								<div>
									<div className="mb-1 flex justify-end gap-4 text-xs text-muted-foreground">
										<span className="w-12 text-right">15 sec</span>
										<span className="w-12 text-right">5 min</span>
									</div>
									<div
										className={
											expanded
												? "max-h-80 overflow-y-auto overscroll-contain px-1"
												: "px-1"
										}
									>
										{known.slice(0, expanded ? known.length : 6).map((row) => {
											const label = names.of(row.country) ?? row.country;
											const item = (
												<>
													<span className="flex min-w-0 items-center gap-2">
														<i
															aria-hidden="true"
															className={
																row.recent
																	? "size-1.5 shrink-0 rounded-full bg-[var(--positive)]"
																	: "size-1.5 shrink-0 rounded-full bg-muted-foreground/30"
															}
														/>
														<span className="break-words">{label}</span>
													</span>
													<span className="w-12 shrink-0 text-right text-muted-foreground">
														{formatNumber(row.recent)}
													</span>
													<span className="w-12 shrink-0 text-right font-medium">
														{formatNumber(row.visitors)}
													</span>
													<svg
														className="col-span-3 h-1 w-full rounded-sm bg-muted"
														aria-hidden="true"
													>
														<rect
															width={`${(100 * row.visitors) / largest}%`}
															height="4"
															rx="2"
															className="fill-[var(--chart-line)]"
														/>
													</svg>
												</>
											);
											const layout =
												"grid w-full grid-cols-[1fr_auto_auto] items-center gap-x-4 gap-y-1.5 rounded-md py-2 text-left text-xs tabular-nums";
											return areas.has(row.country) ? (
												<button
													type="button"
													className={`${layout} hover:bg-accent`}
													key={row.country}
													aria-label={`Center ${label}, ${row.recent} in 15 seconds, ${row.visitors} in 5 minutes`}
													onClick={() => {
														const p = target(row.country);
														if (p) aim.current?.(p.lon, p.lat);
													}}
												>
													{item}
												</button>
											) : (
												<div key={row.country} className={layout}>
													{item}
												</div>
											);
										})}
									</div>
									{known.length > 6 ? (
										<Button
											type="button"
											className="mt-1"
											size="sm"
											variant="ghost"
											aria-expanded={expanded}
											onClick={() => setExpanded(!expanded)}
										>
											{expanded
												? "Show fewer"
												: `All ${known.length} countries`}
										</Button>
									) : null}
								</div>
							) : null}
							{unknown ? (
								<div className="flex justify-between gap-4 text-xs tabular-nums">
									<span className="mr-auto">Unknown country</span>
									{known.length ? (
										<span className="w-12 text-right text-muted-foreground">
											{formatNumber(unknown.recent)}
										</span>
									) : null}
									<span className="w-12 text-right font-medium">
										{formatNumber(unknown.visitors)}
									</span>
								</div>
							) : null}
							{countries?.length ? (
								<p className="text-xs leading-relaxed text-muted-foreground">
									{known.length
										? "Countries are estimates. Small regions may appear only in the list. Map by Natural Earth."
										: "No country was recorded for these visits."}{" "}
									<a
										href={COUNTRY_CREDIT}
										rel="noreferrer"
										className="underline underline-offset-4"
									>
										IP Geolocation by DB-IP
									</a>
								</p>
							) : null}
						</div>
					) : null}
				</section>
			</div>
		</div>
	);
}
