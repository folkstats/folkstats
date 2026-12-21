import { createHmac } from "node:crypto";
import type { PolarSettings } from "@folkstats/core";
import { sql, type Transaction } from "kysely";
import type pg from "pg";
import type { SecretBox } from "../auth/secret-box.js";
import { polarKey } from "../polar/signature.js";
import type { NewRevenueEvent, PolarProof } from "./revenue-store.js";

export const RESULTS = [
	"recorded",
	"duplicate",
	"ignored",
	"foreign",
	"unsupported",
	"pending",
] as const;
export type Result = (typeof RESULTS)[number];
export interface Stored {
	site_id: string;
	livemode: boolean;
	scope: PolarSettings;
	revision: string;
	ciphertext: Buffer;
	nonce: Buffer;
	tag: Buffer;
	key_version: number;
	last_verified_at: Date | null;
	last_result: Result | null;
	last_problem: "pending" | "unsupported" | null;
	last_problem_at: Date | null;
}
const context = (site: string, live: boolean) =>
	`polar-webhook:${site}:${live ? "live" : "test"}`;
export function openKey(row: Stored, box: SecretBox) {
	const text = box.open(
		{
			ciphertext: row.ciphertext,
			nonce: row.nonce,
			tag: row.tag,
			keyVersion: row.key_version,
		},
		context(row.site_id, row.livemode),
	);
	return text ? polarKey(text) : null;
}
export async function connections(
	pool: pg.Pool | undefined,
	site: string,
): Promise<Stored[]> {
	if (!pool) return [];
	return (
		await pool.query<Stored>(
			`select p.* from polar_connections p join sites s on s.id=p.site_id
 where p.site_id=$1 and s.archived_at is null and s.analytics_mode='extended' and s.settings->'polar'=p.scope`,
			[site],
		)
	).rows;
}

type Change =
	| { revision: string }
	| { revision: string | null; settings: PolarSettings; secret: string };
export async function changeConnection(
	pool: pg.Pool,
	box: SecretBox,
	id: string,
	live: boolean,
	input: Change,
	siteVersion?: string,
): Promise<boolean> {
	const db = await pool.connect();
	let committed = false;
	try {
		await db.query("begin");
		await db.query("set local lock_timeout='2s'");
		await db.query("set local statement_timeout='5s'");
		// Same order as site updates. The organization lock also serializes
		// competing grants for different sites, including the first grant.
		const site = await db.query(
			`select id from sites where id=$1 and archived_at is null and analytics_mode='extended'
 and ($2::jsonb is null or settings->'polar'=$2::jsonb)
 and ($3::xid is null or xmin=$3::xid) for update`,
			[id, "settings" in input ? input.settings : null, siteVersion ?? null],
		);
		if (!site.rowCount) return false;
		const old = (
			await db.query<Stored>(
				"select * from polar_connections where site_id=$1 and livemode=$2 for update",
				[id, live],
			)
		).rows[0];
		if ((old?.revision ?? null) !== input.revision) return false;
		if (!("settings" in input)) {
			await db.query(
				"delete from polar_connections where site_id=$1 and livemode=$2",
				[id, live],
			);
		} else {
			const { settings, secret } = input,
				key = polarKey(secret);
			if (!key) return false;
			await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
				`polar:${settings.organization_id}:${live}`,
			]);
			const overlap = await db.query(
				`select 1 from polar_connections where site_id<>$1 and livemode=$2 and scope->>'organization_id'=$3
 and not ($4::boolean and (scope->>'require_site_tag')::boolean)
 and (cardinality($5::text[])=0 or jsonb_array_length(scope->'product_ids')=0 or (scope->'product_ids') ?| $5::text[]) limit 1`,
				[
					id,
					live,
					settings.organization_id,
					settings.require_site_tag,
					settings.product_ids,
				],
			);
			if (overlap.rowCount) return false;
			// HMAC over a fixed domain also identifies equivalent keys such as a
			// key zero-padded to the block size. No reusable verifier is stored.
			const fingerprint = createHmac("sha256", key)
				.update("molted-metrics:polar-owner:v1")
				.digest();
			const params = [fingerprint, id, live, settings.organization_id];
			await db.query(
				"insert into polar_secret_owners(fingerprint,site_id,livemode,organization_id) values($1,$2,$3,$4) on conflict do nothing",
				params,
			);
			if (
				!(
					await db.query(
						"select 1 from polar_secret_owners where fingerprint=$1 and site_id=$2 and livemode=$3 and organization_id=$4",
						params,
					)
				).rowCount
			)
				return false;
			if (!old || !openKey(old, box)?.equals(key)) {
				const sealed = box.seal(secret, context(id, live));
				await db.query(
					`insert into polar_connections(site_id,livemode,scope,ciphertext,nonce,tag,key_version)
 values($1,$2,$3,$4,$5,$6,$7) on conflict(site_id,livemode) do update set
 scope=excluded.scope,revision=excluded.revision,ciphertext=excluded.ciphertext,nonce=excluded.nonce,tag=excluded.tag,key_version=excluded.key_version,
 last_verified_at=null,last_result=null,last_problem=null,last_problem_at=null`,
					[
						id,
						live,
						settings,
						sealed.ciphertext,
						sealed.nonce,
						sealed.tag,
						sealed.keyVersion,
					],
				);
			}
		}
		await db.query("commit");
		committed = true;
		return true;
	} finally {
		try {
			if (!committed) await db.query("rollback");
		} finally {
			db.release();
		}
	}
}

export async function mark(
	pool: pg.Pool,
	row: Stored,
	result: Result,
	now: Date,
) {
	await pool.query(
		`update polar_connections set
 last_result=case when last_verified_at > $4 then last_result else $5 end,
 last_verified_at=greatest(last_verified_at, $4),
 last_problem=case when $5 in ('pending','unsupported') and (last_problem_at is null or last_problem_at <= $4) then $5 else last_problem end,
 last_problem_at=case when $5 in ('pending','unsupported') then greatest(last_problem_at,$4) else last_problem_at end
 where site_id=$1 and livemode=$2 and revision=$3`,
		[row.site_id, row.livemode, row.revision, now, result],
	);
}

export class PolarRefusal extends Error {
	constructor(readonly kind: "foreign" | "pending" | "stale" | "unsupported") {
		super("Polar delivery refused");
	}
}

type Trx = Transaction<Record<string, never>>;

/** Inside the money write, lock site then mode. A grant revoked during
 * parsing cannot slip a last payment through after that revocation. */
export async function guardPolar(
	trx: Trx,
	event: NewRevenueEvent,
	proof: PolarProof,
) {
	await sql`set local lock_timeout='2s'`.execute(trx);
	await sql`set local statement_timeout='5s'`.execute(trx);
	const scope = JSON.stringify(proof.scope);
	const site =
		await sql`select id from sites where id=${event.siteId} and archived_at is null and analytics_mode='extended'
 and settings->'polar'=${scope}::jsonb for share`.execute(trx);
	const row =
		await sql`select 1 from polar_connections where site_id=${event.siteId} and livemode=${event.livemode}
 and revision=${proof.revision} and scope=${scope}::jsonb for share`.execute(
			trx,
		);
	if (!site.rows.length || !row.rows.length || event.provider !== "polar")
		throw new PolarRefusal("stale");
}

/** After taking the money lock, require a signed parent for refunds. A
 * generic row can prove neither a site tag nor a provider organization. */
export async function checkPolarParent(
	trx: Trx,
	event: NewRevenueEvent,
	proof: PolarProof,
) {
	const { scope } = proof;
	const refund = event.type === "refund";
	if (refund) {
		const receipt = (
			await sql<{
				site_id: string;
				organization_id: string;
				tagged: boolean;
				refund: boolean;
			}>`select site_id,organization_id,tagged,refund from polar_receipts
 where livemode=${event.livemode} and object_id=${event.paymentObjectId}`.execute(
				trx,
			)
		).rows[0];
		if (!receipt) throw new PolarRefusal("pending");
		if (
			receipt.site_id !== event.siteId ||
			receipt.refund ||
			receipt.organization_id !== scope.organization_id ||
			(scope.require_site_tag && !receipt.tagged)
		)
			throw new PolarRefusal("foreign");
		const order =
			await sql`select 1 from revenue_events where site_id=${event.siteId} and provider='polar' and livemode=${event.livemode}
 and movement='payment' and provider_object_id=${event.paymentObjectId}
 and customer_ref=${event.customerRef} and subscription_ref is not distinct from ${event.subscriptionRef}
 and currency=${event.currency}
 and (${scope.product_ids.length}=0 or product_ref=any(${scope.product_ids}::text[]))`.execute(
				trx,
			);
		if (!order.rows.length) throw new PolarRefusal("foreign");
	}
}

// Only claim money after checking a repeat against the previous signed
// receipt. An ownership conflict rolls the entire transaction back.
export async function claimPolar(
	trx: Trx,
	event: NewRevenueEvent,
	proof: PolarProof,
) {
	const { scope } = proof;
	const refund = event.type === "refund";
	const claimed =
		await sql`insert into polar_receipts as p(site_id,livemode,organization_id,object_id,refund,tagged)
 values(${event.siteId},${event.livemode},${scope.organization_id},${event.providerObjectId},${refund},${proof.tagged})
 on conflict(livemode,object_id) do update set tagged=p.tagged or excluded.tagged
 where p.site_id=excluded.site_id and p.organization_id=excluded.organization_id and p.refund=excluded.refund returning 1`.execute(
			trx,
		);
	if (!claimed.rows.length) throw new PolarRefusal("foreign");
}

// A signed one-off records the absence of a subscription. Generic
// fills, or later signed deliveries, may not turn it into a recurring
// order. Scope the lookup to canonical Polar IDs so legacy providers
// can continue using their own references.
export async function hasPolarReceipt(trx: Trx, event: NewRevenueEvent) {
	if (
		!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
			event.providerObjectId,
		)
	)
		return false;
	const result =
		await sql`select 1 from polar_receipts where livemode=${event.livemode}
 and object_id=${event.providerObjectId} and site_id=${event.siteId}`.execute(
			trx,
		);
	return result.rows.length > 0;
}
