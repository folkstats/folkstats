import { z } from "@hono/zod-openapi";
import { isoMinorUnits } from "../stripe/money.js";

export const minorUnitDigitsSchema = z
	.number()
	.int()
	.min(0)
	.max(4)
	.describe(
		"Decimal places to show for this currency. Divide a minor amount by 10 raised to this power for major units. Uses ISO 4217, with zero for whole units and two for unknown codes.",
	);

/** Amounts with no ISO minor unit are stored in whole units. */
export const minorUnitDigits = (currency: string) =>
	isoMinorUnits(currency) ?? 0;
