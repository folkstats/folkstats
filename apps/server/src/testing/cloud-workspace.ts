import { randomBytes, randomUUID } from "node:crypto";
import { resolveMigrationsDirectory, runMigrations } from "../db/migrate.js";
import { createWorkspacePool } from "../db/workspace-pool.js";
import type { Scratch } from "./harness.js";
// Only disposable loopback test clusters. The harness owns both databases.
// Create fresh logins without exposing the password in the SQL text.
export async function cloudWorkspace(
	db: Scratch,
	name: string,
	site: string = randomUUID(),
) {
	const url = new URL(db.url);
	if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search)
		throw new Error("Workspace tests require an isolated local test cluster.");
	const role = `mm_runtime_${randomBytes(12).toString("hex")}`;
	const {
		rows: [admin],
	} = await db.pool.query("select current_user as role");
	const target = {
		database: db.name,
		role,
		workspaceId: randomUUID(),
		generation: 1,
	};
	await runMigrations({
		pool: db.pool,
		directory: resolveMigrationsDirectory(),
		cloud: { ...target, role: admin.role },
	});
	await db.pool.query(
		`insert into public.sites (id,slug,name,site_key,time_zone,base_currency)
		values ($1, 'same', $2, $3, 'UTC', 'USD')`,
		[site, name, randomUUID()],
	);
	await db.pool.query(
		`revoke connect, temporary on database "${db.name}" from public`,
	);
	url.username = role;
	url.password = randomBytes(32).toString("hex");
	const setup = await db.pool.connect();
	try {
		await setup.query(`create function pg_temp.make_login(secret text) returns void language plpgsql as $fixture$
			begin execute format('create role ${role} login password %L valid until %L',
				secret, now() + interval '5 minutes'); end $fixture$`);
		await setup.query("select pg_temp.make_login($1)", [url.password]);
	} catch {
		throw new Error("Could not create an isolated workspace login.");
	} finally {
		setup.release();
	}

	const dispose = async () => {
		try {
			await db.pool.query(`drop owned by ${role}; drop role ${role}`);
		} catch {
			throw new Error("Could not remove a generated workspace login.");
		}
	};
	try {
		await db.pool.query(`grant connect on database "${db.name}" to ${role};
			grant select on public.workspace, public.schema_migrations, public.sites to ${role};
			grant update (name) on public.sites to ${role};
            grant select,insert,update on public.owner to ${role};
            grant select,insert,update,delete on public.owner_sessions to ${role}`);
		const current = { generation: 1 };
		const pool = createWorkspacePool(
			url.href,
			target,
			async (binding) => binding.generation === current.generation,
		);
		return {
			db,
			pool,
			target,
			current,
			url,
			close: async () => {
				try {
					await pool.end();
				} finally {
					await dispose();
				}
			},
		};
	} catch {
		await dispose();
		throw new Error("Could not provision a workspace fixture.");
	}
}
