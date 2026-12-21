import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { PgSiteStore } from "../store/pg-site-store.js";
import { useScratchDatabase } from "../testing/scratch.js";
import { runMigrations } from "./migrate.js";

const scratch = useScratchDatabase();
const directory = resolve(import.meta.dirname, "../../../../db/migrations");

it("0065 preserves old rows and never activates an unsupported stored value (#213)", async () => {
	const pool = scratch().pool;
	const before = mkdtempSync(join(tmpdir(), "mm-before-0065-"));
	try {
		for (const file of readdirSync(directory)) {
			if (file.endsWith(".sql") && file < "0065")
				cpSync(join(directory, file), join(before, file));
		}
		await runMigrations({ pool, directory: before });
	} finally {
		rmSync(before, { recursive: true, force: true });
	}
	const sites = new PgSiteStore(pool);
	const site = await sites.create({
		name: "Before",
		slug: "before",
		hostnames: ["before.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: { analytics_mode: "extended" },
	});
	await pool.query(
		`update sites set settings=settings || '{"declared_bots":"keep"}' where id=$1`,
		[site.id],
	);
	await pool.query(
		`insert into events (site_id,received_at,type,origin,visitor_id,session_id)
        values ($1,now(),'pageview','request',decode(repeat('00',16),'hex'),gen_random_uuid())`,
		[site.id],
	);
	expect(await runMigrations({ pool, directory })).toContain(65);
	expect((await sites.get(site.id))?.settings.declared_bots).toBe("count");
	expect(
		(
			await pool.query(
				"select kind, origin, declared_bot from events where site_id=$1",
				[site.id],
			)
		).rows,
	).toEqual([{ kind: "person", origin: "request", declared_bot: null }]);
	for (const [kind, label, origin, visitor] of [
		["person", null, "request", null],
		["crawler", null, "request", null],
		["person", "Googlebot", "browser", null],
		["crawler", "Googlebot", "server", null],
		["crawler", "Googlebot", "request", Buffer.alloc(16)],
	])
		await expect(
			pool.query(
				`insert into events(site_id,received_at,type,origin,kind,declared_bot,visitor_id)
         values($1,now(),'pageview',$2,$3,$4,$5)`,
				[site.id, origin, kind, label, visitor],
			),
		).rejects.toMatchObject({ code: "23514" });
});
