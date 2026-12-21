const escapes = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};
const text = (value) =>
	String(value)
		.replace(/[\p{Cc}\p{Cf}]/gu, "�")
		.replace(/[&<>"']/g, (c) => escapes[c]);
const num = (n) => n.toLocaleString("en-US");
function missing(status) {
	return status === "unsupported" ? "Not supported" : "Unavailable";
}
function trend(days) {
	if (!days) return "<p>Daily trend unavailable.</p>";
	const max = Math.max(1, ...days.map((row) => row.views));
	const step = 100 / days.length;
	const bars = days.map(({ views }, index) => {
		const height = (views * 100) / max;
		return `<rect x="${index * step + step * 0.1}" width="${step * 0.8}" y="${100 - height}" height="${height}"/>`;
	});
	return `<svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">${bars.join("")}</svg>
	<div class="dates"><span>${days[0].day}</span><span>${days.at(-1).day}</span></div>
	<details><summary>Daily counts</summary><table><thead><tr><th>Day</th><th>Visitors</th><th>Views</th></tr></thead>
	<tbody>${days.map((row) => `<tr><td>${row.day}</td><td>${num(row.visitors)}</td><td>${num(row.views)}</td></tr>`).join("")}</tbody></table></details>`;
}
function group(title, part, paging = "") {
	const links = title === "Links";
	return `<section><h2>${title}</h2>${
		part.status !== "ok"
			? `<p>${missing(part.status)}</p>`
			: !part.rows.length
				? "<p>No activity</p>"
				: `<table><thead><tr><th>${links ? "Placement" : "Name"}</th>${links ? "<th>Clicks</th><th>Clickers</th>" : "<th>Visitors</th>"}</tr></thead>
	<tbody>${part.rows.map((row) => `<tr><td><bdi>${text(row.label ?? "Unknown")}</bdi></td>${links ? `<td>${num(row.clicks)}</td><td>${num(row.clickers)}</td>` : `<td>${num(row.visitors)}</td>`}</tr>`).join("")}</tbody></table>`
	}
	${paging}
	${part.lookup === "stale" ? "<p>Country database is stale.</p>" : part.lookup === "unconfigured" ? "<p>Country lookup is off.</p>" : ""}</section>`;
}
export function render(page, r, params) {
	const sourcePage = Number(params.get("sources") ?? 1);
	const link = (n) =>
		`<a href="?from=${r.from}&amp;to=${r.to}&amp;sources=${n}">${n > sourcePage ? "Next" : "Previous"} sources</a>`;
	const paging = `<div class="paging">${sourcePage > 1 ? link(sourcePage - 1) : ""}${r.sources.more ? link(sourcePage + 1) : ""}</div>`;
	const cards = [
		["Visitors", num(r.visitors)],
		["Views", num(r.views)],
		["Clicks", r.clicks.status === "ok" ? num(r.clicks.clicks) : "Unavailable"],
		[
			"Distinct clickers",
			r.clicks.status === "ok" ? num(r.clicks.clickers) : "Unavailable",
		],
	];
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${text(page.name)} · Page report</title><link rel="stylesheet" href="/report.css"></head>
	<body><main>
	<header><div><p>Page report</p><h1>${text(page.name)}</h1><p>${text(page.path)}</p></div>
	<div><nav aria-label="Period">${["7d", "30d"].map((period) => `<a ${(params.get("range") ?? (params.has("from") ? "" : "7d")) === period ? 'aria-current="true"' : ""} href="?range=${period}">${period.slice(0, -1)} days</a>`).join("")}</nav>
	<form><label>From<input type="date" name="from" required value="${r.from}"></label><label>To<input type="date" name="to" required value="${r.to}"></label><button>Apply dates</button></form></div></header>
	<p>${r.from} to ${r.to} · ${text(r.zone)} · People only</p>
	${r.status === "partial" ? '<p role="status">Some sections could not be read. Missing counts are not zeros.</p>' : ""}
	<dl>${cards.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>
	<section><h2>Views by day</h2>${trend(r.daily)}</section>
	<p>Sources show where the session began on this site. A visitor may have opened another page first.</p>
	<div class="grid">${group("Sources", r.sources, paging)}${group("Links", r.links)}${group("Countries", r.countries)}${group("Device types", r.devices)}</div>
	<footer>Visitors and clickers count distinct daily IDs. Totals can differ from added rows.<br>
	IP geolocation by <a rel="noreferrer" href="https://db-ip.com/">DB-IP</a> · Country Lite · CC BY 4.0</footer>
	</main></body></html>`;
}
