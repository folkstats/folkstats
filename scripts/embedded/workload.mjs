const number = (n) => String(n).padStart(2, "0");
export function pages() {
	const profiles = new Map();
	for (let n = 1; n <= 100; n++) {
		const id = `p_${number(n)}`;
		const links = new Map([
			[`l_${number(2 * n - 1)}`, `${id} primary`],
			[`l_${number(2 * n)}`, `${id} secondary`],
		]);
		profiles.set(id, {
			owner: n % 2 ? "fern" : "moss",
			name: id,
			path: `/profiles/${id}`,
			links,
		});
	}
	return profiles;
}
// Every view has its own visitor and session. Every third starting with
// the first clicks once. A one-view page alternates placements by day.
export function expected({ id, days }) {
	const perDay = id === "p_01" ? 150 : id === "p_02" ? 28 : 1;
	return {
		views: days * perDay,
		visitors: days * perDay,
		clicks: days * Math.ceil(perDay / 3),
	};
}

export async function drive(requests, { report, collect, totals }) {
	const rows = [],
		site = [],
		pending = [];
	let attempts = 0,
		accepted = 0;
	const start = performance.now();
	const period = 100;
	let timer,
		nextView = 0,
		nextRead = 0;
	const tick = () => {
		const elapsed = performance.now() - start;
		if (elapsed < nextView) {
			timer = setTimeout(tick, Math.ceil(nextView - elapsed));
			return;
		}
		attempts++;
		pending.push(
			collect().then((ok) => {
				if (ok) accepted++;
			}),
		);
		if (elapsed >= nextRead) {
			pending.push(totals().then((row) => site.push(row)));
			nextRead = (Math.round(elapsed / 1000) + 1) * 1000;
		}
		// Anchor deadlines to the phase start. A late tick takes the nearest
		// slot, skipping any backlog and leaving at least half a period
		// before the next deadline, even after a long event-loop stall.
		nextView = (Math.round(elapsed / period) + 1) * period;
		timer = setTimeout(tick, Math.ceil(start + nextView - performance.now()));
	};
	tick();
	try {
		for (let i = 0; i < requests.length; i += 4) {
			rows.push(
				...(await Promise.all(
					requests
						.slice(i, i + 4)
						.map(async (r) => ({ ...r, ...(await report(r)) })),
				)),
			);
		}
	} finally {
		clearTimeout(timer);
	}
	const elapsedMs = performance.now() - start;
	await Promise.all(pending);
	return { rows, site, attempts, accepted, elapsedMs };
}
