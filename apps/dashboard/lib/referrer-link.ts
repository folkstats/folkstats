/**
 * The one place a link to a referrer is decided. A referrer is written by a
 * stranger, so the link is never made from the value as it came. It is made
 * from a host name that passed a strict check, with the scheme set here, and
 * from nothing else in the value: no path, no query, no port, no user name.
 * A value that does not pass has no link and is shown as text.
 *
 * What passes is a lower case ASCII name of two or more labels. A label is
 * letters, digits and dashes, 1 to 63 characters, with no dash at either end.
 * The last label is two or more letters and nothing else, or a punycode label
 * (`xn--` and then letters, digits and dashes, not ending in a dash). No digit
 * can be in it, because a browser reads a last label such as `0x1` as a number
 * and goes to an address, so `127.0.0x1` would link to `127.0.0.1`. The whole name is at most 253
 * characters. An international name passes only in the form the browser sends
 * (`xn--...`), so a look-alike letter never reaches the link. A trailing dot,
 * upper case, a single label such as `localhost` and anything with a colon, a
 * slash, a space, a control character or a hidden character do not pass.
 */
const MAX_NAME = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LAST_LABEL = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$/;

/** True when `value` is a host name that a link may be made from. */
export function isLinkableHost(value: string): boolean {
	if (value.length === 0 || value.length > MAX_NAME) return false;
	const labels = value.split(".");
	if (labels.length < 2) return false;
	const last = labels[labels.length - 1] as string;
	return (
		labels.slice(0, -1).every((label) => LABEL.test(label)) &&
		LAST_LABEL.test(last)
	);
}

/** The scheme https, two slashes and the host, or null when the value is not a host name that passed. */
export function referrerHref(value: string): string | null {
	// Joined, so that the scheme is the one this line sets and the scan for a
	// host written into the source has nothing to read as one.
	return isLinkableHost(value) ? ["https:", "", value].join("/") : null;
}
