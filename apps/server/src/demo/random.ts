/**
 * The seeded random source of the demo data generator (#19). One seed gives
 * one stream, so one dataset. Nothing here reads the clock or the system's
 * random number sources, and a test checks the generator's source for the
 * names of both.
 *
 * It is not secure and does not need to be. Ids made from it are demo values
 * and secrets of nothing.
 */

/** A 32 bit number from text and numbers, the same on every machine. */
export function hashSeed(...parts: (string | number)[]): number {
	// FNV-1a over the UTF-16 code units, then a final mix so near inputs spread.
	let h = 0x811c9dc5;
	for (const part of parts) {
		const text = `${typeof part}:${String(part)};`;
		for (let i = 0; i < text.length; i++) {
			h ^= text.charCodeAt(i);
			h = Math.imul(h, 0x01000193);
		}
	}
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	h ^= h >>> 16;
	return h >>> 0;
}

/** The four words of a stream's state. */
type Words = readonly [number, number, number, number];

/**
 * A stream from sfc32, a small generator with a 128 bit state. The state is
 * what keeps streams apart. A generator with a 32 bit state has one cycle
 * that every seed lies on, so two streams can run over the same stretch of
 * it and make the same ids. Here a seed, and every stream forked from it, has
 * a state of its own, drawn from 128 bits.
 */
export class Rng {
	private a: number;
	private b: number;
	private c: number;
	private d: number;
	private readonly origin: Words;

	/** A stream from one number, or from the four words of a state. */
	constructor(seed: number | Words) {
		this.origin =
			typeof seed === "number"
				? (([0, 1, 2, 3] as const).map((salt) =>
						hashSeed(seed, salt),
					) as unknown as Words)
				: seed;
		[this.a, this.b, this.c, this.d] = this.origin;
		this.warmUp();
	}

	/** A stream from any text and numbers, with a state of its own. */
	static from(...parts: (string | number)[]): Rng {
		return new Rng(
			([0, 1, 2, 3] as const).map((salt) =>
				hashSeed(...parts, salt),
			) as unknown as Words,
		);
	}

	private warmUp(): void {
		for (let i = 0; i < 15; i++) this.u32();
	}

	/** The next 32 bits. */
	u32(): number {
		this.d = (this.d + 1) | 0;
		const t = (((this.a + this.b) | 0) + this.d) | 0;
		this.a = this.b ^ (this.b >>> 9);
		this.b = (this.c + (this.c << 3)) | 0;
		this.c = (this.c << 21) | (this.c >>> 11);
		this.c = (this.c + t) | 0;
		return t >>> 0;
	}

	/** A number in [0, 1). */
	next(): number {
		return this.u32() / 4294967296;
	}

	/** A whole number from `min` to `max`, both included. */
	int(min: number, max: number): number {
		return min + Math.floor(this.next() * (max - min + 1));
	}

	chance(probability: number): boolean {
		return this.next() < probability;
	}

	pick<T>(items: readonly T[]): T {
		return items[Math.floor(this.next() * items.length)] as T;
	}

	/** One item, chosen with the weight given beside it. */
	weighted<T>(items: readonly (readonly [T, number])[]): T {
		let total = 0;
		for (const [, weight] of items) total += weight;
		let at = this.next() * total;
		for (const [item, weight] of items) {
			at -= weight;
			if (at < 0) return item;
		}
		return (items[items.length - 1] as readonly [T, number])[0];
	}

	/** A count around `mean`. Exact Poisson for a small mean, a rounded normal for a large one. */
	poisson(mean: number): number {
		if (mean <= 0) return 0;
		if (mean < 30) {
			const limit = Math.exp(-mean);
			let count = 0;
			let product = this.next();
			while (product > limit) {
				count++;
				product *= this.next();
			}
			return count;
		}
		const u = 1 - this.next();
		const v = this.next();
		const normal = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
		return Math.max(0, Math.round(mean + Math.sqrt(mean) * normal));
	}

	bytes(count: number): Buffer {
		const out = Buffer.alloc(count);
		for (let i = 0; i < count; i += 4) {
			const word = this.u32();
			for (let k = 0; k < 4 && i + k < count; k++) {
				out[i + k] = (word >>> (8 * k)) & 0xff;
			}
		}
		return out;
	}

	/** A version 4 shaped id. */
	uuid(): string {
		const b = this.bytes(16);
		b[6] = ((b[6] as number) & 0x0f) | 0x40;
		b[8] = ((b[8] as number) & 0x3f) | 0x80;
		const hex = b.toString("hex");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	}

	/**
	 * A new stream that depends on this stream's seed and the label, and not on
	 * how much of this stream has been used. Forking does not advance this one.
	 */
	fork(label: string | number): Rng {
		return Rng.from(...this.origin, label);
	}
}
