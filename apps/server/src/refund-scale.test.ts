import { describe, expect, it } from "vitest";
import {
	holdReason,
	type RefundFigures,
	refundOrder,
	type ScaledType,
	scaleKey,
	scaleRefunds,
} from "./refund-scale.js";

/**
 * Option B of D2 (#265). A refund is scaled by its payment's ratio of the
 * amount without tax to the total with tax, in whole minor units, so that
 * the refunds of one payment sum exactly and the rows never depend on the
 * order of delivery. See "D2, the tax of a refund" in
 * `docs/architecture.md`.
 */

const at = (seconds: number) => new Date(seconds * 1000);

const refund = (
	id: string,
	amountWithTaxMinor: number,
	created = 1_765_000_000,
): RefundFigures => ({
	providerObjectId: id,
	occurredAt: at(created),
	amountWithTaxMinor,
});

/** A dispute's withdrawn or reinstated amount (#337). */
const dispute = (
	id: string,
	type: "dispute" | "dispute_reversed",
	amountWithTaxMinor: number,
	created = 1_765_000_000,
): RefundFigures => ({
	providerObjectId: id,
	type,
	occurredAt: at(created),
	amountWithTaxMinor,
});

it("rounds a reversed refund beside its own debit even when a dispute shares its id and time (#338)", () => {
	const debit = refund("same", 1400);
	const earlier = refund("first", 1000);
	const rows: RefundFigures[] = [
		{ ...debit, type: "refund_reversed" },
		dispute("same", "dispute", 1),
		debit,
		earlier,
	];
	const result = scaleRefunds(
		{ amountMinor: 2000, amountWithTaxMinor: 2400 },
		rows,
	);
	expect(of(result, "same", "refund_reversed")).toEqual({
		amountMinor: 1167,
		estimated: true,
	});
	expect(of(result, "same")).toEqual(of(result, "same", "refund_reversed"));
	expect(of(result, "same", "dispute")?.amountMinor).toBe(1);
});

/** The scaled amounts by refund id, in id order, for a readable assertion. */
const amounts = (scaled: ReturnType<typeof scaleRefunds>) =>
	Object.fromEntries(
		[...scaled.entries()]
			.sort(([a], [b]) => (a < b ? -1 : 1))
			.map(([id, row]) => [id.replace(/^refund /, ""), row.amountMinor]),
	);

/** The scaled amount of one refund. */
const of = (
	scaled: ReturnType<typeof scaleRefunds>,
	id: string,
	type: ScaledType = "refund",
) => scaled.get(scaleKey({ providerObjectId: id, type }));

/** Every order of a list, for lists of up to six. */
function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((item, i) =>
		permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
			item,
			...rest,
		]),
	);
}

/** A generator that the seed decides, so a failure can be run again. */
function rng(seed: number) {
	let state = seed >>> 0;
	return (below: number) => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state % below;
	};
}

describe("scaling refunds by their payment's ratio (#265, D2 option B)", () => {
	it("gives two partial refunds that add up to the whole payment exactly its amount without tax", () => {
		// 2400 with 400 of tax, refunded as 1000 and then 1400.
		const payment = { amountMinor: 2000, amountWithTaxMinor: 2400 };
		const scaled = scaleRefunds(payment, [
			refund("re_a", 1000, 100),
			refund("re_b", 1400, 200),
		]);
		const rows = [...scaled.values()];
		expect(rows.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(2000);
		expect(amounts(scaled)).toEqual({ re_a: 833, re_b: 1167 });
		// Each is a partial refund of a payment with tax, so each is estimated.
		expect(rows.every((row) => row.estimated)).toBe(true);
	});

	it("sums to the payment's amount for three parts that do not divide evenly", () => {
		const payment = { amountMinor: 1000, amountWithTaxMinor: 1190 };
		const scaled = scaleRefunds(payment, [
			refund("re_1", 397, 1),
			refund("re_2", 397, 2),
			refund("re_3", 396, 3),
		]);
		const sum = [...scaled.values()].reduce((s, r) => s + r.amountMinor, 0);
		expect(sum).toBe(1000);
	});

	it("makes a full refund exact", () => {
		const scaled = scaleRefunds(
			{ amountMinor: 2000, amountWithTaxMinor: 2400 },
			[refund("re_full", 2400)],
		);
		expect(of(scaled, "re_full")).toEqual({
			amountMinor: 2000,
			estimated: false,
		});
	});

	it("keeps every refund of a payment with no tax at its own amount, and exact", () => {
		const scaled = scaleRefunds(
			{ amountMinor: 5000, amountWithTaxMinor: 5000 },
			[refund("re_a", 1234, 1), refund("re_b", 7, 2)],
		);
		expect(of(scaled, "re_a")).toEqual({ amountMinor: 1234, estimated: false });
		expect(of(scaled, "re_b")).toEqual({ amountMinor: 7, estimated: false });
	});

	it("gives zero, exactly, for a refund of a payment whose amount without tax is zero", () => {
		const scaled = scaleRefunds({ amountMinor: 0, amountWithTaxMinor: 300 }, [
			refund("re_a", 300),
		]);
		expect(of(scaled, "re_a")).toEqual({ amountMinor: 0, estimated: false });
	});

	it("scales a refund over what is left by the same rule, and marks it estimated", () => {
		const scaled = scaleRefunds(
			{ amountMinor: 1000, amountWithTaxMinor: 1200 },
			[refund("re_a", 1200, 1), refund("re_b", 1200, 2)],
		);
		expect(of(scaled, "re_a")).toEqual({ amountMinor: 1000, estimated: false });
		expect(of(scaled, "re_b")).toEqual({ amountMinor: 1000, estimated: true });
	});

	it("orders refunds by their own time and then by id, never by the order given", () => {
		const one = refund("re_b", 10, 5);
		const two = refund("re_a", 10, 5);
		const three = refund("re_c", 10, 4);
		expect(
			[one, two, three].sort(refundOrder).map((r) => r.providerObjectId),
		).toEqual(["re_c", "re_a", "re_b"]);
	});

	it("compares ids byte by byte, so capitals sort before lower case", () => {
		const sorted = [refund("re_a", 1, 1), refund("re_B", 1, 1)].sort(
			refundOrder,
		);
		expect(sorted.map((r) => r.providerObjectId)).toEqual(["re_B", "re_a"]);
	});

	it("gives the same rows for every order of the same refunds, whatever the figures", () => {
		const next = rng(265);
		for (let round = 0; round < 60; round++) {
			const g = 1 + next(100_000);
			const n = next(g + 1);
			const count = 1 + next(5);
			// Shares of g, which sometimes add up to all of it.
			const whole = next(2) === 0;
			const left = whole ? g : next(g + 1);
			const cuts = Array.from({ length: count - 1 }, () => next(left + 1)).sort(
				(a, b) => a - b,
			);
			const edges = [0, ...cuts, left];
			const refunds = edges.slice(1).map((edge, i) =>
				// Times collide on purpose, so the id decides between them.
				refund(`re_${round}_${i}`, edge - (edges[i] ?? 0), 1 + next(3)),
			);
			const payment = { amountMinor: n, amountWithTaxMinor: g };
			const expected = amounts(scaleRefunds(payment, refunds));
			for (const order of permutations(refunds)) {
				expect(amounts(scaleRefunds(payment, order))).toEqual(expected);
			}
			const sum = Object.values(expected).reduce((s, v) => s + v, 0);
			// The sum is the scaled running total, and exactly n for the whole.
			expect(sum).toBe(Math.floor((left * n) / g));
			if (whole) expect(sum).toBe(n);
			for (const value of Object.values(expected)) {
				expect(Number.isSafeInteger(value) && value >= 0).toBe(true);
			}
		}
	});

	it("works in whole numbers at the largest amounts, where a float would round", () => {
		const max = Number.MAX_SAFE_INTEGER;
		const scaled = scaleRefunds(
			{ amountMinor: max - 1, amountWithTaxMinor: max },
			[refund("re_a", max - 2, 1), refund("re_b", 2, 2)],
		);
		const sum = [...scaled.values()].reduce((s, r) => s + r.amountMinor, 0);
		expect(sum).toBe(max - 1);
	});
});

describe("disputes and their reinstatements in the same total (#337)", () => {
	/** The signed sum of a payment's rows, money taken back less money returned. */
	const net = (
		scaled: ReturnType<typeof scaleRefunds>,
		rows: readonly RefundFigures[],
	) =>
		[...new Set(rows.map((row) => scaleKey(row)))].reduce((sum, key) => {
			const amount = scaled.get(key)?.amountMinor ?? 0;
			return key.startsWith("dispute_reversed ") ? sum - amount : sum + amount;
		}, 0);

	/** The floor of `a * n / g` in whole numbers, below zero too. */
	const floorScaled = (a: number, n: number, g: number) => {
		const top = BigInt(a) * BigInt(n);
		const q = top / BigInt(g);
		return Number(top % BigInt(g) !== 0n && top < 0n ? q - 1n : q);
	};

	it("gives a dispute whose funds are reinstated a net of exactly zero, where a total that only adds would leave one unit", () => {
		// 1000 with tax and 833 without. A refund of 1 first puts the dispute
		// where the rounding of the two halves differs (premise 1 on #337).
		const payment = { amountMinor: 833, amountWithTaxMinor: 1000 };
		const rows = [
			refund("re_1", 1, 1),
			dispute("du_1", "dispute", 500, 2),
			dispute("du_1", "dispute_reversed", 500, 2),
		];
		const scaled = scaleRefunds(payment, rows);
		expect(of(scaled, "du_1", "dispute")?.amountMinor).toBe(417);
		expect(of(scaled, "du_1", "dispute_reversed")?.amountMinor).toBe(417);
		expect(net(scaled, rows)).toBe(0);
	});

	it("makes a full dispute exact, its full reinstatement exact, and a full refund after it exact", () => {
		const payment = { amountMinor: 2000, amountWithTaxMinor: 2400 };
		const scaled = scaleRefunds(payment, [
			dispute("du_1", "dispute", 2400, 1),
			dispute("du_1", "dispute_reversed", 2400, 1),
			refund("re_1", 2400, 2),
		]);
		expect(of(scaled, "du_1", "dispute")).toEqual({
			amountMinor: 2000,
			estimated: false,
		});
		expect(of(scaled, "du_1", "dispute_reversed")).toEqual({
			amountMinor: 2000,
			estimated: false,
		});
		expect(of(scaled, "re_1")).toEqual({ amountMinor: 2000, estimated: false });
	});

	it("nets a payment partly refunded and disputed for the rest to exactly its amount without tax", () => {
		const payment = { amountMinor: 1000, amountWithTaxMinor: 1190 };
		const rows = [refund("re_1", 397, 1), dispute("du_1", "dispute", 793, 2)];
		const scaled = scaleRefunds(payment, rows);
		expect(net(scaled, rows)).toBe(1000);
		expect(of(scaled, "du_1", "dispute")?.estimated).toBe(true);
	});

	it("scales a dispute for more than the payment by the same rule, uncapped and estimated", () => {
		const payment = { amountMinor: 2000, amountWithTaxMinor: 2400 };
		const scaled = scaleRefunds(payment, [dispute("du_1", "dispute", 2600)]);
		expect(of(scaled, "du_1", "dispute")).toEqual({
			amountMinor: 2166,
			estimated: true,
		});
	});

	it("stores a reinstatement that differs from the withdrawn amount as sent, scaled at its dispute's place", () => {
		const payment = { amountMinor: 2000, amountWithTaxMinor: 2400 };
		const rows = [
			dispute("du_1", "dispute", 2400, 1),
			dispute("du_1", "dispute_reversed", 1200, 1),
		];
		const scaled = scaleRefunds(payment, rows);
		expect(of(scaled, "du_1", "dispute")).toEqual({
			amountMinor: 2000,
			estimated: false,
		});
		expect(of(scaled, "du_1", "dispute_reversed")).toEqual({
			amountMinor: 1000,
			estimated: true,
		});
		expect(net(scaled, rows)).toBe(1000);
	});

	it("never makes a reinstatement negative when its dispute is not stored yet", () => {
		const payment = { amountMinor: 833, amountWithTaxMinor: 1000 };
		const scaled = scaleRefunds(payment, [
			dispute("du_1", "dispute_reversed", 7, 1),
		]);
		expect(of(scaled, "du_1", "dispute_reversed")).toEqual({
			amountMinor: 6,
			estimated: true,
		});
	});

	it("keeps an intervening refund unchanged when a dispute is reversed months later", () => {
		const rows = [
			dispute("du_month", "dispute", 1400, 1),
			refund("re_middle", 1000, 2),
			dispute("du_month", "dispute_reversed", 1400, 3),
		];
		for (const order of permutations(rows)) {
			const scaled = scaleRefunds(
				{ amountMinor: 2000, amountWithTaxMinor: 2400 },
				order,
			);
			expect(of(scaled, "du_month", "dispute")?.amountMinor).toBe(1166);
			expect(of(scaled, "du_month", "dispute_reversed")?.amountMinor).toBe(
				1166,
			);
			expect(of(scaled, "re_middle")?.amountMinor).toBe(833);
		}
	});

	it("puts a reinstatement right after its own dispute, whatever the order given", () => {
		const sorted = [
			dispute("du_1", "dispute_reversed", 1, 5),
			refund("du_1", 1, 5),
			dispute("du_1", "dispute", 1, 5),
		].sort(refundOrder);
		expect(sorted.map((row) => row.type ?? "refund")).toEqual([
			"refund",
			"dispute",
			"dispute_reversed",
		]);
	});

	it("gives the same rows for every order of a random set of refunds, disputes and reinstatements, whose net is the scaled net exactly and no row below zero", () => {
		const next = rng(337);
		for (let round = 0; round < 400; round++) {
			const g = 1 + next(100_000);
			const n = next(g + 1);
			const rows: RefundFigures[] = [];
			const count = 1 + next(4);
			for (let i = 0; i < count; i++) {
				// Times collide on purpose, so the id and the type decide.
				const created = 1 + next(3);
				const kind = next(3);
				if (kind === 0) {
					rows.push(refund(`re_${round}_${i}`, next(g + 1), created));
					continue;
				}
				const id = `du_${round}_${i}`;
				// Above, at or below the payment, as a dispute may be.
				const withdrawn = next(2 * g + 1);
				const shape = next(4);
				if (shape !== 3) rows.push(dispute(id, "dispute", withdrawn, created));
				if (shape === 0 || shape === 3) {
					rows.push(dispute(id, "dispute_reversed", withdrawn, created));
				} else if (shape === 1) {
					rows.push(dispute(id, "dispute_reversed", next(2 * g + 1), created));
				}
			}
			const payment = { amountMinor: n, amountWithTaxMinor: g };
			const expected = scaleRefunds(payment, rows);
			const flat = (scaled: typeof expected) =>
				JSON.stringify(
					[...scaled.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
				);
			// Every order of a small set, and shuffles of a larger one, with
			// duplicates, give the same rows.
			const orders =
				rows.length <= 5
					? permutations(rows)
					: Array.from({ length: 60 }, () => {
							const out = [...rows, ...rows];
							for (let i = out.length - 1; i > 0; i--) {
								const j = next(i + 1);
								[out[i], out[j]] = [
									out[j] as RefundFigures,
									out[i] as RefundFigures,
								];
							}
							return out;
						});
			for (const order of orders) {
				expect(flat(scaleRefunds(payment, [...order, ...order]))).toBe(
					flat(expected),
				);
			}
			for (const row of expected.values()) {
				expect(
					Number.isSafeInteger(row.amountMinor) && row.amountMinor >= 0,
				).toBe(true);
			}
			// The net is the scaled net amount with tax, in whole units.
			const signed = rows.reduce(
				(sum, row) =>
					row.type === "dispute_reversed"
						? sum - row.amountWithTaxMinor
						: sum + row.amountWithTaxMinor,
				0,
			);
			expect(net(expected, rows)).toBe(floorScaled(signed, n, g));
			// A dispute reinstated in full nets to zero exactly.
			for (const row of rows) {
				if (row.type !== "dispute") continue;
				const back = rows.find(
					(other) =>
						other.type === "dispute_reversed" &&
						other.providerObjectId === row.providerObjectId,
				);
				if (back?.amountWithTaxMinor !== row.amountWithTaxMinor) continue;
				expect(of(expected, row.providerObjectId, "dispute_reversed")).toEqual(
					of(expected, row.providerObjectId, "dispute"),
				);
			}
		}
		expect.hasAssertions();
	});

	it("works in whole numbers at the largest amounts, a reinstatement included", () => {
		const max = Number.MAX_SAFE_INTEGER;
		const rows = [
			refund("re_a", max - 2, 1),
			dispute("du_a", "dispute", max, 2),
			dispute("du_a", "dispute_reversed", max, 2),
		];
		const scaled = scaleRefunds(
			{ amountMinor: max - 1, amountWithTaxMinor: max },
			rows,
		);
		expect(of(scaled, "du_a", "dispute")?.amountMinor).toBe(
			of(scaled, "du_a", "dispute_reversed")?.amountMinor,
		);
		expect(net(scaled, rows)).toBe(floorScaled(max - 2, max - 1, max));
	});
});

describe("when a refund waits for its payment (#265)", () => {
	const figures = {
		amountMinor: 2000,
		amountWithTaxMinor: 2400,
		currency: "EUR",
	};

	it("holds a refund whose payment is not stored", () => {
		expect(holdReason(null, { amountWithTaxMinor: 100, currency: "EUR" })).toBe(
			"no_payment",
		);
	});

	it("holds a refund whose payment has no total with tax", () => {
		expect(
			holdReason(
				{ ...figures, amountWithTaxMinor: null },
				{ amountWithTaxMinor: 100, currency: "EUR" },
			),
		).toBe("no_figures");
	});

	it("holds a refund in another currency than its payment's, and never converts it", () => {
		expect(
			holdReason(figures, { amountWithTaxMinor: 100, currency: "USD" }),
		).toBe("currency_differs");
	});

	it("holds a refund above zero of a payment of zero, which cannot be scaled", () => {
		const zero = { amountMinor: 0, amountWithTaxMinor: 0, currency: "EUR" };
		expect(holdReason(zero, { amountWithTaxMinor: 1, currency: "EUR" })).toBe(
			"no_figures",
		);
		expect(holdReason(zero, { amountWithTaxMinor: 0, currency: "EUR" })).toBe(
			null,
		);
	});

	it("releases a refund whose payment's figures are known", () => {
		expect(
			holdReason(figures, { amountWithTaxMinor: 100, currency: "EUR" }),
		).toBe(null);
	});
});
