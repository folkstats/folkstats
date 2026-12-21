import { randomUUID } from "node:crypto";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { cloudWorkspace } from "../testing/cloud-workspace.js";
import { useScratchDatabase } from "../testing/scratch.js";

import { createWorkspacePool, type WorkspaceSQL } from "./workspace-pool.js";

const first = useScratchDatabase();
const second = useScratchDatabase();
const site = randomUUID();

async function read(sql: WorkspaceSQL) {
	const { rows } = await sql.query<{
		name: string;
		pid: number;
		clean: boolean;
	}>(
		`select name, pg_backend_pid() as pid, current_setting('application_name') <> 'carry' as clean from public.sites`,
	);
	expect(rows).toHaveLength(1);
	if (!rows[0]) throw new Error("Missing test site.");
	return rows[0];
}

describe("fixed workspace pools (#579)", () => {
	let a: Awaited<ReturnType<typeof cloudWorkspace>>;
	let b: typeof a;
	beforeAll(async () => {
		a = await cloudWorkspace(first(), "A", site);
		return a.close;
	});
	beforeAll(async () => {
		b = await cloudWorkspace(second(), "B", site);
		return b.close;
	});

	it("requires a complete credential and a positive generation without implicit defaults", async () => {
		const incomplete = new URL(a.url);
		incomplete.password = "";
		for (const [url, generation] of [
			["", 1],
			[incomplete.href, 1],
			[a.url.href, 0],
		] as const) {
			expect(() =>
				createWorkspacePool(url, { ...a.target, generation }, async () => true),
			).toThrow(/workspace unavailable/i);
		}
	});

	it("denies each login a direct connection to the other database", async () => {
		for (const [own, other] of [
			[a, b],
			[b, a],
		] as const) {
			const url = new URL(own.url);
			url.pathname = `/${other.db.name}`;
			const client = new pg.Client({ connectionString: url.href });
			client.on("error", () => {});
			try {
				const code = await client.connect().then(
					() => null,
					(error) => error.code,
				);
				expect(code).toBe("42501");
			} finally {
				await client.end();
			}
		}
	});

	it("keeps concurrent unfiltered reads and writes local even with identical site IDs and slugs", async () => {
		await Promise.all(
			[a, b].map(async (own, i) => {
				const name = i === 0 ? "A" : "B";
				const start = await own.pool.transaction(async (sql) => {
					const row = await read(sql);
					expect(row.name).toBe(name);
					await sql.query("set application_name = 'carry'");
					await sql.query("update public.sites set name = $1", [
						`${name} changed`,
					]);
					return row;
				});
				expect(await own.pool.transaction(read)).toEqual({
					...start,
					name: `${name} changed`,
					clean: true,
				});
			}),
		);
	});

	it("rolls back callback and SQL errors, closes escaped handles and reauthorizes retries", async () => {
		const initial = await a.pool.transaction(read);
		let saved!: WorkspaceSQL;
		await expect(
			a.pool.transaction(async (sql) => {
				saved = sql;
				await sql.query("update public.sites set name = 'failed'");
				throw new Error("callback failure");
			}),
		).rejects.toThrow("callback failure");
		await expect(
			a.pool.transaction(async (sql) => {
				await sql.query("select 1/0").catch(() => {});
			}),
		).rejects.toThrow();
		a.current.generation++;
		const work = async () => {
			throw new Error("ran stale work");
		};
		await expect(a.pool.transaction(work)).rejects.toThrow(
			/workspace unavailable/i,
		);
		a.current.generation--;
		expect(
			await a.pool.transaction(async (sql) => {
				await expect(saved.query("select 1")).rejects.toThrow();
				return read(sql);
			}),
		).toEqual(initial);
	});

	it("rolls back a write if its generation expires before commit", async () => {
		const before = await b.pool.transaction(read);
		try {
			await expect(
				b.pool.transaction(async (sql) => {
					await sql.query("update public.sites set name = 'stale'");
					b.current.generation++;
				}),
			).rejects.toThrow(/workspace unavailable/i);
		} finally {
			b.current.generation = b.target.generation;
		}
		expect(await b.pool.transaction(read)).toEqual(before);
	});

	it("discards a disconnected backend and retries on a new verified connection", async () => {
		const initial = await b.pool.transaction(read);
		await expect(
			b.pool.transaction(async (sql) => {
				await sql.query("update public.sites set name = 'lost'");
				await sql.query("select pg_terminate_backend(pg_backend_pid())");
				await sql.query("select 1");
			}),
		).rejects.toThrow();
		const retry = await b.pool.transaction(read);
		expect(retry.pid).not.toBe(initial.pid);
		expect(retry.name).toBe(initial.name);
	});

	it("refuses a wrong binding or database owner before application SQL", async () => {
		const admin = (await a.db.pool.query("select current_user as role")).rows[0]
			.role;
		for (const [url, target] of [
			[a.url.href, { ...a.target, database: b.db.name }],
			[a.url.href, { ...a.target, role: b.target.role }],
			[a.url.href, { ...a.target, workspaceId: b.target.workspaceId }],
			[a.db.url, { ...a.target, role: admin }],
		] as const) {
			const pool = createWorkspacePool(url, target, async () => true);
			let reached = false;
			try {
				await expect(
					pool.transaction(async () => {
						reached = true;
					}),
				).rejects.toThrow();
				expect(reached).toBe(false);
			} finally {
				await pool.end();
			}
		}
	});

	it("rejects unsafe grants and a stale ledger on a previously verified client", async () => {
		await a.pool.transaction(read);
		await a.db.pool.query(
			`revoke connect on database "${a.db.name}" from ${a.target.role}`,
		);
		try {
			await expect(a.pool.transaction(read)).rejects.toThrow();
		} finally {
			await a.db.pool.query(
				`grant connect on database "${a.db.name}" to ${a.target.role}`,
			);
		}
		await a.db.pool.query(
			`grant temporary on database "${a.db.name}" to public`,
		);
		try {
			await expect(a.pool.transaction(read)).rejects.toThrow();
		} finally {
			await a.db.pool.query(
				`revoke temporary on database "${a.db.name}" from public`,
			);
		}
		await a.db.pool.query(
			`grant update(id) on public.workspace to ${a.target.role}`,
		);
		try {
			await expect(a.pool.transaction(read)).rejects.toThrow();
		} finally {
			await a.db.pool.query(
				`revoke update(id) on public.workspace from ${a.target.role}`,
			);
		}
		await a.db.pool.query(
			"update schema_migrations set name='wrong' where number=1",
		);
		try {
			await expect(a.pool.transaction(read)).rejects.toThrow();
		} finally {
			await a.db.pool.query(
				"update schema_migrations set name='events' where number=1",
			);
		}
		expect((await a.pool.transaction(read)).clean).toBe(true);
	});
});
