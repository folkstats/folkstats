import type { Funnel } from "@folkstats/core";
import type pg from "pg";

type FunnelRow = Omit<Funnel, "purpose"> & {
	purpose: NonNullable<Funnel["purpose"]> | null;
	revision?: string;
};

// Keep generic definitions byte-for-byte compatible with old config comparisons.
function definition({
	purpose,
	...rest
}: FunnelRow): Funnel & { revision?: string } {
	return purpose === null ? rest : { ...rest, purpose };
}

/** Keep the site and editor in each write predicate, even if a concurrent
 * delete and create have replaced the definition since the last read. */
export class PgFunnelStore {
	constructor(private readonly pool: pg.Pool) {}

	async list(
		id: string,
		after: string,
		limit: number,
		includeRevision = false,
	): Promise<(Funnel & { revision?: string })[]> {
		const result = await this.pool.query<FunnelRow>(
			`select slug, name, steps, window_days, managed_by, purpose ${includeRevision ? ", revision" : ""}
from funnels where site_id = $1 and slug > $2 order by slug limit $3`,
			[id, after, limit],
		);
		return result.rows.map(definition);
	}

	async get(
		id: string,
		slug: string,
		includeRevision = false,
	): Promise<(Funnel & { revision?: string }) | null> {
		const result = await this.pool.query<FunnelRow>(
			`select slug, name, steps, window_days, managed_by, purpose ${includeRevision ? ", revision" : ""} from funnels where site_id = $1 and slug = $2`,
			[id, slug],
		);
		return result.rows[0] ? definition(result.rows[0]) : null;
	}

	async create(id: string, funnel: Funnel): Promise<boolean> {
		const result = await this.pool.query(
			`insert into funnels (site_id, slug, name, steps, window_days, managed_by, purpose)
values ($1, $2, $3, $4, $5, $6, $7) on conflict (site_id, slug) do nothing`,
			values(id, funnel),
		);
		return result.rowCount === 1;
	}

	async replace(
		id: string,
		funnel: Funnel,
		adoptRevision?: string,
		ifRevision?: string,
	): Promise<boolean> {
		// Adopt by compare-and-swap. Never overwrite content, fall through
		// to a normal update, or take an identical replacement by slug.
		if (adoptRevision !== undefined) {
			const result = await this.pool.query(
				`update funnels set managed_by = $6, revision = gen_random_uuid()
where site_id = $1 and slug = $2 and managed_by = 'dashboard' and $6 = 'config'
and revision = $8 and name = $3 and steps = $4::jsonb and window_days = $5
and purpose is not distinct from $7`,
				[...values(id, funnel), adoptRevision],
			);
			return result.rowCount === 1;
		}
		const result = await this.pool.query(
			`update funnels set name = $3, steps = $4, window_days = $5, purpose = $7, revision = gen_random_uuid()
where site_id = $1 and slug = $2 and managed_by = $6
and ($8::uuid is null or revision = $8)`,
			[...values(id, funnel), ifRevision ?? null],
		);
		return result.rowCount === 1;
	}

	async remove(
		id: string,
		slug: string,
		managedBy: Funnel["managed_by"],
	): Promise<boolean> {
		const result = await this.pool.query(
			"delete from funnels where site_id = $1 and slug = $2 and managed_by = $3",
			[id, slug, managedBy],
		);
		return result.rowCount === 1;
	}
}

function values(id: string, funnel: Funnel) {
	return [
		id,
		funnel.slug,
		funnel.name,
		JSON.stringify(funnel.steps),
		funnel.window_days,
		funnel.managed_by,
		funnel.purpose ?? null,
	];
}
export type FunnelStore = Pick<
	PgFunnelStore,
	"list" | "get" | "create" | "replace" | "remove"
>;
