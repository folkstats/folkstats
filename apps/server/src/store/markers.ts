import { createHash } from "node:crypto";
import type { SiteMarker } from "@folkstats/core";
import type pg from "pg";
import { isCalendarDate, localDate } from "../query/range.js";

export type MarkerPools = { read: pg.Pool; write: pg.Pool };
type Metadata = Pick<
	SiteMarker,
	"occurred_at" | "category" | "label" | "source"
>;
export type MarkerWrite =
	| {
			op: "create";
			data: Metadata;
			automatic: boolean;
			reference?: string | undefined;
	  }
	| { op: "edit"; data: Metadata; id: string; revision: number }
	| { op: "remove"; id: string; revision: number };
type Site = { time_zone: string; enabled: boolean };
type Result<T> =
	| { value: T }
	| { error: "not_found" | "conflict" | "bad_request" | "forbidden" };

// Serialise changes with changes of the site's policy, time zone and archive
// state. A read holds the zone stable only for this page.
async function transaction<T>(
	pool: pg.Pool,
	siteId: string,
	write: boolean,
	action: (client: pg.PoolClient, site: Site) => Promise<Result<T>>,
): Promise<Result<T>> {
	const client = await pool.connect();
	try {
		await client.query("begin");
		const site = (
			await client.query<Site>(
				`select time_zone,settings @> '{"marker_automation":true}' as enabled
  from sites where id=$1 and archived_at is null for ${write ? "update" : "share"}`,
				[siteId],
			)
		).rows[0];
		const result: Result<T> = site
			? await action(client, site)
			: { error: "not_found" };
		await client.query("commit");
		return result;
	} catch (error) {
		await client.query("rollback");
		throw error;
	} finally {
		client.release();
	}
}

const digest = (s: string) => createHash("sha256").update(s).digest();
type Stored = Omit<SiteMarker, "occurred_at"> & { occurred_at: Date };
function display(row: Stored): SiteMarker {
	return { ...row, occurred_at: row.occurred_at.toISOString() };
}
const columns = "id,occurred_at,category,label,source,automatic,revision";
const publish = (zone: string) =>
	`${columns}, (occurred_at at time zone ${zone})::date::text as day`;

export function changeMarker(
	pool: pg.Pool,
	siteId: string,
	request: MarkerWrite,
) {
	return transaction<{
		marker?: SiteMarker;
		result: "created" | "replayed" | "updated" | "removed";
	}>(pool, siteId, true, async (client, site) => {
		const zone = site.time_zone;
		// Do not store a change the site's supported calendar cannot display.
		if (
			request.op !== "remove" &&
			!isCalendarDate(localDate(new Date(request.data.occurred_at), zone))
		)
			return { error: "bad_request" };
		if (request.op === "create") {
			const { data, reference, automatic } = request;
			if (automatic && !site.enabled) return { error: "forbidden" };
			const hash = reference ? digest(reference) : null;
			if (hash) {
				const before = (
					await client.query<Stored>(
						`select ${publish("$3")} from site_markers where site_id=$1 and reference_hash=$2`,
						[siteId, hash, zone],
					)
				).rows[0];
				// A deleted row keeps only a receipt. A manual correction, even one
				// ultimately restoring the original text, owns the reference from then on.
				if (before) {
					if (
						before.revision !== 1 ||
						before.automatic !== automatic ||
						before.source !== data.source ||
						before.category !== data.category ||
						before.label !== data.label ||
						before.occurred_at.getTime() !== Date.parse(data.occurred_at)
					)
						return { error: "conflict" };
					return { value: { result: "replayed", marker: display(before) } };
				}
			}
			const row = (
				await client.query<Stored>(
					`insert into site_markers(site_id,occurred_at,category,label,source,automatic,revision,reference_hash)
 values($1,$2,$3,$4,$5,$6,1,$7) returning ${publish("$8")}`,
					[
						siteId,
						data.occurred_at,
						data.category,
						data.label,
						data.source,
						automatic,
						hash,
						zone,
					],
				)
			).rows[0];
			if (!row) throw Error("Missing marker after insert");
			return { value: { result: "created", marker: display(row) } };
		}
		const key = [siteId, request.id];
		const current = (
			await client.query<{ revision: number; receipt: boolean }>(
				"select revision,reference_hash is not null as receipt from site_markers where site_id=$1 and id=$2 and occurred_at is not null",
				key,
			)
		).rows[0];
		if (!current) return { error: "not_found" };
		if (current.revision !== request.revision) return { error: "conflict" };
		if (request.op === "remove") {
			await client.query(
				current.receipt
					? `update site_markers set occurred_at=null,category=null,label=null,source=null,automatic=null,revision=null
 where site_id=$1 and id=$2`
					: "delete from site_markers where site_id=$1 and id=$2",
				key,
			);
			return { value: { result: "removed" } };
		}
		if (current.revision === 2147483647) return { error: "conflict" };
		const { data } = request;
		const row = (
			await client.query<Stored>(
				`update site_markers set occurred_at=$3,category=$4,label=$5,source=$6,revision=revision+1
 where site_id=$1 and id=$2 returning ${publish("$7")}`,
				[
					...key,
					data.occurred_at,
					data.category,
					data.label,
					data.source,
					zone,
				],
			)
		).rows[0];
		if (!row) throw Error("Missing marker after edit");
		return { value: { result: "updated", marker: display(row) } };
	});
}

type Window = {
	from: string;
	to: string;
	limit: number;
	cursor?: string | undefined;
};
type Page = Pick<Window, "from" | "to"> & {
	site_id: string;
	time_zone: string;
	markers: SiteMarker[];
	next_cursor: string | null;
};
// Bind pagination to this site, zone and inclusive calendar dates. Load the
// cursor by site as well, so no client-supplied timestamp enters the query.
export function listMarkers(
	pool: pg.Pool,
	siteId: string,
	{ from, to, limit, cursor }: Window,
) {
	return transaction<Page>(
		pool,
		siteId,
		false,
		async (client, { time_zone }) => {
			const next = (row: SiteMarker) =>
				`${row.id}.${digest([siteId, time_zone, from, to, row.occurred_at].join("|")).toString("base64url")}`;
			let after: SiteMarker | undefined;
			if (cursor) {
				const prev = (
					await client.query<Stored>(
						`select ${publish("$3")} from site_markers where site_id=$1 and id=$2 and occurred_at is not null`,
						[siteId, cursor.split(".")[0], time_zone],
					)
				).rows[0];
				if (!prev || next(display(prev)) !== cursor)
					return { error: "bad_request" };
				after = display(prev);
			}
			// The coarse UTC bounds keep the site-time index useful. Recheck each
			// local date to include both folds at a repeated midnight.
			const rows = await client.query<Stored>(
				`select ${publish("$2")} from site_markers where site_id=$1
 and occurred_at >= (($3::date-1)::timestamp at time zone 'UTC')
 and occurred_at < (($4::date+2)::timestamp at time zone 'UTC')
 and (occurred_at at time zone $2)::date between $3::date and $4::date
 and (occurred_at,id) > ($5::timestamptz,$6::uuid)
 order by occurred_at,id limit $7`,
				[
					siteId,
					time_zone,
					from,
					to,
					after?.occurred_at ?? "-infinity",
					after?.id ?? siteId,
					limit + 1,
				],
			);
			const markers = rows.rows.slice(0, limit).map(display);
			const last = markers.at(-1);
			return {
				value: {
					site_id: siteId,
					time_zone,
					from,
					to,
					markers,
					next_cursor: rows.rows.length > limit && last ? next(last) : null,
				},
			};
		},
	);
}
