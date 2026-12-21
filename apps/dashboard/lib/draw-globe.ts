import type { LiveCountry } from "@/lib/api/server";
import { land } from "./land";
import { areas, type Camera, glow, radians, sphere } from "./live-globe";

const circle = 2 * Math.PI;
const lines = Array.from({ length: 25 }, (_, i) =>
	Array.from({ length: 121 }, (_, j) =>
		sphere(i < 16 ? i * 22.5 : j * 3, i < 16 ? j * 1.5 - 90 : (i - 20) * 18),
	),
);

const globeColors = {
	day: {
		water: "#f0ebff",
		shine: "#ffffff",
		rim: "#9880df",
		quiet: "#b0aacb",
		active: "#5c39be",
		hot: "#047857",
	},
	night: {
		water: "#181524",
		shine: "#332b4c",
		rim: "#b9a4ff",
		quiet: "#73688e",
		active: "#b9a4ff",
		hot: "#34d399",
	},
};

export function globePainter(canvas: HTMLCanvasElement) {
	const ctx = canvas.getContext("2d");
	if (!ctx) return null;
	const surface = document.createElement("canvas");
	const sky = surface.getContext("2d");
	if (!sky) return null;
	const lights = new Map<string, number>();
	const patches = Array.from(areas, ([country, points]) => ({
		country,
		points,
	}));
	let cx = 0,
		cy = 0,
		radius = 0;
	let palette = globeColors.day;
	function resize() {
		const w = canvas.clientWidth,
			h = canvas.clientHeight;
		const scale = Math.min(window.devicePixelRatio || 1, 2);
		cx = w / 2;
		cy = h / 2;
		radius = Math.min(cx, cy) * 0.9;
		for (const el of [canvas, surface]) {
			el.width = Math.round(w * scale);
			el.height = Math.round(h * scale);
		}
		ctx?.setTransform(scale, 0, 0, scale, 0, 0);
		if (!sky || !radius) return;
		sky.setTransform(scale, 0, 0, scale, 0, 0);
		palette =
			getComputedStyle(canvas).colorScheme === "dark"
				? globeColors.night
				: globeColors.day;
		const { rim, water, shine } = palette;
		const halo = sky.createRadialGradient(
			cx,
			cy,
			radius * 0.92,
			cx,
			cy,
			radius * 1.12,
		);
		halo.addColorStop(0, `${rim}00`);
		halo.addColorStop(0.4, `${rim}44`);
		halo.addColorStop(1, `${rim}00`);
		sky.fillStyle = halo;
		sky.fillRect(0, 0, w, h);
		const ocean = sky.createRadialGradient(
			cx - radius * 0.25,
			cy - radius * 0.28,
			0,
			cx,
			cy,
			radius,
		);
		ocean.addColorStop(0, shine);
		ocean.addColorStop(0.72, water);
		ocean.addColorStop(1, shine);
		sky.beginPath();
		sky.arc(cx, cy, radius, 0, circle);
		sky.fillStyle = ocean;
		sky.fill();
		sky.strokeStyle = `${rim}77`;
		sky.stroke();
		sky.beginPath();
		for (let i = 0; i < 120; i++) {
			const a = (i * circle) / 120,
				l = radius + 5;
			const end = l + (i % 10 === 0 ? 5 : i % 5 === 0 ? 3 : 1.5);
			sky.moveTo(cx + Math.sin(a) * l, cy + Math.cos(a) * l);
			sky.lineTo(cx + Math.sin(a) * end, cy + Math.cos(a) * end);
		}
		sky.strokeStyle = `${rim}55`;
		sky.stroke();
	}
	function draw(
		camera: Camera,
		rows: Map<string, LiveCountry>,
		seconds: number,
	) {
		if (!ctx || !radius) return;
		const { lon, lat } = camera,
			sl = Math.sin(lon * radians),
			cl = Math.cos(lon * radians);
		const sp = Math.sin(lat * radians),
			cp = Math.cos(lat * radians);
		const { quiet, rim, hot, active } = palette;
		ctx.clearRect(0, 0, 2 * cx, 2 * cy);
		ctx.drawImage(surface, 0, 0, 2 * cx, 2 * cy);
		ctx.save();
		ctx.beginPath();
		ctx.arc(cx, cy, radius, 0, circle);
		ctx.clip();
		ctx.beginPath();
		for (const line of lines) {
			let first = true;
			for (const p of line) {
				const u = p.x * cl + p.y * sl;
				if (u * cp + p.z * sp <= 0) {
					first = true;
					continue;
				}
				const x = cx + radius * (p.y * cl - p.x * sl),
					y = cy - radius * (p.z * cp - u * sp);
				if (first) ctx.moveTo(x, y);
				else ctx.lineTo(x, y);
				first = false;
			}
		}
		ctx.strokeStyle = `${rim}33`;
		ctx.lineWidth = 0.65;
		ctx.stroke();
		const base = Math.max(0.56, ((radius * Math.PI) / land.length) * 0.31);
		const max = Math.max(1, ...Array.from(rows.values(), (c) => c.visitors));
		for (const { country, points } of patches) {
			const row = rows.get(country);
			const v = glow(lights.get(country) ?? 0, row?.recent ?? 0, seconds);
			lights.set(country, v);
			const dots = new Path2D(),
				haze = v > 0.001 ? new Path2D() : null;
			for (const p of points) {
				const u = p.x * cl + p.y * sl,
					z = u * cp + p.z * sp;
				if (z <= 0) continue;
				const x = cx + radius * (p.y * cl - p.x * sl),
					y = cy - radius * (p.z * cp - u * sp);
				const r = base * (0.35 + 0.65 * Math.sqrt(z)) * Math.min(1, z / 0.065);
				dots.moveTo(x + r, y);
				dots.arc(x, y, r, 0, circle);
				if (haze) {
					haze.moveTo(x + r * 2.35, y);
					haze.arc(x, y, r * 2.35, 0, circle);
				}
			}
			ctx.fillStyle = row ? active : quiet;
			ctx.globalAlpha = row
				? 0.62 + 0.38 * Math.sqrt(row.visitors / max)
				: 0.69;
			ctx.fill(dots);
			if (haze) {
				ctx.fillStyle = hot;
				ctx.globalAlpha = v * 0.15;
				ctx.fill(haze);
				ctx.globalAlpha = v;
				ctx.fill(dots);
			}
		}
		ctx.restore();
	}
	return { resize, draw };
}
