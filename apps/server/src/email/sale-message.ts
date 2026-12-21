import {
	cleanUrl,
	excludedPathsSchema,
	privacyHistoryLabelAllowed,
	privacyPathAllowed,
} from "@folkstats/core";
import { minorUnitDigits } from "../query/currency.js";
import { isChannel } from "../sources/channels.js";
import type { SaleContext } from "../store/event-store.js";

export interface Sale {
	id: string;
	site_id: string;
	occurred_at: Date;
	livemode: boolean;
	amount_minor: string;
	currency: string;
	product_ref: string | null;
	attribution_state: string | null;
	first_channel: string | null;
	last_channel: string | null;
	first_landing_page: string | null;
}
const unavailable = "unavailable";
function source(host: string | null | undefined, channel: string | null) {
	// Even a referral's source can be arbitrary UTM text. Use only a
	// matching session's referrer host, never a campaign-derived label.
	if (
		channel === "referral" &&
		host &&
		host.length <= 120 &&
		privacyHistoryLabelAllowed("source", host) &&
		/^(?:[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?\.)+[a-z]{2,20}$/.test(host) &&
		!/\d{6}/.test(host)
	)
		return host;
	return isChannel(channel) ? channel : unavailable;
}
function landing(value: string | null, exclusions: unknown) {
	const excludedPaths = excludedPathsSchema.safeParse(exclusions).data;
	const path = value?.split(/[?#]/, 1)[0];
	if (
		!path ||
		!excludedPaths ||
		!privacyPathAllowed(path) ||
		cleanUrl(`https://site.invalid${path}`, { excludedPaths })?.excluded !==
			false ||
		path.length > 120 ||
		!/^\/(?:[a-zA-Z0-9_-]{1,30}\/)*[a-zA-Z0-9_-]{0,30}$/.test(path) ||
		/\d{6}/.test(path)
	)
		return unavailable;
	return path;
}
function amount(minor: string, currency: string) {
	const places = minorUnitDigits(currency);
	const digits = minor.padStart(places + 1, "0");
	return (
		(places ? `${digits.slice(0, -places)}.${digits.slice(-places)}` : digits) +
		" " +
		currency
	);
}
export function saleMessage(
	row: Sale,
	visit: SaleContext | null,
	exclusions: unknown,
	link?: string,
) {
	const product = row.product_ref;
	const text = [
		`Amount ${amount(row.amount_minor, row.currency)}`,
		"Product " +
			(product && /^[a-zA-Z0-9_-]{1,60}$/.test(product)
				? product
				: unavailable),
	];
	if (row.attribution_state === "attributed") {
		text.push(
			`First touch ${source(visit?.firstReferrer, row.first_channel)}`,
			`Last touch ${source(visit?.lastReferrer, row.last_channel)}`,
			`Landing page ${landing(row.first_landing_page, exclusions)}`,
		);
	} else text.push("source not known yet");
	if (visit?.startedAt) {
		text.push(
			"Time to purchase " +
				Math.floor((+row.occurred_at - +visit.startedAt) / 1000) +
				" seconds",
			`Sessions ${visit.sessions}`,
		);
	}
	if (link) text.push(`Timeline ${link}`);
	return {
		subject: row.livemode ? "Payment" : "Test payment",
		text: text.join("\n"),
	};
}
