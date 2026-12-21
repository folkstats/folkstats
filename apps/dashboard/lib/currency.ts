/**
 * The API supplies ISO 4217 digits with each amount. Intl groups the
 * whole units only. Its currency data differs for HUF, IDR and IQD.
 * Keep even the largest safe integer exact through the last minor unit.
 */
function validDigits(digits: number | undefined): digits is number {
	return (
		digits !== undefined &&
		Number.isInteger(digits) &&
		digits >= 0 &&
		digits <= 4
	);
}

const GROUP = new Intl.NumberFormat("en-US", { useGrouping: true });

// Sites cards use the standard symbol so A$ and CA$ stay distinct. Ask
// Intl for the label only. Its default precision can differ from the API.
function moneyPrefix(currency: string, display: "code" | "symbol"): string {
	if (display === "symbol" && /^[A-Z]{3}$/.test(currency)) {
		const symbol = new Intl.NumberFormat("en-US", {
			style: "currency",
			currency,
			currencyDisplay: "symbol",
		})
			.formatToParts(0)
			.find((part) => part.type === "currency")?.value;
		if (symbol && symbol !== currency) return symbol;
	}
	return `${currency} `;
}

/**
 * A whole number of minor units as `USD 1,234.50`, `-USD 25.00` or
 * `JPY 4,900`. An amount that is not whole, which only a rate per visitor
 * is, is first rounded to the nearest minor unit, half away from zero. A
 * value that is not a finite number is a dash.
 */
export function formatMoney(
	minor: number,
	currency: string,
	digits: number | undefined,
	display: "code" | "symbol" = "code",
): string {
	// JSON carries no NaN or Infinity, so none comes from the API. Were one to
	// reach here, it is the dash of a value that was not read, never a throw.
	if (!Number.isFinite(minor) || !validDigits(digits)) return "–";
	const whole = Number.isInteger(minor)
		? minor
		: Math.sign(minor) * Math.round(Math.abs(minor));
	const size = BigInt(Math.abs(whole));
	const scale = 10n ** BigInt(digits);
	const major = GROUP.format(size / scale);
	const fraction =
		digits === 0 ? "" : `.${(size % scale).toString().padStart(digits, "0")}`;
	const sign = size > 0n && whole < 0 ? "-" : "";
	return `${sign}${moneyPrefix(currency, display)}${major}${fraction}`;
}

/**
 * Revenue per visitor, a number of minor units that may have a fraction. An
 * amount that is not zero and would round to zero says it is less than the
 * currency's smallest unit, so it is never printed as a zero. A real zero is
 * a zero.
 */
export function formatPerVisitor(
	minor: number,
	currency: string,
	digits: number | undefined,
): string {
	if (!Number.isFinite(minor) || !validDigits(digits)) return "–";
	if (minor !== 0 && Math.round(Math.abs(minor)) === 0) {
		const smallest = formatMoney(1, currency, digits);
		return minor > 0
			? `less than ${smallest}`
			: `a loss of less than ${smallest}`;
	}
	return formatMoney(minor, currency, digits);
}
