import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadMigrations } from "../db/migrate.js";
import { PgSiteStore } from "../store/pg-site-store.js";
import { insertLegacySite } from "../testing/legacy-site.js";
import { useScratchDatabase } from "../testing/scratch.js";

const scratch = useScratchDatabase();
describe("analytics mode #405", () => {
	it("preserves old sites as Extended and defaults future rows to Privacy", async () => {
		const { pool } = scratch();
		const migrations = loadMigrations(
			resolve(import.meta.dirname, "../../../../db/migrations"),
		);
		for (const migration of migrations.filter((m) => m.number < 50))
			await pool.query(migration.sql);
		const old = await insertLegacySite(pool, "old");
		const archived = await insertLegacySite(pool, "archived");
		await pool.query("update sites set archived_at=now() where id=$1", [
			archived.id,
		]);
		for (const migration of migrations.filter((m) => m.number >= 50))
			await pool.query(migration.sql);
		const store = new PgSiteStore(pool);
		expect((await store.get(old.id))?.settings.analytics_mode).toBe("extended");
		expect((await store.get(archived.id))?.settings.analytics_mode).toBe(
			"extended",
		);
		expect(
			(await store.get((await insertLegacySite(pool, "fresh")).id))?.settings
				.analytics_mode,
		).toBe("privacy");
		await expect(
			pool.query("update sites set analytics_mode='unknown'"),
		).rejects.toMatchObject({ code: "23514" });
	});
});
