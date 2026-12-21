import { describe, expect, it } from "vitest";
import { hashSeed, Rng } from "./random.js";

const take = (rng: Rng, n: number) =>
	Array.from({ length: n }, () => rng.next());

describe("the seeded random source", () => {
	it("gives one sequence for one seed and another for another", () => {
		expect(take(new Rng(hashSeed("a")), 50)).toEqual(
			take(new Rng(hashSeed("a")), 50),
		);
		expect(take(new Rng(hashSeed("a")), 50)).not.toEqual(
			take(new Rng(hashSeed("b")), 50),
		);
		expect(hashSeed("a", 1)).not.toBe(hashSeed("a", 2));
		expect(hashSeed("a", 1)).toBe(hashSeed("a", 1));
	});

	it("draws numbers in [0, 1) that are spread out", () => {
		const draws = take(new Rng(hashSeed("spread")), 20_000);
		expect(draws.every((n) => n >= 0 && n < 1)).toBe(true);
		const mean = draws.reduce((a, b) => a + b, 0) / draws.length;
		expect(mean).toBeGreaterThan(0.48);
		expect(mean).toBeLessThan(0.52);
		expect(new Set(draws).size).toBeGreaterThan(19_000);
	});

	it("makes integers that include both ends of the range", () => {
		const rng = new Rng(hashSeed("int"));
		const seen = new Set<number>();
		for (let i = 0; i < 2_000; i++) seen.add(rng.int(3, 7));
		expect([...seen].sort()).toEqual([3, 4, 5, 6, 7]);
	});

	it("picks by weight", () => {
		const rng = new Rng(hashSeed("weights"));
		const counts = { a: 0, b: 0 };
		for (let i = 0; i < 10_000; i++) {
			counts[
				rng.weighted([
					["a", 9],
					["b", 1],
				] as const)
			]++;
		}
		expect(counts.a).toBeGreaterThan(8_700);
		expect(counts.b).toBeGreaterThan(700);
	});

	it("counts around a mean, for a small mean and a large one", () => {
		const rng = new Rng(hashSeed("count"));
		for (const mean of [0.5, 4, 80]) {
			let total = 0;
			for (let i = 0; i < 4_000; i++) total += rng.poisson(mean);
			expect(total / 4_000).toBeGreaterThan(mean * 0.93);
			expect(total / 4_000).toBeLessThan(mean * 1.07);
		}
		expect(new Rng(1).poisson(0)).toBe(0);
	});

	it("makes bytes and ids from the same stream, so they repeat too", () => {
		const a = new Rng(hashSeed("ids"));
		const b = new Rng(hashSeed("ids"));
		expect(a.bytes(16)).toEqual(b.bytes(16));
		expect(a.bytes(16)).toHaveLength(16);
		const id = a.uuid();
		expect(b.bytes(16)).toHaveLength(16);
		expect(b.uuid()).toBe(id);
		expect(id).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	it("forks streams that repeat, differ from each other and leave the parent alone", () => {
		const parent = new Rng(hashSeed("parent"));
		const before = take(new Rng(hashSeed("parent")), 5);
		take(parent, 3);
		const x1 = take(parent.fork("x"), 5);
		const x2 = take(parent.fork("x"), 5);
		const y = take(parent.fork("y"), 5);
		expect(x1).toEqual(x2);
		expect(x1).not.toEqual(y);
		expect(take(parent, 2)).toEqual(before.slice(3, 5));
	});

	it("keeps thousands of long streams apart, so no id is made twice", () => {
		// A generator with a 32 bit state puts every seed on one cycle, and
		// streams of this length then overlap and repeat ids.
		const root = new Rng(hashSeed("many"));
		const ids = new Set<string>();
		let total = 0;
		for (let stream = 0; stream < 3_000; stream++) {
			const rng = root.fork(`stream:${stream}`);
			for (let i = 0; i < 40; i++) {
				ids.add(rng.uuid());
				total++;
				for (let k = 0; k < 400; k++) rng.next();
			}
		}
		expect(ids.size).toBe(total);
		// The length and the number of the streams are what the test is about:
		// 120,000 ids and 48 million draws, about 0.8 seconds alone. Smaller
		// streams would not reach the overlap that a short state causes.
	}, 60_000);
});
