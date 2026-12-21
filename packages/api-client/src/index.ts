import createClient from "openapi-fetch";
import type { components, paths } from "./schema.js";

export {
	type DailyCurrency,
	type DailySalesReport,
	dailyRows,
} from "./daily-sales.js";
export type { components, operations, paths } from "./schema.js";

type LiveCountries = NonNullable<
	components["schemas"]["LiveAnswer"]["countries"]
>;
/** Both readers distinguish a quiet site from an absent or malformed breakdown. */
export function validLiveCountries(
	rows: unknown,
	visitors: number,
): rows is LiveCountries {
	if (!Array.isArray(rows) || !Number.isSafeInteger(visitors) || visitors < 0)
		return false;
	const seen = new Set<string | null>();
	let total = 0;
	for (const row of rows) {
		if (!row || typeof row !== "object") return false;
		const { country, visitors: count, recent } = row;
		if (
			(country !== null &&
				(typeof country !== "string" ||
					!/^[A-Z]{2}$/.test(country) ||
					country === "ZZ")) ||
			seen.has(country) ||
			!Number.isSafeInteger(count) ||
			count <= 0 ||
			!Number.isSafeInteger(recent) ||
			recent < 0 ||
			recent > count
		)
			return false;
		seen.add(country);
		total += count;
	}
	return total === visitors;
}

export type ApiClientOptions = {
	/** The address of the API, or an empty string for the page's own origin. */
	baseUrl: string;
	/** The value of a Cookie header to send. */
	cookie?: string;
	/**
	 * The CSRF token of the session the cookie names (#47), sent as
	 * `x-csrf-token`. A write made with the session's cookie needs it, and so
	 * do the query routes, which are POST requests. These two are the only
	 * headers this adds.
	 */
	csrfToken?: string;
	/** Replaces the global fetch. Tests use it. */
	fetch?: (request: Request) => Promise<Response>;
	/** Stops a request that takes too long. */
	signal?: AbortSignal;
};

/**
 * A client for the routes in the OpenAPI document and for no others. A path
 * that is not in the document is a type error. The dashboard and the CLI both
 * call the API through this.
 */
export function createApiClient(options: ApiClientOptions) {
	return createClient<paths>({
		baseUrl: options.baseUrl,
		cache: "no-store",
		...(options.fetch ? { fetch: options.fetch } : {}),
		...(options.signal ? { signal: options.signal } : {}),
		...(options.cookie || options.csrfToken
			? {
					headers: {
						...(options.cookie ? { cookie: options.cookie } : {}),
						...(options.csrfToken ? { "x-csrf-token": options.csrfToken } : {}),
					},
				}
			: {}),
	});
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Fixed labels for payment checks, shared by the CLI and the Revenue page. */
const paymentIssueLabels: Record<
	components["schemas"]["PaymentIssue"],
	string
> = {
	payment_missing: "Payment missing",
	currency_mismatch: "Currency differs from payment",
	refunds_exceed_payment: "Refunds exceed payment",
	disputes_exceed_payment: "Disputes exceed payment",
	reversal_without_original: "Reversal has no matching movement",
	reversal_exceeds_original: "Reversal exceeds original amount",
	attribution_mismatch: "Attribution differs from payment",
};
export function paymentIssueLabel(
	issue: components["schemas"]["PaymentIssue"],
): string {
	return Object.hasOwn(paymentIssueLabels, issue)
		? paymentIssueLabels[issue]
		: "Unknown payment issue";
}
