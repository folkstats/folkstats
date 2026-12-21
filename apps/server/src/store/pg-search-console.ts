import { randomUUID } from "node:crypto";
import {
	type SEARCH_STATES,
	searchConsoleSchema,
	searchPropertyHost,
} from "@folkstats/core";
import type pg from "pg";
import type { Sealed, SecretBox } from "../auth/secret-box.js";
import {
	type GoogleOAuthClient,
	type OAuthCredential,
	oauthCredentialSchema,
} from "../search-console/oauth-client.js";
import {
	type Credential,
	credentialSchema,
	inspect,
	type Sender,
} from "../search-console/provider.js";

export type SearchOptions = {
	pool: pg.Pool;
	send?: Sender;
	oauth?: GoogleOAuthClient;
};
export interface SearchPolicy {
	readonly serviceAccounts: boolean;
	checkOwner(): Promise<void>;
	readonly reselectAfterDisconnect: boolean;
	check(site: string, property: string, locked?: pg.PoolClient): Promise<void>;
}
export type Context = SearchOptions & {
	box: SecretBox;
	now: () => Date;
	policy?: SearchPolicy;
};
type Selection = { property: string; hosts: string[]; revision: string | null };
type State = (typeof SEARCH_STATES)[number];
type Row = Sealed & {
	property: string;
	hostnames: string[];
	revision: string;
	observation?: string;
	connection_id: string;
	state: State;
	checked_at: Date;
};
export type Snapshot = {
	slug: string;
	canStart: boolean;
	mode: string;
	excluded: string[];
	schedule: "manual" | "daily";
	refreshDays: number;
	property: string | null;
	hosts: string[];
	row: Row | undefined;
	valid: boolean;
	stamp: string;
};
export type Status = {
	site_id: string;
	property: string | null;
	hosts: string[];
	revision: string | null;
	state: State;
	checked_at: string | null;
};
export class ScopeError extends Error {
	constructor(readonly missing = false) {
		super("Search Console unavailable");
	}
}
function same(a: string[], b: string[]) {
	return a.length === b.length && a.every((x, i) => x === b[i]);
}
function aad(
	id: string,
	row: Pick<Row, "connection_id" | "revision" | "property" | "hostnames">,
) {
	return JSON.stringify([
		"search-console",
		id,
		row.connection_id,
		row.revision,
		row.property,
		row.hostnames,
	]);
}
function stored(id: string, row: Row, box: SecretBox) {
	const raw = box.open(row, aad(id, row));
	if (!raw) return null;
	try {
		const value = JSON.parse(raw);
		return (
			credentialSchema.safeParse(value).data ??
			oauthCredentialSchema.safeParse(value).data ??
			null
		);
	} catch {
		return null;
	}
}
export function unseal(id: string, row: Row, ctx: Context) {
	const key = stored(id, row, ctx.box);
	if (ctx.policy && !ctx.policy.serviceAccounts && key?.type !== "oauth")
		return null;
	return key?.type === "oauth" && key.client_id !== ctx.oauth?.clientId
		? null
		: key;
}
async function overlapping(db: pg.PoolClient, id: string, domains: string[]) {
	if (!domains.length) return new Set<string>();
	// Prevent concurrent assignment of an overlapping child during commit.
	await db.query("lock table site_hostnames in share mode");
	const conflicts = await db.query<{ domain: string }>(
		"select domain from unnest($2::text[]) as domains(domain) where exists (select from site_hostnames where site_id<>$1 and hostname like '%.' || domain)",
		[id, domains],
	);
	return new Set(conflicts.rows.map((r) => r.domain));
}
// Short local transactions only. Both binding and revision are checked
// again after external I/O. Site edits take the same site row lock.
export async function locked<T>(
	pool: pg.Pool,
	id: string,
	work: (db: pg.PoolClient, s: Snapshot) => Promise<T>,
) {
	const db = await pool.connect();
	try {
		await db.query("begin");
		const site = (
			await db.query<{
				intent: unknown;
				slug: string;
				archived: boolean;
				stamp: string;
				mode: string;
				excluded: string[] | null;
			}>(
				"select slug,analytics_mode as mode,settings->'excluded_paths' as excluded,settings->'search_console' as intent, archived_at is not null as archived, updated_at::text as stamp from sites where id=$1 for update",
				[id],
			)
		).rows[0];
		if (!site) throw new ScopeError(true);
		const intent = searchConsoleSchema.safeParse(site.intent).data;
		const property = intent?.property ?? null;
		const host = property && searchPropertyHost(property);
		const hosts = (
			await db.query<{ hostname: string }>(
				"select hostname from site_hostnames where site_id=$1 order by hostname",
				[id],
			)
		).rows
			.map((r) => r.hostname)
			.sort();
		const row = (
			await db.query<Row>(
				'select xmin::text as observation,property,hostnames,revision,connection_id,state,checked_at,ciphertext,nonce,tag,key_version as "keyVersion" from search_console_connections where site_id=$1',
				[id],
			)
		).rows[0];
		let valid =
			!!host &&
			hosts.includes(host) &&
			!site.archived &&
			(!row || (row.property === property && same(hosts, row.hostnames)));
		if (valid && host && intent?.coverage === "domain_and_children") {
			valid = !(await overlapping(db, id, [host])).has(host);
		}
		const result = await work(db, {
			slug: site.slug,
			canStart:
				valid ||
				(!site.archived && !row && site.intent == null && hosts.length > 0),
			row,
			hosts,
			property,
			valid,
			mode: site.mode,
			excluded: site.excluded ?? [],
			schedule: intent?.schedule ?? "manual",
			refreshDays: intent?.refresh_days ?? 5,
			stamp: site.stamp,
		});
		await db.query("commit");
		return result;
	} catch (error) {
		await db.query("rollback");
		if ((error as { code?: string }).code === "23505") throw new ScopeError();
		throw error;
	} finally {
		db.release();
	}
}
function status(id: string, s: Snapshot, state?: State): Status {
	return {
		site_id: id,
		property: s.property,
		hosts: s.hosts,
		revision: s.row?.revision ?? null,
		state:
			state ?? (!s.row ? "disconnected" : s.valid ? s.row.state : "mismatch"),
		checked_at: s.row?.checked_at.toISOString() ?? null,
	};
}
export function readStatus(ctx: Context, id: string) {
	return locked(ctx.pool, id, async (_db, s) =>
		status(
			id,
			s,
			s.valid && s.row && !unseal(id, s.row, ctx) ? "locked" : undefined,
		),
	);
}
export function disconnect(ctx: Context, id: string, target: Selection) {
	return locked(ctx.pool, id, async (db, s) => {
		if (!s.row) return status(id, s);
		if (
			!same(s.row.hostnames, [...target.hosts].sort()) ||
			s.row.property !== target.property ||
			target.revision !== s.row.revision
		)
			throw new ScopeError();
		// Removing access requires a current owner but no renewed host proof.
		await ctx.policy?.checkOwner();
		await db.query("delete from search_console_connections where site_id=$1", [
			id,
		]);
		// An older first-time approval can see a null revision both before
		// and after an intervening connect and disconnect. Invalidate its stamp.
		await db.query(
			"update sites set updated_at=greatest(clock_timestamp(),updated_at + interval '1 microsecond') where id=$1",
			[id],
		);
		return status(id, { ...s, row: undefined });
	});
}
function selected(s: Snapshot, target: Selection) {
	if (
		!s.valid ||
		target.property !== s.property ||
		!same(s.hosts, [...target.hosts].sort())
	)
		throw new ScopeError();
}
async function inspectGrant(
	ctx: Context,
	id: string,
	property: string,
	key: Credential | OAuthCredential,
) {
	const send = ctx.send ?? fetch;
	const policy = ctx.policy;
	if (!policy) return inspect(key, property, send, ctx.now(), ctx.oauth);
	// inspect converts transport exceptions to "unreachable". A failed
	// authorization check must never become a stored provider observation.
	let refused = false;
	const guarded: Sender = async (req) => {
		try {
			await policy.check(id, property);
		} catch {
			refused = true;
			throw new ScopeError();
		}
		return send(req);
	};
	const result = await inspect(key, property, guarded, ctx.now(), ctx.oauth);
	if (refused) throw new ScopeError();
	await policy.check(id, property);
	return result;
}
export async function authorize(
	ctx: Context,
	id: string,
	target: Selection,
	credential?: Credential,
): Promise<Status> {
	if (credential && ctx.policy && !ctx.policy.serviceAccounts)
		throw new ScopeError();
	const before = await locked(ctx.pool, id, async (_db, s) => s);
	selected(before, target);
	const current = before.row;
	const held = current && unseal(id, current, ctx);
	const equal =
		credential && held && JSON.stringify(held) === JSON.stringify(credential);
	if (equal && current?.state === "connected") return status(id, before);
	if (
		(current?.revision ?? null) !== target.revision ||
		(!current && !credential)
	)
		throw new ScopeError();
	const key = credential ?? held;
	if (!key) return status(id, before, "locked");
	const result = await inspectGrant(ctx, id, target.property, key);
	return locked(ctx.pool, id, async (db, s) => {
		selected(s, target);
		if (before.stamp !== s.stamp || current?.revision !== s.row?.revision)
			throw new ScopeError();
		// A failed check wins over an overlapping success for the same key.
		// Compare the short-lived PostgreSQL row version, even if the clock
		// is frozen and both writes would have the same checked_at.
		if (
			result.state === "connected" &&
			current?.observation !== s.row?.observation
		)
			throw new ScopeError();
		// The previous proof can expire while waiting for the site lock.
		await ctx.policy?.check(id, target.property, db);
		const at = ctx.now();
		if (credential && !equal) {
			if (result.state !== "connected") {
				// A refused replacement must not displace the current credential.
				if (result.state === "mismatch") throw new ScopeError();
				return status(id, s, result.state);
			}
			return saveGrant(db, ctx, id, s, target.property, key, at);
		}
		if (!s.row) throw new ScopeError();
		await db.query(
			"update search_console_connections set state=$2,checked_at=$3 where site_id=$1",
			[id, result.state, at],
		);
		return status(id, {
			...s,
			row: { ...s.row, state: result.state, checked_at: at },
		});
	});
}

async function saveGrant(
	db: pg.PoolClient,
	ctx: Context,
	id: string,
	s: Snapshot,
	property: string,
	key: Credential | OAuthCredential,
	at: Date,
) {
	const binding = {
		connection_id: s.row?.connection_id ?? randomUUID(),
		revision: randomUUID(),
		property,
		hostnames: s.hosts,
	};
	const sealed = ctx.box.seal(JSON.stringify(key), aad(id, binding));
	await db.query(
		`insert into search_console_connections(site_id,property,hostnames,connection_id,revision,ciphertext,nonce,tag,key_version,checked_at,state)
 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'connected')
 on conflict(site_id) do update set revision=excluded.revision,ciphertext=excluded.ciphertext,nonce=excluded.nonce,tag=excluded.tag,key_version=excluded.key_version,checked_at=excluded.checked_at,state=excluded.state`,
		[
			id,
			binding.property,
			binding.hostnames,
			binding.connection_id,
			binding.revision,
			sealed.ciphertext,
			sealed.nonce,
			sealed.tag,
			sealed.keyVersion,
			at,
		],
	);
	return status(id, {
		...s,
		row: { ...binding, ...sealed, state: "connected", checked_at: at },
	});
}

export type OAuthStart = {
	siteId: string;
	slug: string;
	hosts: string[];
	stamp: string;
	revision: string | null;
	method: "oauth" | "service_account" | null;
	property: string | null;
	schedule: "daily" | "manual";
	refresh_days: number;
};
export function oauthStart(ctx: Context, id: string): Promise<OAuthStart> {
	return locked(ctx.pool, id, async (_db, s) => {
		if (!s.canStart) throw new ScopeError();
		return {
			siteId: id,
			slug: s.slug,
			hosts: s.hosts,
			stamp: s.stamp,
			revision: s.row?.revision ?? null,
			method: s.row ? (stored(id, s.row, ctx.box)?.type ?? null) : null,
			property: s.property,
			schedule: s.schedule,
			refresh_days: s.refreshDays,
		};
	});
}

async function matching(
	db: pg.PoolClient,
	id: string,
	s: Snapshot,
	start: OAuthStart,
	properties: string[],
	reselect: boolean,
) {
	if (
		!s.canStart ||
		start.siteId !== id ||
		start.slug !== s.slug ||
		start.schedule !== s.schedule ||
		start.refresh_days !== s.refreshDays ||
		start.stamp !== s.stamp ||
		!same(start.hosts, s.hosts) ||
		start.property !== s.property ||
		start.revision !== (s.row?.revision ?? null)
	)
		throw new ScopeError();
	// Reselection requires an explicit policy and a disconnected site. The previous
	// connection keeps its own report identity. Local intent stays authoritative.
	const fixed = s.property !== null && (!reselect || !!s.row);
	const matches = properties.filter(
		(property) =>
			(!fixed || s.property === property) &&
			s.hosts.includes(searchPropertyHost(property) ?? ""),
	);
	// locked already checked an existing property's domain coverage.
	if (fixed) return matches;
	const domains = matches
		.filter((property) => property.startsWith("sc-domain:"))
		.map((property) => property.slice(10));
	const conflicts = await overlapping(db, id, domains);
	return matches.filter(
		(property) =>
			!property.startsWith("sc-domain:") || !conflicts.has(property.slice(10)),
	);
}

export function eligibleProperties(
	ctx: Context,
	id: string,
	start: OAuthStart,
	properties: string[],
) {
	return locked(ctx.pool, id, (db, s) =>
		matching(
			db,
			id,
			s,
			start,
			properties,
			ctx.policy?.reselectAfterDisconnect === true,
		),
	);
}
export async function confirmOAuth(
	ctx: Context,
	id: string,
	start: OAuthStart,
	credential: OAuthCredential,
	choice: {
		property: string;
		schedule: "manual" | "daily";
		refresh_days: number;
	},
): Promise<Status> {
	const { property, schedule, refresh_days } = choice;
	const intent = searchConsoleSchema.safeParse({
		property,
		schedule,
		refresh_days,
		coverage: property.startsWith("sc-domain:")
			? "domain_and_children"
			: "url_prefix",
	}).data;
	if (
		!intent?.schedule ||
		!intent.refresh_days ||
		!oauthCredentialSchema.safeParse(credential).success ||
		credential.client_id !== ctx.oauth?.clientId
	)
		throw new ScopeError();
	const check = async (db: pg.PoolClient, s: Snapshot) => {
		if (
			!(
				await matching(
					db,
					id,
					s,
					start,
					[property],
					ctx.policy?.reselectAfterDisconnect === true,
				)
			).length
		)
			throw new ScopeError();
		return s.row?.observation;
	};
	const before = await locked(ctx.pool, id, check);
	const result = await inspectGrant(ctx, id, property, credential);
	return locked(ctx.pool, id, async (db, s) => {
		if (before !== (await check(db, s))) throw new ScopeError();
		await ctx.policy?.check(id, property, db);
		if (result.state !== "connected") return status(id, s, result.state);
		// The site lock guards both writes. A failed grant cannot adopt intent.
		await db.query(
			"update sites set settings=settings || $2::jsonb, updated_at=now() where id=$1",
			[id, JSON.stringify({ search_console: intent })],
		);
		return saveGrant(
			db,
			ctx,
			id,
			{ ...s, property, valid: true },
			property,
			credential,
			ctx.now(),
		);
	});
}
