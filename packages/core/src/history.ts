import { looksLikeSecret } from "./config.js";

export type HistoryLabel =
	| "page"
	| "destination"
	| "source"
	| "campaign"
	| "country"
	| "device"
	| "goal";

function page(path: string) {
	return (
		path.startsWith("/") &&
		!path.includes("//") &&
		path
			.split("/")
			.every(
				(segment) =>
					segment !== "." &&
					segment !== ".." &&
					/^[a-zA-Z0-9._~-]*$/.test(segment),
			)
	);
}

/** Only public labels of a report. A rejected row leaves a gap. Never
 * truncate or silently merge two source labels. This cannot tell if an
 * ordinary word is a person's name or an application's private reference. */
export function isHistoryLabel(kind: HistoryLabel, value: string): boolean {
	if (
		!value ||
		value.length > 256 ||
		value.trim() !== value ||
		looksLikeSecret(value) ||
		/(?:\d[ ().-]*){8}\d/.test(value) ||
		/[0-9a-f]{16}|[0-9]{8}|[a-z0-9_-]{24}|(?:\d{1,3}\.){3}\d{1,3}/i.test(value)
	)
		return false;
	if (kind === "page") return page(value);
	if (kind === "destination") {
		const at = value.indexOf("/");
		if (at < 1 || !page(value.slice(at))) return false;
		const host = value.slice(0, at);
		return (
			host.length <= 253 &&
			host.includes(".") &&
			/[a-z]$/.test(host) &&
			host
				.split(".")
				.every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
		);
	}
	if (kind === "country") return value === "(none)" || /^[A-Z]{2}$/.test(value);
	return (
		value.length <= 128 &&
		!value.includes("//") &&
		/^[a-zA-Z0-9() ._/-]+$/.test(value)
	);
}
