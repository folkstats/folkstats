import { expect, it } from "vitest";
import { areas, Camera, glow, target } from "./live-globe";

it("reaches the opposite hemisphere in a minute and completes a turn in two", () => {
	const c = new Camera();
	const start = c.lon;
	for (let i = 0; i < 60 * 60; i++) c.step(1 / 60, false);
	expect(c.lon).toBeCloseTo(start + 180, 6);
	for (let i = 0; i < 60 * 30; i++) c.step(1 / 30, false);
	expect(c.lon).toBeCloseTo(start, 6);
	c.step(5, true);
	expect(c.lon).toBeCloseTo(start, 6);
	c.speed = 0;
	c.step(5, false);
	expect(c.lon).toBeCloseTo(start, 6);
});
it("holds an inspected country for eight seconds and eases back into rotation", () => {
	const c = new Camera();
	c.drag(15, 100);
	expect(c.lat).toBe(75);
	const start = c.lon;
	c.step(8, false);
	expect(c.lon).toBe(start);
	c.step(0.1, false);
	expect(c.lon).toBeGreaterThan(start);
	expect(c.lon - start).toBeLessThan(0.01);
	c.step(1.6, false);
	const resumed = c.lon;
	c.step(1, false);
	expect(c.lon - resumed).toBeCloseTo(3);
});
it("takes the short way across the date line and skips the pan with reduced motion", () => {
	const c = new Camera();
	c.look(179, 0, true);
	expect(c.pan).toBeNull();
	c.look(-179, -5, false);
	expect(c.pan?.dx).toBe(2);
	c.step(2, false);
	expect(c.lon).toBe(-179);
	expect(c.lat).toBe(-5);
});
it("centres countries on real map dots and leaves missing positions unknown", () => {
	expect(areas.size).toBeGreaterThan(150);
	for (const points of areas.values())
		for (const { x, y, z } of points) {
			if (Math.abs(x * x + y * y + z * z - 1) < 1e-8) continue;
			throw new Error("Invalid land dot");
		}
	expect(target("US")?.lon).toBeLessThan(-80);
	expect(target("IN")?.lon).toBeGreaterThan(65);
	expect(target("XX")).toBeNull();
});
it("blends successive observations without resetting or overshooting the glow", () => {
	const first = glow(0, 1, 0.25);
	expect(first).toBeGreaterThan(0);
	expect(glow(first, 8, 0)).toBeCloseTo(first);
	const more = glow(first, 1000, 0.25);
	expect(more).toBeGreaterThan(first);
	expect(more).toBeLessThan(1);
	const fading = glow(more, 0, 0.25);
	expect(fading).toBeGreaterThan(0);
	expect(fading).toBeLessThan(more);
	expect(glow(fading, 0, Infinity)).toBe(0);
});
