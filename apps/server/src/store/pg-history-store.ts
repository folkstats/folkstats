import { createHash } from "node:crypto";
import {
	type AnalyticsMode,
	privacyHistoryLabelAllowed,
} from "@folkstats/core";
import { z } from "@hono/zod-openapi";
import {
	Kysely,
	PostgresDialect,
	type QueryExecutorProvider,
	sql,
	type Transaction,
} from "kysely";
import type pg from "pg";
import {
	CHUNK_SIZE,
	checked,
	chunkIndex,
	dimensions,
	fingerprint,
	type HistoryDataset,
	HistoryError,
	type HistorySlice,
	type HistoryStatus,
	type HistoryStore,
	type HistoryVerification,
	historyChunk,
	historyKey,
	historyManifest,
	historySubmission,
} from "./history-store.js";

type DB = Record<string, never>;
type Tx = Transaction<DB>;
const uuid = z.uuid();
const metadata = sql`
	d.id, d.source, d.api, d.version, d.zone,
	d.first_day::text as "from", d.last_day::text as "to",
	d.cutoff::text as cutoff, d.plan
`;

/** A mapped page is an ordinary declared public property. Check each
 * event context independently, including when reading older imports. */
export async function allocationDeclared(
	exec: QueryExecutorProvider,
	siteId: string,
	outbound: boolean,
	link: boolean,
) {
	const { rows } = await sql<{ key: string }>`
  select key from tracking_plan_properties where site_id=${siteId}
  and type='string' and key in ('page_id','link_id')
  and ${outbound ? sql`event_name='outbound_click'` : sql`event_name is null`}`.execute(
		exec,
	);
	return (
		rows.some((r) => r.key === "page_id") &&
		(!link || rows.some((r) => r.key === "link_id"))
	);
}

/** A caller may use the API directly and claims can span chunks and
 * joint reports. The site lock protects this final consistency check.
 * Omitted codes on one report cannot silently contradict another. */
async function checkAllocation(tx: Tx, siteId: string, id: string) {
	const where = sql`site_id=${siteId} and dataset_id=${id}`;
	const allocated = await sql<{ outbound: boolean; has_link: boolean }>`
  select report='page_destination' as outbound,bool_or(link_id is not null) as has_link
  from history_values where ${where} and page_id is not null group by 1
 `.execute(tx);
	if (!allocated.rows.length) return;
	for (const part of allocated.rows)
		if (!(await allocationDeclared(tx, siteId, part.outbound, part.has_link)))
			throw new HistoryError("invalid");
	const invalid = await sql`
  select 1 from history_values where ${where} and left(report,4)='page'
   group by day,labels[1] having count(distinct coalesce(page_id,''))>1
  union all
  select 1 from history_values where ${where} and page_id is not null and report='page_destination'
   group by day,page_id,labels[2] having count(distinct coalesce(link_id,''))>1
  union all
  select 1 from history_values where ${where} and link_id is not null
   group by day,page_id,link_id having count(distinct labels[2])>1
  limit 1
 `.execute(tx);
	if (invalid.rows.length) throw new HistoryError("conflict");
}

async function dataset(tx: Tx, siteId: string, id: string) {
	const revision = (
		await sql<
			HistoryDataset & {
				analytics_mode: AnalyticsMode;
				published: boolean;
				stale: boolean;
				current: boolean;
				matches: boolean;
				target: string | null;
				manifest_hash: string | null;
			}
		>`
			select ${metadata}, s.analytics_mode, d.published_at is not null as published,
			d.base_generation <> h.generation as stale,
			d.id is not distinct from h.dataset_id as current, d.target,
			encode(d.manifest_hash,'hex') as manifest_hash,
			d.zone = s.time_zone and (d.target is null or d.target=s.slug) as matches
			from history_datasets d
			join history_active h on h.site_id=d.site_id
			join sites s on s.id=d.site_id
			where d.site_id=${siteId} and d.id=${checked(uuid, id)} and s.archived_at is null
		`.execute(tx)
	).rows[0];
	if (!revision) throw new HistoryError("missing");
	if (!revision.matches) throw new HistoryError("zone");
	return revision;
}

/** Keep a mismatched revision visible for explicit rollback to native or
 * removal. The preview token changes on selection or progress, so a
 * confirmed delete cannot discard batches uploaded since the preview. */
async function status(
	tx: Tx,
	siteId: string,
	id: string,
): Promise<HistoryStatus> {
	const revision = (
		await sql<HistoryStatus>`
			with progress as (
				select coalesce(sum(expected), 0)::int as expected from history_slices
				where site_id=${siteId} and dataset_id=${checked(uuid, id)}
			), uploaded as (
				select coalesce(sum(row_count), 0)::int as stored from history_chunks
				where site_id=${siteId} and dataset_id=${id}
			)
			select d.id, d.site_id, d.source, d.api, d.zone, d.first_day::text as "from",
				d.last_day::text as "to", d.cutoff::text as cutoff, d.target, d.plan,
				encode(d.manifest_hash,'hex') as manifest_hash,
				h.dataset_id as active_id, expected, stored,
				d.target=s.slug and d.zone=s.time_zone as matches,
				encode(sha256(convert_to(jsonb_build_array(
					d.site_id, d.id, s.slug, s.time_zone, h.generation, stored
				)::text,'UTF8')),'hex') as generation,
				case when d.id=h.dataset_id then 'active'
					when d.published_at is not null then 'inactive'
					when d.base_generation<>h.generation or d.target<>s.slug or d.zone<>s.time_zone then 'stale'
					when expected=stored then 'ready' else 'staging' end as state
			from history_datasets d join history_active h on h.site_id=d.site_id
			join sites s on s.id=d.site_id cross join progress cross join uploaded
			where d.site_id=${siteId} and d.id=${id} and d.target is not null and s.archived_at is null
		`.execute(tx)
	).rows[0];
	if (!revision) throw new HistoryError("missing");
	return revision;
}

/** All writes lock the site before reading any state. Publication is a
 * single pointer switch in that same transaction. Reads pin one snapshot.
 * A database error may contain a private failing row. Do not propagate it. */
export class PgHistoryStore implements HistoryStore {
	private readonly db: Kysely<DB>;
	constructor(pool: pg.Pool) {
		this.db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
	}

	private async transaction<T>(
		siteId: string,
		write: boolean,
		body: (tx: Tx) => Promise<T>,
	): Promise<T> {
		checked(uuid, siteId);
		try {
			return await this.db
				.transaction()
				.setIsolationLevel(write ? "read committed" : "repeatable read")
				.execute(async (tx) => {
					if (write) {
						const result = await sql`
								select id from sites where id=${siteId} and archived_at is null for no key update
							`.execute(tx);
						if (!result.rows.length) throw new HistoryError("missing");
					}
					return body(tx);
				});
		} catch (error) {
			if (error instanceof HistoryError) throw error;
			if (error instanceof Error && "code" in error && error.code === "23505")
				throw new HistoryError("conflict");
			throw new HistoryError("unavailable");
		}
	}

	async begin(siteId: string, input: unknown) {
		const m =
			input && typeof input === "object" && "target" in input
				? checked(historySubmission, input)
				: checked(historyManifest, input);
		const target = "target" in m ? m.target : null;
		const receipt =
			target === null
				? null
				: createHash("sha256").update(JSON.stringify(m)).digest();
		return this.transaction(siteId, true, async (tx) => {
			if (receipt) {
				// Return the id even if the caller lost the response and
				// another import won. No batch or switch can revive it.
				const old = (
					await sql<{ id: string; manifest_hash: Buffer }>`
						select id, manifest_hash from history_datasets
						where site_id=${siteId} and plan=${m.plan} and manifest_hash is not null
					`.execute(tx)
				).rows[0];
				if (old) {
					if (!receipt.equals(old.manifest_hash))
						throw new HistoryError("conflict");
					return old.id;
				}
			}
			const site = (
				await sql<{ zone: string; today: string; slug: string }>`
					select slug,time_zone as zone,(now() at time zone time_zone)::date::text as today
					from sites where id=${siteId}
				`.execute(tx)
			).rows[0];
			if (m.zone !== site?.zone) throw new HistoryError("zone");
			if (target !== null && target !== site.slug)
				throw new HistoryError("conflict");
			if (m.cutoff > site.today) throw new HistoryError("invalid");
			await sql`
				insert into history_active(site_id) values(${siteId}) on conflict do nothing
			`.execute(tx);
			const id = (
				await sql<{ id: string }>`
					insert into history_datasets(site_id, source, api, zone, first_day, last_day, cutoff, plan, base_generation, target, manifest_hash)
					select site_id, ${m.source}, ${m.api}, ${m.zone}, ${m.from}::date, ${m.to}::date, ${m.cutoff}::date, ${m.plan},
					generation, ${target}, ${receipt}
					from history_active where site_id=${siteId} returning id
				`.execute(tx)
			).rows[0]?.id;
			if (!id) throw new HistoryError("unavailable");
			await sql`
				insert into history_slices(site_id, dataset_id, report, day, coverage, imports, expected, digests)
				select ${siteId}::uuid, ${id}::uuid, report, coalesce(day, ${m.from}::date), coverage, imports, rows, digests
				from jsonb_to_recordset(${JSON.stringify(m.slices)}::jsonb)
				as s(report text, day date, coverage text, imports text, rows integer, digests text[])
			`.execute(tx);
			return id;
		});
	}

	async stage(siteId: string, id: string, input: unknown) {
		const chunk = checked(historyChunk, input);
		const digest = createHash("sha256")
			.update(JSON.stringify(chunk.rows))
			.digest();
		return this.transaction(siteId, true, async (tx) => {
			const rev = await dataset(tx, siteId, id);
			// The site is locked and the revision belongs to it. Reject the
			// whole batch before writing a digest or any labels, including
			// paths nested in a compound report or destination.
			const mapped = chunk.rows.some((row) => row.page_id !== undefined);
			if (rev.analytics_mode !== "extended" || mapped) {
				const labels = dimensions[chunk.report];
				if (
					!chunk.rows.every((row) =>
						labels.every((kind, i) =>
							privacyHistoryLabelAllowed(kind, row.labels[i] ?? ""),
						),
					)
				)
					throw new HistoryError("invalid");
			}
			if (
				mapped &&
				!(await allocationDeclared(
					tx,
					siteId,
					chunk.report === "page_destination",
					chunk.rows.some(
						(row) => "link_id" in row && row.link_id !== undefined,
					),
				))
			)
				throw new HistoryError("invalid");
			const day = chunk.day ?? rev.from;
			const slice = (
				await sql<{
					expected: number;
					digest: Buffer | null;
					planned: string | null;
				}>`
					select s.expected, c.digest,s.digests[${chunk.index + 1}] as planned from history_slices s
					left join history_chunks c on (s.site_id, s.dataset_id, s.report, s.day) =
					(c.site_id, c.dataset_id, c.report, c.day)
					and c.part=${chunk.index}
					where s.site_id=${siteId} and s.dataset_id=${id} and s.report=${chunk.report} and s.day=${day}
				`.execute(tx)
			).rows[0];
			if (!slice) throw new HistoryError("missing");
			if (rev.target !== null && slice.planned !== digest.toString("hex")) {
				if (slice.planned === null) throw new HistoryError("invalid");
				throw new HistoryError("conflict");
			}
			if (slice.digest) {
				if (!digest.equals(slice.digest)) throw new HistoryError("conflict");
				return "duplicate" as const;
			}
			if (rev.published || rev.stale) throw new HistoryError("conflict");
			if (
				chunk.rows.length !==
				Math.min(CHUNK_SIZE, slice.expected - chunk.index * CHUNK_SIZE)
			)
				throw new HistoryError("invalid");
			await sql`
				insert into history_chunks(site_id, dataset_id, report, day, part, digest, row_count)
				values(${siteId}, ${id}, ${chunk.report}, ${day},
				${chunk.index}, ${digest}, ${chunk.rows.length})
			`.execute(tx);
			await sql`
				insert into history_values(site_id, dataset_id, report, day, part,
				labels, visitors, visits, pageviews, events,page_id,link_id)
				select ${siteId}::uuid, ${id}::uuid, ${chunk.report}, ${day}::date, ${chunk.index}::smallint,
				labels, visitors, visits, pageviews, events,page_id,link_id
				from jsonb_to_recordset(${JSON.stringify(chunk.rows)}::jsonb)
				as r(labels text[], visitors bigint, visits bigint, pageviews bigint, events bigint,page_id text,link_id text)
			`.execute(tx);
			return "stored" as const;
		});
	}

	async activate(
		siteId: string,
		id: string,
		plan: string,
		target?: string,
		manifestHash?: string,
	) {
		return this.transaction(siteId, true, async (tx) => {
			const rev = await dataset(tx, siteId, id);
			if (
				rev.plan !== checked(fingerprint, plan) ||
				rev.target !== (target ?? null) ||
				rev.manifest_hash !== (manifestHash ?? null)
			)
				throw new HistoryError("conflict");
			if (rev.current) return;
			if (rev.published || rev.stale) throw new HistoryError("conflict");
			const incomplete = await sql`
				select 1 from history_slices s
				left join history_chunks c using(site_id, dataset_id, report, day)
				where s.site_id=${siteId} and s.dataset_id=${id}
				group by s.site_id, s.dataset_id, s.report, s.day
				having s.coverage='partial' or coalesce(sum(c.row_count),0)<>s.expected limit 1
			`.execute(tx);
			if (incomplete.rows.length) throw new HistoryError("incomplete");
			await checkAllocation(tx, siteId, id);
			await sql`
				update history_datasets set published_at=now() where site_id=${siteId} and id=${id}
			`.execute(tx);
			await sql`
				update history_active set dataset_id=${id}, generation=generation+1 where site_id=${siteId}
			`.execute(tx);
		});
	}

	async active(siteId: string) {
		return this.transaction(
			siteId,
			false,
			async (tx) =>
				(
					await sql<HistoryDataset>`
						select ${metadata} from history_active h
						join history_datasets d on d.site_id=h.site_id and d.id=h.dataset_id
						join sites s on s.id=h.site_id and s.time_zone=d.zone and (d.target is null or d.target=s.slug) and s.archived_at is null
						where h.site_id=${siteId}
					`.execute(tx)
				).rows[0] ?? null,
		);
	}

	async read(
		siteId: string,
		id: string,
		input: unknown,
		index = 0,
	): Promise<HistorySlice> {
		const key = checked(historyKey, input);
		checked(chunkIndex, index);
		return this.transaction(siteId, false, async (tx) => {
			const rev = await dataset(tx, siteId, id);
			const day = key.day ?? rev.from;
			const slice = (
				await sql<Omit<HistorySlice, "rows">>`
					select case when s.expected > coalesce(sum(c.row_count), 0)
					then 'partial' else s.coverage end as coverage,
					s.imports, s.expected from history_slices s
					left join history_chunks c using(site_id, dataset_id, report, day)
					where s.site_id=${siteId} and s.dataset_id=${id} and s.report=${key.report} and s.day=${day}
					group by s.site_id, s.dataset_id, s.report, s.day
				`.execute(tx)
			).rows[0];
			if (!slice)
				return {
					coverage: "missing",
					imports: "unknown",
					expected: 0,
					rows: [],
				};
			if (index > 0 && index * CHUNK_SIZE >= slice.expected)
				throw new HistoryError("invalid");
			const result = await sql<{
				labels: string[];
				visitors: string;
				visits: string;
				pageviews: string;
				events: string | null;
				page_id: string | null;
				link_id: string | null;
			}>`
				select labels, visitors, visits, pageviews, events,page_id,link_id from history_values
				where site_id=${siteId} and dataset_id=${id} and report=${key.report} and day=${day}
				and part=${index} order by labels
			`.execute(tx);
			const rows = result.rows.map((r) =>
				r.events === null
					? {
							labels: r.labels,
							...(r.page_id && { page_id: r.page_id }),
							visitors: Number(r.visitors),
							visits: Number(r.visits),
							pageviews: Number(r.pageviews),
						}
					: {
							labels: r.labels,
							...(r.page_id && { page_id: r.page_id }),
							visitors: Number(r.visitors),
							events: Number(r.events),
							...(r.link_id && { link_id: r.link_id }),
						},
			);
			return { ...slice, rows };
		});
	}

	// Recompute from the actual aggregate rows, not their write receipts.
	// One repeatable-read snapshot binds the selection and declarations too.
	verify(siteId: string, id: string) {
		return this.transaction(
			siteId,
			false,
			async (tx): Promise<HistoryVerification> => {
				const receipt = await status(tx, siteId, id);
				if (receipt.expected > 20000) throw new HistoryError("invalid");
				type Slice = HistoryVerification["slices"][number];
				const entries = await sql<
					Pick<Slice, "day" | "report" | "coverage" | "imports" | "expected">
				>`
 select report,day::text,coverage,imports,expected from history_slices
 where site_id=${siteId} and dataset_id=${id}
 order by report,day limit 5001`.execute(tx);
				if (entries.rows.length > 5000) throw new HistoryError("invalid");
				const values = await sql<{
					report: string;
					day: string;
					tuple: unknown[];
				}>`
 select report,day::text,json_build_array(labels,visitors,visits,pageviews,events,page_id,link_id) as tuple
 from history_values where site_id=${siteId} and dataset_id=${id} limit 20001`.execute(
					tx,
				);
				if (values.rows.length > 20000) throw new HistoryError("invalid");
				const groups = new Map<string, string[]>();
				for (const record of values.rows) {
					const key = `${record.report}/${record.day}`;
					const group = groups.get(key) ?? [];
					group.push(JSON.stringify(record.tuple));
					groups.set(key, group);
				}
				const slices = entries.rows.map((slice) => {
					if (slice.report === "total" && slice.day !== receipt.from)
						throw new HistoryError("conflict");
					const key = `${slice.report}/${slice.day}`;
					const tuples = groups.get(key) ?? [];
					groups.delete(key);
					return {
						...slice,
						day: slice.report === "total" ? null : slice.day,
						rows: tuples.length,
						digest: createHash("sha256")
							.update(`[${tuples.sort().join(",")}]`)
							.digest("hex"),
					};
				});
				if (groups.size) throw new HistoryError("conflict");
				let mapping_valid = true;
				try {
					await checkAllocation(tx, siteId, id);
				} catch (error) {
					if (
						!(error instanceof HistoryError) ||
						!["invalid", "conflict"].includes(error.reason)
					)
						throw error;
					mapping_valid = false;
				}
				return { status: receipt, mapping_valid, slices };
			},
		);
	}
	statusByPlan(siteId: string, plan: string) {
		return this.transaction(siteId, false, async (tx) => {
			const found = (
				await sql<{ id: string }>`
					select id from history_datasets
					where site_id=${siteId} and plan=${checked(fingerprint, plan)} and manifest_hash is not null
				`.execute(tx)
			).rows[0];
			if (!found) throw new HistoryError("missing");
			return status(tx, siteId, found.id);
		});
	}

	status(siteId: string, id: string) {
		return this.transaction(siteId, false, (tx) => status(tx, siteId, id));
	}

	async rollback(
		siteId: string,
		current: string,
		target: string | null,
		generation?: string,
	) {
		return this.transaction(siteId, true, async (tx) => {
			if (
				generation !== undefined &&
				(await status(tx, siteId, current)).generation !== generation
			)
				throw new HistoryError("conflict");
			if (target !== null) {
				if (!(await dataset(tx, siteId, target)).published)
					throw new HistoryError("conflict");
				await checkAllocation(tx, siteId, target);
			}
			const changed = await sql`
					update history_active set dataset_id=${target}, generation=generation+1
					where site_id=${siteId} and dataset_id=${checked(uuid, current)} returning site_id
				`.execute(tx);
			if (!changed.rows.length || target === current)
				throw new HistoryError("conflict");
		});
	}

	async remove(siteId: string, id: string, generation?: string) {
		return this.transaction(siteId, true, async (tx) => {
			if (
				generation !== undefined &&
				(await status(tx, siteId, id)).generation !== generation
			)
				throw new HistoryError("conflict");
			const head = await sql`
					select 1 from history_active where site_id=${siteId} and dataset_id=${checked(uuid, id)}
				`.execute(tx);
			if (head.rows.length) throw new HistoryError("conflict");
			const removed = await sql`
					delete from history_datasets where site_id=${siteId} and id=${id} returning id
				`.execute(tx);
			if (!removed.rows.length) throw new HistoryError("missing");
		});
	}
}
