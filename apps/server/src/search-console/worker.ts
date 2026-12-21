import { previousSearchDays } from "@folkstats/core";
import type pg from "pg";
import {
	type Context,
	locked,
	ScopeError,
	type Snapshot,
	unseal,
} from "../store/pg-search-console.js";
import {
	AI_START,
	analytics,
	delay,
	Refused,
	type Slice,
	shift,
	today,
} from "./analytics.js";
import { inspect } from "./provider.js";

type Range = { from: string; to: string };
type Run = {
	automatic: boolean;
	generation: string;
	revision: string;
	from_day: string | null;
	to_day: string | null;
	next_day: string | null;
	state: string;
	scheduled_day: string | null;
	attempts: number;
	failure: string | null;
	retry_at: Date | null;
	last_success: Date | null;
	claimed_until: Date | null;
};
type DB = pg.PoolClient;
export class TermsUnavailable extends Error {}
const clock = (ctx: Context) => today(ctx.now());
function period({ from, to }: Range, date: string) {
	if (from > to || to >= date || from < shift(date, -486))
		throw new ScopeError();
}
function approved(s: Snapshot, revision: string) {
	if (
		!s.valid ||
		!s.row ||
		s.row.state !== "connected" ||
		s.row.revision !== revision
	)
		throw new ScopeError();
	return s.row;
}
async function load(db: DB, id: string, connection: string) {
	return (
		await db.query<Run>(
			`select automatic,generation,revision,from_day::text,to_day::text,next_day::text,scheduled_day::text,
 state,attempts,failure,retry_at,last_success,claimed_until from search_runs where site_id=$1 and connection_id=$2`,
			[id, connection],
		)
	).rows[0];
}
export async function syncStatus(ctx: Context, id: string) {
	return locked(ctx.pool, id, async (db, s) => {
		const row = s.row,
			connection = row?.connection_id ?? null;
		const run = connection ? await load(db, id, connection) : undefined;
		const retained = (
			await db.query<{ connection_id: string }>(
				`select connection_id from search_runs where site_id=$1 and connection_id is distinct from $2 and exists(select from search_days d where d.site_id=search_runs.site_id and d.connection_id=search_runs.connection_id) order by connection_id`,
				[id, connection],
			)
		).rows.map((r) => r.connection_id);
		const pending =
			connection && s.valid
				? (
						await db.query<{ day: string }>(
							`select day::date::text from search_runs r cross join lateral generate_series($3::date::timestamp,$4::date::timestamp,'1 day'::interval) d(day)
 where r.site_id=$1 and r.connection_id=$2 and r.pending @> day::date order by day`,
							[id, connection, shift(clock(ctx), -486), clock(ctx)],
						)
					).rows.map((r) => r.day)
				: [];
		const slices =
			connection && s.valid
				? (
						await db.query<{
							day: string;
							scope: string;
							coverage: string;
							capped: boolean;
							redacted: number;
						}>(
							`select day::text,scope,coverage,capped,redacted from search_days where site_id=$1 and connection_id=$2 and property=$3 order by day,scope`,
							[id, connection, s.property],
						)
					).rows
				: [];
		const latest =
			slices
				.filter(
					(v) =>
						v.scope === "overall" &&
						v.coverage === "reported" &&
						!pending.includes(v.day),
				)
				.at(-1)?.day ?? null;
		const date = clock(ctx);
		const stale =
			!!row &&
			(!s.valid ||
				row.state !== "connected" ||
				(!!run && run.revision !== row.revision));
		return {
			site_id: id,
			property: s.property,
			connection_id: connection,
			pending_days: pending,
			retained,
			revision: row?.revision ?? null,
			today: date,
			schedule: s.schedule,
			refresh_days: s.refreshDays,
			state: !connection
				? "disconnected"
				: stale
					? "blocked"
					: (run?.state ?? "idle"),
			from: run?.from_day ?? null,
			to: run?.to_day ?? null,
			next_day: run?.next_day ?? null,
			failure: run?.failure ?? (stale ? "check_grant" : null),
			last_success: run?.last_success?.toISOString() ?? null,
			retry_at: run?.retry_at?.toISOString() ?? null,
			data_through: latest,
			delay_days: latest
				? Math.round((Date.parse(date) - Date.parse(latest)) / 86400000)
				: null,
			slices,
		};
	});
}
async function start(
	db: DB,
	s: Snapshot,
	id: string,
	revision: string,
	date: string,
	range: Range | undefined,
	at: Date,
	scheduled = false,
) {
	const row = approved(s, revision);
	const from = range?.from ?? shift(date, -s.refreshDays),
		to = range?.to ?? shift(date, -1);
	period({ from, to }, date);
	const run = await load(db, id, row.connection_id);
	if (run?.retry_at && run.retry_at > at) return;
	if (run?.claimed_until && run.claimed_until > at) throw new ScopeError();
	if (run && run.revision === revision) {
		if (
			(!run.automatic || s.schedule === "daily") &&
			(run.state === "queued" || run.state === "waiting")
		) {
			if (run.from_day !== from || run.to_day !== to) throw new ScopeError();
			return;
		}
		if (
			scheduled &&
			(s.schedule !== "daily" ||
				run.state === "paused" ||
				run.scheduled_day === date)
		)
			return;
	}
	await db.query(
		`insert into search_runs(site_id,connection_id,property,revision,from_day,to_day,next_day,state,touched_at,scheduled_day,pending,automatic)
 values($1,$2,$3,$4,$5,$6,$5,'queued',$7,$8,datemultirange(daterange($5,$6,'[]')),$8::date is not null)
 on conflict(site_id,connection_id) do update set revision=excluded.revision,from_day=excluded.from_day,to_day=excluded.to_day,next_day=excluded.next_day,
 state='queued',failure=null,retry_at=null,attempts=0,generation=gen_random_uuid(),claimed_until=null,touched_at=excluded.touched_at,
 automatic=excluded.automatic,pending=(search_runs.pending + excluded.pending) * datemultirange(daterange($9,null,'[)')),
 scheduled_day=coalesce(excluded.scheduled_day,search_runs.scheduled_day)`,
		[
			id,
			row.connection_id,
			row.property,
			revision,
			from,
			to,
			at,
			scheduled ? date : null,
			shift(date, -486),
		],
	);
}
export async function queueSync(
	ctx: Context,
	id: string,
	revision: string,
	range?: Range,
) {
	await locked(ctx.pool, id, async (db, s) => {
		await ctx.policy?.checkOwner();
		await start(db, s, id, revision, clock(ctx), range, ctx.now());
	});
	return syncStatus(ctx, id);
}
export async function removeSync(ctx: Context, id: string, connection: string) {
	await locked(ctx.pool, id, async (db, s) => {
		await ctx.policy?.checkOwner();
		if (s.row?.connection_id === connection) {
			// Freeze automatic imports even when a worker had already claimed the day.
			await db.query(
				`insert into search_runs(site_id,connection_id,property,revision,state,touched_at) values ($1,$2,$3,$4,'paused',$5)
 on conflict(site_id,connection_id) do update set state='paused',pending='{}',automatic=false,from_day=null,to_day=null,next_day=null,claimed_until=null,
 failure=null,last_success=null,generation=gen_random_uuid(),touched_at=excluded.touched_at`,
				[id, connection, s.row.property, s.row.revision, ctx.now()],
			);
			await db.query(
				"delete from search_days where site_id=$1 and connection_id=$2",
				[id, connection],
			);
		} else if (
			!(
				await db.query(
					"delete from search_runs where site_id=$1 and connection_id=$2",
					[id, connection],
				)
			).rowCount
		)
			throw new ScopeError();
	});
	return syncStatus(ctx, id);
}
type Action = "preview" | "terms" | "day";
async function claim(
	ctx: Context,
	id: string,
	revision: string,
	action: Action,
) {
	return locked(ctx.pool, id, async (db, s) => {
		const row = approved(s, revision);
		if (action === "terms" && s.mode !== "extended")
			throw new TermsUnavailable();
		const at = ctx.now(),
			connection = row.connection_id;
		const run = await load(db, id, connection);
		if (
			(run?.retry_at && run.retry_at > at) ||
			(run?.claimed_until && run.claimed_until > at)
		)
			throw new ScopeError();
		if (
			action === "day" &&
			(!run?.next_day ||
				(run.automatic && s.schedule !== "daily") ||
				run.revision !== revision ||
				!["queued", "waiting"].includes(run.state))
		)
			throw new ScopeError();
		// One short-lived claim guards each provider operation across replicas.
		const generation = (
			await db.query<{ generation: string }>(
				`insert into search_runs(site_id,connection_id,property,revision,claimed_until,touched_at)
 values ($1,$2,$3,$4,$5,$6) on conflict(site_id,connection_id) do update set generation=gen_random_uuid(),claimed_until=excluded.claimed_until,touched_at=excluded.touched_at returning generation`,
				[
					id,
					connection,
					row.property,
					revision,
					new Date(at.getTime() + 90000),
					at,
				],
			)
		).rows[0]?.generation;
		if (!generation) throw new ScopeError();
		return { row, s, run, generation };
	});
}
type Claim = Awaited<ReturnType<typeof claim>>;
async function checked<T>(
	ctx: Context,
	id: string,
	c: Claim,
	work: (db: DB, s: Snapshot) => Promise<T>,
) {
	return locked(ctx.pool, id, async (db, s) => {
		const row = approved(s, c.row.revision);
		if (
			s.stamp !== c.s.stamp ||
			row.connection_id !== c.row.connection_id ||
			(await load(db, id, row.connection_id))?.generation !== c.generation
		)
			throw new ScopeError();
		if (row.observation !== c.row.observation && row.state !== "connected")
			throw new ScopeError();
		// Include failures. A provider denial observed after authority expired
		// must not overwrite a working grant. Check after any site lock wait.
		await ctx.policy?.check(id, row.property, db);
		return work(db, s);
	});
}
async function saveDay(
	db: DB,
	id: string,
	c: Claim,
	slices: Slice[],
	at: Date,
) {
	const day = c.run?.next_day,
		connection = c.row.connection_id;
	if (!day || !c.run || day < shift(today(at), -486)) throw new ScopeError();
	for (const slice of slices) {
		await db.query(
			`insert into search_days(site_id,connection_id,property,day,scope,aggregation,coverage,fetched_at,total,pages,redacted,capped)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
 on conflict(site_id,connection_id,day,scope) do update set aggregation=excluded.aggregation,coverage=excluded.coverage,
 fetched_at=excluded.fetched_at,total=excluded.total,pages=excluded.pages,redacted=excluded.redacted,capped=excluded.capped`,
			[
				id,
				connection,
				c.row.property,
				day,
				slice.scope,
				slice.aggregation,
				slice.coverage,
				at,
				slice.total,
				JSON.stringify(slice.pages),
				slice.redacted,
				slice.capped,
			],
		);
	}
	const done = c.run.to_day === day;
	await db.query(
		`update search_runs set claimed_until=null,next_day=$3,state=$4,pending=case when $3::date is null then pending - datemultirange(daterange(from_day,to_day,'[]')) else pending end,last_success=case when $3::date is null then $5 else last_success end,
 touched_at=$5,attempts=0,failure=null,retry_at=null where site_id=$1 and connection_id=$2`,
		[id, connection, done ? null : shift(day, 1), done ? "done" : "queued", at],
	);
}
async function execute<T>(
	ctx: Context,
	id: string,
	revision: string,
	action: Action,
	work: (api: ReturnType<typeof analytics>, c: Claim) => Promise<T>,
	save?: (db: DB, c: Claim, answer: T) => Promise<void>,
) {
	const c = await claim(ctx, id, revision, action);
	const row = c.row;
	let retry = 0;
	const send = async (request: Request) => {
		// Each page gets a fresh boundary check. No transaction spans network I/O.
		await checked(ctx, id, c, async () => undefined);
		const result = await (ctx.send ?? fetch)(request);
		retry = Math.max(
			retry,
			delay(result.headers.get("retry-after"), ctx.now()),
		);
		return result;
	};
	let answer: T;
	try {
		const key = unseal(id, row, ctx);
		if (!key) throw new Refused("locked");
		const grant = await inspect(key, row.property, send, ctx.now(), ctx.oauth);
		if (grant.state !== "connected") throw new Refused(grant.state);
		answer = await work(
			analytics(
				{ property: row.property, hosts: c.s.hosts, excluded: c.s.excluded },
				send,
				grant.token,
				ctx.now,
			),
			c,
		);
	} catch (e) {
		const err = e instanceof Refused ? e : new Refused("unreachable");
		await checked(ctx, id, c, async (db) => {
			const attempts = (c.run?.attempts ?? 0) + 1;
			const quota = err.reason === "quota";
			const retryable = quota || err.reason === "unreachable";
			const wait = quota
				? attempts === 1
					? 900000
					: 86400000
				: 30000 * 2 ** Math.min(attempts, 6);
			const at = ctx.now();
			const until = retryable
				? new Date(
						at.getTime() +
							Math.max(
								wait + Math.floor(Math.random() * 5000),
								retry,
								err.retry,
							),
					)
				: null;
			const state =
				action === "day"
					? retryable && attempts < 3
						? "waiting"
						: "failed"
					: (c.run?.state ?? "idle");
			await db.query(
				`update search_runs set failure=$3,attempts=$4,state=$5,retry_at=$6,claimed_until=null,touched_at=$7 where site_id=$1 and connection_id=$2`,
				[id, row.connection_id, err.reason, attempts, state, until, at],
			);
			if (["denied", "expired_or_revoked"].includes(err.reason))
				await db.query(
					"update search_console_connections set state=$2,checked_at=$3 where site_id=$1",
					[id, err.reason, at],
				);
		});
		throw err;
	}

	await checked(ctx, id, c, async (db) => {
		if (save) await save(db, c, answer);
		else
			await db.query(
				"update search_runs set claimed_until=null where site_id=$1 and connection_id=$2",
				[id, row.connection_id],
			);
		await db.query(
			"update search_console_connections set state='connected',checked_at=$2 where site_id=$1",
			[id, ctx.now()],
		);
	});
	return answer;
}
export async function preview(
	ctx: Context,
	id: string,
	revision: string,
	r: Range,
) {
	const date = clock(ctx);
	period(r, date);
	return execute(ctx, id, revision, "preview", async (api, c) => ({
		site_id: id,
		property: c.row.property,
		...r,
		today: date,
		ai_available_from: AI_START,
		overall: await api.dates(r.from, r.to, "overall"),
		generativeAi: await api.dates(r.from, r.to, "generativeAi"),
	}));
}
type Term = { term: string; clicks: number | null; impressions: number | null };
function termChanges(current: Term[], previous: Term[]) {
	const recent = new Map(current.map((t) => [t.term, t]));
	const old = new Map(previous.map((t) => [t.term, t]));
	const labels = new Set([...recent.keys(), ...old.keys()]);
	return Array.from(labels, (term) => {
		const a = recent.get(term),
			b = old.get(term);
		if (
			a?.clicks == null ||
			b?.clicks == null ||
			a.impressions == null ||
			b.impressions == null
		)
			return { term, click_change: null, trend: "unknown" };
		if (Math.min(a.impressions, b.impressions) < 100)
			return { term, click_change: null, trend: "low_volume" };
		const delta = a.clicks - b.clicks;
		return {
			term,
			click_change: delta,
			trend: delta > 0 ? "rising" : delta < 0 ? "falling" : "steady",
		};
	});
}

export async function terms(
	ctx: Context,
	id: string,
	revision: string,
	r: Range,
	compare = false,
) {
	const date = clock(ctx);
	period(r, date);
	if (shift(r.from, 30) < r.to) throw new ScopeError();
	const earlier = compare ? previousSearchDays(r.from, r.to) : null;
	if (earlier) period(earlier, date);
	return execute(ctx, id, revision, "terms", async (api, c) => {
		const read = async (window: Range) => ({
			site_id: id,
			property: c.row.property,
			...window,
			...(await api.terms(window.from, window.to)),
		});
		const current = await read(r);
		if (!earlier) return current;
		const previous = await read(earlier);
		return {
			...current,
			previous,
			comparisons: termChanges(current.terms, previous.terms),
		};
	});
}
// #63 handles process failure. Durable per-grant checkpoints handle the
// provider's load windows and an interrupted day, one day per worker turn.
export async function tick(ctx: Context) {
	const at = ctx.now(),
		date = clock(ctx);
	await ctx.pool.query(
		`update search_runs r set state='paused',generation=gen_random_uuid(),claimed_until=null from sites s where r.site_id=s.id and r.automatic and r.state in ('queued','waiting') and s.settings->'search_console'->>'schedule' is distinct from 'daily'`,
	);
	await ctx.pool.query("delete from search_days where day<$1", [
		shift(date, -486),
	]);
	await ctx.pool.query(
		`delete from search_runs r where touched_at<$1 and not exists(select from search_console_connections g where g.site_id=r.site_id and g.connection_id=r.connection_id)`,
		[new Date(at.getTime() - 486 * 86400000)],
	);
	// Filter stale grants before applying LIMIT, so eight conflicting domains
	// cannot starve the next eligible site. The locked guard repeats the check.
	const eligible = (
		await ctx.pool.query<{ id: string; revision: string; due: boolean }>(
			`select s.id,g.revision,
 (r.state in ('queued','waiting') and r.revision=g.revision) is true as due
 from search_console_connections g join sites s on s.id=g.site_id left join search_runs r on r.site_id=g.site_id and r.connection_id=g.connection_id
 where s.archived_at is null and g.state='connected'
 and s.settings->'search_console'->>'property'=g.property
 and g.hostnames=array(select hostname::text from site_hostnames where site_id=s.id order by hostname collate "C")
 and (g.property not like 'sc-domain:%' or not exists(
   select from site_hostnames h where h.site_id<>s.id and h.hostname like '%.' || substr(g.property,11)))
 and (r.retry_at is null or r.retry_at<=$1) and (r.claimed_until is null or r.claimed_until<=$1)
 and ((r.state in ('queued','waiting') and r.revision=g.revision) or (
 s.settings->'search_console'->>'schedule'='daily' and r.state is distinct from 'paused' and r.scheduled_day is distinct from $2))
 order by r.touched_at nulls first,s.id limit 8`,
			[at, date],
		)
	).rows;
	for (const { id, revision, due } of eligible) {
		try {
			if (!due)
				await locked(ctx.pool, id, async (db, s) => {
					if (s.schedule !== "daily") throw new ScopeError();
					await start(db, s, id, revision, date, undefined, at, true);
				});
			await execute(
				ctx,
				id,
				revision,
				"day",
				async (api, c) => {
					const d = c.run?.next_day;
					if (!d || d < shift(date, -486)) throw new Refused("malformed");
					return [
						await api.slice(d, "overall"),
						await api.slice(d, "generativeAi"),
					];
				},
				(db, c, answer) => saveDay(db, id, c, answer, ctx.now()),
			);
			return;
		} catch (error) {
			if (error instanceof Refused) return;
			if (!(error instanceof ScopeError)) throw error;
		}
	}
}
