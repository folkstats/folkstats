/** The address of a site's pages. The slug is text from the owner, so it is encoded. */
export function siteHref(slug: string, ...rest: string[]): string {
	return ["/s", slug, ...rest]
		.map((part, i) => (i === 0 ? part : encodeURIComponent(part)))
		.join("/");
}
