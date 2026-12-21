// Match the single-host form of the server's hostname rule. URL performs
// the browser's IDNA conversion locally. No lookup is made.
export function siteDefaults(input: string) {
	const domain = input.trim().replace(/\.$/, "");
	if (input.length > 400 || !domain || /[\s\p{Cc}:/\\?#@*[\]%]/u.test(domain))
		return null;
	let hostname: string;
	try {
		hostname = new URL(`//${domain}`, window.location.origin).hostname;
	} catch {
		return null;
	}
	const labels = hostname.split(".");
	if (
		hostname.length > 253 ||
		/^\d+$/.test(labels.at(-1) ?? "") ||
		labels.some(
			(label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
		)
	)
		return null;
	return {
		hostname,
		name: hostname.slice(0, 100),
		slug: hostname.replace(/[.-]+/g, "-").slice(0, 63).replace(/-$/, ""),
	};
}
