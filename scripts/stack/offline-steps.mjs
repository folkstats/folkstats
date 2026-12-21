// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: only the disposable stack runs this module
// Runs only inside the stack's disposable server image.

import { strict as assert } from "node:assert";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { runMigrations } from "/app/server/dist/db/migrate.js";
import { createPool } from "/app/server/dist/db/pool.js";
import { claimAndSignIn } from "./owner.mjs";

if (process.argv[2] === "prepare") {
	const directory = mkdtempSync("/tmp/legacy-");
	for (const file of readdirSync("db/migrations")) {
		if (file.endsWith(".sql") && Number(file.slice(0, 4)) <= 66)
			copyFileSync(`db/migrations/${file}`, `${directory}/${file}`);
	}
	const pool = createPool(process.env.METRICS_DATABASE_URL);
	try {
		const migrations = await runMigrations({ pool, directory });
		if (migrations.length !== 66) throw Error();
		await pool.query(
			"insert into sites(slug,name,site_key,time_zone,base_currency) values ('prior','Prior', 'mm_'||replace(gen_random_uuid()::text,'-',''),'UTC','USD')",
		);
	} finally {
		await pool.end();
	}
} else {
	assert.equal(process.argv[2], "exercise");
	const origin = "http://127.0.0.1:3210";
	const { headers } = await claimAndSignIn(
		origin,
		process.env.METRICS_BOOTSTRAP_TOKEN,
	);
	const post = (path, input, auth = headers) =>
		fetch(origin + path, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(input),
		});
	const sites = await (await fetch(`${origin}/v1/sites`, { headers })).json();
	assert.equal(sites.sites.length, 1);
	assert.equal(sites.sites[0].slug, "prior");
	const site = await (
		await post("/v1/sites", {
			slug: "current",
			name: "Current",
			hostnames: ["current.example.test"],
		})
	).json();
	const view = await post(
		"/api/event",
		{
			type: "pageview",
			site: site.site_key,
			url: "https://current.example.test/",
		},
		{},
	);
	assert.equal(view.status, 202);
	for (let i = 0; i < 60; i++) {
		const result = await (
			await post(`/v1/sites/${site.id}/query/totals`, {
				range: { preset: "7d" },
				metrics: ["pageviews"],
			})
		).json();
		if (result.site_id === site.id && result.metrics.pageviews === 1)
			process.exit(0);
		await wait(250);
	}
	throw Error("No local page view.");
}
