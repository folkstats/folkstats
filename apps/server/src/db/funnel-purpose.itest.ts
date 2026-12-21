import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { PgFunnelStore } from "../store/pg-funnel-store.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { runMigrations } from "./migrate.js";

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

it("0066 preserves generic journeys and their revisions, even for signup events (#560)", async () => {
	const { pool } = scratch();
	const before = mkdtempSync(join(tmpdir(), "mm-before-0066-"));
	try {
		for (const file of readdirSync(directory)) {
			if (file.endsWith(".sql") && file < "0066")
				cpSync(join(directory, file), join(before, file));
		}
		await runMigrations({ pool, directory: before });
	} finally {
		rmSync(before, { recursive: true, force: true });
	}
	const sites = new PgSiteStore(pool);
	const { id } = await sites.create({
		name: "Before",
		slug: "before",
		hostnames: ["before.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const steps = [{ path: "/" }, { event: "signup" }];
	const {
		rows: [old],
	} = await pool.query(
		`insert into funnels(site_id, slug, name, steps, window_days, managed_by)
		values ($1, 'signup', 'Signup', $2, 7, 'dashboard')
		returning slug, name, steps, window_days, managed_by, revision`,
		[id, JSON.stringify(steps)],
	);
	expect(await runMigrations({ pool, directory })).toContain(66);
	const store = new PgFunnelStore(pool);
	expect(await store.get(id, "signup", true)).toStrictEqual(old);
	expect(await store.list(id, "", 20, true)).toStrictEqual([old]);
	expect((await sites.get(id))?.settings).not.toHaveProperty("primary_funnel");
	await expect(
		pool.query("update funnels set purpose = 'unknown' where site_id = $1", [
			id,
		]),
	).rejects.toMatchObject({ code: "23514" });
});
