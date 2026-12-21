import type { Scratch } from "./harness.js";

/** Every column of every ordinary application table, including partitions.
 * PostgreSQL quotes both identifiers. Never put this dump in a failure message. */
export async function dumpDatabase({ pool }: Scratch): Promise<string> {
	const tables = await pool.query<{ relation: string }>(`
 select format('%I.%I', table_schema,table_name) as relation
 from information_schema.tables
 where table_type = 'BASE TABLE' and table_schema <> 'information_schema'
 and table_schema !~ '^pg_' order by 1`);
	const parts: string[] = [];
	for (const { relation } of tables.rows) {
		const rows = await pool.query<{ row: string }>(
			`select row(t.*)::text as row from only ${relation} t`,
		);
		parts.push(`-- ${relation} (${rows.rows.length} rows)`);
		for (const row of rows.rows) parts.push(row.row);
	}
	return parts.join("\n");
}
