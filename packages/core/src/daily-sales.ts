import { z } from "zod";
import { currencySchema, timeZoneSchema } from "./site.js";

// At most 366 days can contribute to one currency. Even a full year
// of the maximum amounts stays an exact JS integer.
const count = z.int().min(0).max(99_999_999);
const amount = z.int().min(0).max(9_999_999_999_999);
export const dailySalesSchema = z
	.strictObject({
		day: z.iso.date().regex(/^20\d\d-|^2100-/),
		time_zone: timeZoneSchema,
		currency: currencySchema,
		revision: z.int().min(1).max(2_147_483_647),
		sales: count,
		refunds: count,
		gross_minor: amount,
		refunded_minor: amount,
	})
	.refine(
		(row) =>
			(row.sales > 0 || row.gross_minor === 0) &&
			(row.refunds > 0 || row.refunded_minor === 0),
	);
export type DailySales = z.infer<typeof dailySalesSchema>;

// The wire format is a flat object of literal ASCII labels and decimal
// integers. Counting members before decoding catches duplicate names.
// Do not let JSON.parse round a long fraction into an accepted integer.
export function parseDailySales(text: string): DailySales | null {
	if (text.length > 1024) return null;
	const structure = text.replace(/"[A-Za-z0-9_+/-]+"/g, '""');
	if (!/^[\s{}":,0-9]+$/.test(structure) || structure.split(":").length !== 9)
		return null;
	try {
		const parsed = dailySalesSchema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}
