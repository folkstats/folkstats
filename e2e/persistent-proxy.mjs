// Loopback publisher shared by the timeline and consent exercises.
export async function publisher(page, stack, site) {
	const origin = `https://${site.hostnames[0]}`;
	const name = `__Host-mm_${site.site_key}`;
	const cookie = async () =>
		(await page.context().cookies()).find((c) => c.name === name);
	await page.route(`${origin}/**`, async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		if (url.pathname === "/")
			return route.fulfill({
				contentType: "text/html",
				body: `<script src="/script.js" data-persistent data-site="${site.site_key}" data-require-consent></script>`,
			});
		if (url.pathname === "/script.js")
			return route.fulfill({
				contentType: "text/javascript",
				body: await (await fetch(`${stack.origin}/script.js`)).text(),
			});
		if (url.pathname !== "/api/event") return route.fulfill({ status: 404 });
		const headers = await req.allHeaders();
		const value = headers.cookie
			?.split("; ")
			.find((part) => part.startsWith(`${name}=`));
		const upstream = await fetch(stack.origin + url.pathname + url.search, {
			method: req.method(),
			headers: {
				origin,
				"sec-fetch-site": "same-origin",
				"user-agent": "Example/1",
				"content-type": "text/plain",
				...(value && { cookie: value }),
			},
			body: req.postData(),
			redirect: "error",
		});
		const set = upstream.headers.get("set-cookie");
		return route.fulfill({
			status: upstream.status,
			body: await upstream.text(),
			headers: set?.startsWith(`${name}=`) ? { "set-cookie": set } : {},
		});
	});
	return cookie;
}
