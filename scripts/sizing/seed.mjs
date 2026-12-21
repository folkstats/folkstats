// The driver pipes this file to Node in the server container. Only the
// disposable stack supplies the database address. No route or image change.
const seed = "m4-sizing";
const day = 86400000;
export function sitesFor(planSites, endDate, scale) {
	return planSites({ endDate, seed, scale })
		.filter((site) => site.kind === "active")
		.sort((a, b) => b.sessionsPerDay - a.sessionsPerDay)
		.slice(0, 20)
		.map((site, i) => {
			const events = (i === 0 ? 405000 : i * 500) * scale;
			return { ...site, timeZone: "UTC", events, actors: (events * 3) / 10 };
		});
}

// Draw whole #19 sessions. Fill each 100-event block with 30 actors by
// keeping room for 1 to 6 events per remaining actor. An earlier session
// can have more. Never trim a session or change its steps.
export function* batches(buildSession, seedRng, site, end) {
	const rng = seedRng(seed).fork(site.index);
	let batch = [];
	for (let block = 0; block < site.events / 100; block++) {
		let left = 100;
		for (let n = 29; n >= 0; n--) {
			const actor = block * 30 + 29 - n;
			const start =
				end.getTime() - (30 - Math.floor((actor * 30) / site.actors)) * day;
			let picked = false;
			for (let tries = 0; tries < 1000; tries++) {
				const rows = buildSession(
					site,
					site.id,
					rng,
					start + rng.int(0, day - 1),
					rng.bytes(16),
					{ dayEndMs: start + day },
				);
				const remains = left - rows.length;
				if (remains < n || remains > 6 * n) continue;
				batch.push(...rows);
				left = remains;
				picked = true;
				break;
			}
			if (!picked) throw new Error("Cannot fill the actor quota");
		}
		if (batch.length >= 2000) {
			yield batch;
			batch = [];
		}
	}
	if (batch.length) yield batch;
}

async function payment(store, revenue, session, index) {
	const { siteId, id: sessionId, visitorId, lastActivityAt: at } = session;
	const userId = `buyer-${index}`;
	const linked = await store.linkSession({
		siteId,
		sessionId,
		visitorId,
		userId,
		proof: "backend",
		at,
	});
	if (linked.outcome !== "linked") throw new Error("Missing link");
	const row = await revenue.record({
		siteId,
		userId,
		provider: "demo",
		providerObjectId: `sale-${index}`,
		type: "payment",
		paymentObjectId: null,
		occurredAt: at,
		receivedAt: at,
		amountMinor: 1900,
		currency: "USD",
		settledAmountMinor: null,
		settledCurrency: null,
		livemode: true,
		customerRef: null,
		subscriptionRef: null,
		productRef: null,
	});
	if (row.outcome !== "stored" || row.attribution?.state !== "attributed")
		throw new Error("Missing attribution");
}

export async function seedStack(scale, end) {
	const { planSites, seedRng } = await import("./dist/demo/plan.js");
	const { buildSession } = await import("./dist/demo/session.js");
	const { createPool } = await import("./dist/db/pool.js");
	const { PgEventStore } = await import("./dist/store/pg-event-store.js");
	const { PgRevenueStore } = await import("./dist/store/pg-revenue-store.js");
	const { PgSiteStore } = await import("./dist/store/pg-site-store.js");
	// biome-ignore lint/suspicious/noUndeclaredEnvVars: only the disposable server process
	const pool = createPool(process.env.METRICS_DATABASE_URL);
	try {
		const sites = new PgSiteStore(pool);
		const store = new PgEventStore(pool);
		const revenue = new PgRevenueStore(pool);
		const plans = sitesFor(planSites, end, scale);
		await store.ensurePartitions(new Date(end.getTime() - 30 * day), end);
		for (const site of plans) {
			await sites.createDemo({ ...site, baseCurrency: "USD" });
			let index = 0;
			for (const rows of batches(buildSession, seedRng, site, end)) {
				const { inserted } = await store.insertBatch(rows);
				if (inserted !== rows.length) throw new Error("Missing events");
				if (site === plans[0]) {
					for (const session of new Set(rows.map((r) => r.session))) {
						if (++index % 100 === 0)
							await payment(store, revenue, session, index);
					}
				}
			}
		}
	} finally {
		await pool.end();
	}
}
