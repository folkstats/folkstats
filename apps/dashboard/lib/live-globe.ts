import type { LiveCountry } from "@/lib/api/server";
import { land } from "./land";

export const radians = Math.PI / 180;
const wrap = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;
const tilt = (a: number) => Math.max(-75, Math.min(75, a));
const smooth = (t: number) => t * t * t * (10 + t * (-15 + 6 * t));

export type Point = { x: number; y: number; z: number };
export function sphere(lon: number, lat: number): Point {
	const radius = Math.cos(lat * radians);
	return {
		x: Math.cos(lon * radians) * radius,
		y: Math.sin(lon * radians) * radius,
		z: Math.sin(lat * radians),
	};
}

// Equal angular spacing along each parallel. Shorter rows at high latitudes
// prevent points bunching up at the poles.
function unpack() {
	const areas = new Map<string, Point[]>();
	land.forEach((row, i) => {
		const [width, ...runs] = row.split(" ");
		const lat = ((i + 0.5) * 180) / land.length - 90;
		for (const run of runs) {
			const code = run.slice(0, 2);
			const points: Point[] = areas.get(code) ?? [];
			areas.set(code, points);
			const [start = 0, length = 0] = run.slice(2).split("+").map(Number);
			for (let j = start; j < start + length; j++)
				points.push(sphere(((j + 0.5) * 360) / Number(width) - 180, lat));
		}
	});
	return areas;
}

export const areas = unpack();

// Pick a land dot close to the spherical mean, even across the date line.
// The camera target is a country, never an inferred visitor coordinate.
export function target(code: string) {
	const points = areas.get(code);
	if (!points?.length) return null;
	let x = 0,
		y = 0,
		z = 0;
	for (const p of points) {
		x += p.x;
		y += p.y;
		z += p.z;
	}
	const score = (p: Point) => x * p.x + y * p.y + z * p.z;
	const point = points.reduce((best, p) => (score(p) > score(best) ? p : best));
	return {
		lon: Math.atan2(point.y, point.x) / radians,
		lat: Math.asin(point.z) / radians,
	};
}

type Pan = {
	lon: number;
	lat: number;
	dx: number;
	dy: number;
	duration: number;
	elapsed: number;
};
export class Camera {
	lon = -39;
	lat = 24;
	pan: Pan | null = null;
	rest = -1.6;
	dragging = false;
	speed = 120;
	get rotating() {
		return this.speed > 0 && !this.pan && !this.dragging && this.rest <= 0;
	}
	look(lon: number, lat: number, reduced: boolean) {
		const dx = wrap(lon - this.lon),
			dy = tilt(lat) - this.lat;
		this.rest = 8;
		if (reduced) {
			this.lon = wrap(lon);
			this.lat = tilt(lat);
			this.pan = null;
			return;
		}
		this.pan = {
			lon: this.lon,
			lat: this.lat,
			dx,
			dy,
			duration: 0.65 + Math.abs(dx) * 0.006,
			elapsed: 0,
		};
	}
	drag(dx: number, dy: number) {
		this.pan = null;
		this.rest = 8;
		this.lon = wrap(this.lon - dx);
		this.lat = tilt(this.lat + dy);
	}
	step(seconds: number, paused: boolean) {
		if (this.dragging) return;
		if (this.pan) {
			const p = this.pan;
			p.elapsed += seconds;
			const t = smooth(Math.min(1, p.elapsed / p.duration));
			this.lon = wrap(p.lon + p.dx * t);
			this.lat = p.lat + p.dy * t;
			if (p.elapsed >= p.duration) this.pan = null;
			return;
		}
		if (paused || !this.speed) return;
		// Ease back in over 1.6 seconds after an inspection.
		const before = this.rest;
		this.rest = Math.max(-1.6, this.rest - seconds);
		if (this.rest > 0) return;
		const delta =
			Math.min(seconds, Math.max(0, seconds - before)) *
			smooth(-this.rest / 1.6);
		this.lon = wrap(this.lon + (360 * delta) / this.speed);
		this.lat = 24 + (this.lat - 24) * Math.exp(-delta / 17);
	}
}

// Approach a bounded brightness from the previous frame. A new reading
// never clears a country or simulates individual arrivals between polls.
export function glow(previous: number, recent: number, seconds: number) {
	const next = recent / (recent + 0.55);
	return (
		next +
		(previous - next) * Math.exp(-seconds / (next > previous ? 0.55 : 1.15))
	);
}
export function activity(countries: LiveCountry[]) {
	const rows = new Map<string, LiveCountry>();
	for (const c of countries) if (c.country) rows.set(c.country, c);
	return rows;
}
