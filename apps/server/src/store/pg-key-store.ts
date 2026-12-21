import { IDENTIFY_PREVIOUS_SECRET_MS } from "@folkstats/core";
import type pg from "pg";
import { SCOPES, type Scope } from "../auth/keys.js";
import type { Sealed } from "../auth/secret-box.js";
import {
	type ApiKey,
	KeyCreatorRevokedError,
	KeyIdTakenError,
	type KeyStore,
	type NewApiKey,
	type SealedSiteSecrets,
	type StoredApiKey,
	type StoredIdentifySecret,
} from "./key-store.js";

/** A key's last use is written at most this often. */
const USED_EVERY_SECONDS = 60;

type KeyRow = {
	id: string;
	name: string;
	key_hash: Buffer;
	scopes: string[];
	site_id: string | null;
	created_by_key_id: string | null;
	created_at: Date;
	last_used_at: Date | null;
	revoked_at: Date | null;
};

const COLUMNS =
	"id, name, scopes, site_id, created_by_key_id, created_at, last_used_at, revoked_at";

/** Only the scopes that exist, in their fixed order. The table's check allows no other. */
function scopesOf(stored: string[]): Scope[] {
	return SCOPES.filter((scope) => stored.includes(scope));
}

function toKey(row: Omit<KeyRow, "key_hash">): ApiKey {
	return {
		id: row.id,
		name: row.name,
		scopes: scopesOf(row.scopes),
		siteId: row.site_id,
		createdByKeyId: row.created_by_key_id,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
		revokedAt: row.revoked_at,
	};
}

/** API keys and identify secrets in Postgres, `db/migrations/0013_api_keys.sql`. */
export class PgKeyStore implements KeyStore {
	constructor(
		private readonly pool: pg.Pool,
		// Optional hosted policy runs in the same transaction as the grant.
		private readonly beforeCreate?: (
			client: pg.PoolClient,
			input: NewApiKey,
		) => Promise<void>,
	) {}

	async createKey(input: NewApiKey, now: Date): Promise<ApiKey> {
		const client = await this.pool.connect();
		try {
			await client.query("begin");
			if (input.createdByKeyId !== null) {
				// The maker must be live. `for share` makes a revoke of it wait for
				// this transaction, and makes this one wait for a revoke already
				// running, which then finds the maker revoked. So a key is never
				// made by a key that a revoke has already walked past.
				const maker = await client.query(
					"select 1 from api_keys where id = $1 and revoked_at is null for share",
					[input.createdByKeyId],
				);
				if ((maker.rowCount ?? 0) === 0) throw new KeyCreatorRevokedError();
			}
			if (this.beforeCreate) await this.beforeCreate(client, input);
			const result = await client.query<KeyRow>(
				`insert into api_keys (id, name, key_hash, scopes, site_id, created_by_key_id, created_at) values ($1, $2, $3, $4, $5, $6, $7) returning ${COLUMNS}`,
				[
					input.id,
					input.name,
					input.keyHash,
					input.scopes,
					input.siteId,
					input.createdByKeyId,
					now,
				],
			);
			await client.query("commit");
			return toKey(result.rows[0] as KeyRow);
		} catch (error) {
			await client.query("rollback").catch(() => {});
			// 23505 on the primary key: another key holds this id.
			if (
				(error as { code?: string }).code === "23505" &&
				(error as { constraint?: string }).constraint === "api_keys_pkey"
			) {
				throw new KeyIdTakenError();
			}
			throw error;
		} finally {
			client.release();
		}
	}

	async findKey(id: string): Promise<StoredApiKey | null> {
		const result = await this.pool.query<KeyRow>(
			`select ${COLUMNS}, key_hash from api_keys where id = $1`,
			[id],
		);
		const row = result.rows[0];
		if (row === undefined) return null;
		return { ...toKey(row), keyHash: row.key_hash };
	}

	async markKeyUsed(id: string, now: Date): Promise<void> {
		// The condition is in the statement too, so two requests at once write once.
		await this.pool.query(
			`update api_keys set last_used_at = $2 where id = $1 and (last_used_at is null or last_used_at <= $2::timestamptz - make_interval(secs => ${USED_EVERY_SECONDS}))`,
			[id, now],
		);
	}

	async listKeys(onlySite: string | null): Promise<ApiKey[]> {
		const result =
			onlySite === null
				? await this.pool.query<KeyRow>(
						`select ${COLUMNS} from api_keys order by created_at desc, id`,
					)
				: await this.pool.query<KeyRow>(
						`select ${COLUMNS} from api_keys where site_id = $1 order by created_at desc, id`,
						[onlySite],
					);
		return result.rows.map(toKey);
	}

	async revokeKey(
		id: string,
		now: Date,
	): Promise<{ key: ApiKey; revoked: number } | null> {
		const client = await this.pool.connect();
		try {
			await client.query("begin");
			// The key first, under a lock, so a key it is making at this moment
			// either is stored before the walk below or finds it revoked.
			const target = await client.query(
				"select id from api_keys where id = $1 for update",
				[id],
			);
			if ((target.rowCount ?? 0) === 0) {
				await client.query("rollback");
				return null;
			}
			// The key and every key made by one in the tree, revoked if live. Each
			// pass reads what is committed by then, so the walk runs again until
			// a pass revokes nothing, which also takes in a key that a key of the
			// tree made while this ran.
			let revoked = 0;
			for (;;) {
				const pass = await client.query(
					`with recursive tree as (
						select id from api_keys where id = $1
						union
						select k.id from api_keys k join tree t on k.created_by_key_id = t.id
					)
					update api_keys set revoked_at = $2
					where id in (select id from tree) and revoked_at is null`,
					[id, now],
				);
				const count = pass.rowCount ?? 0;
				if (count === 0) break;
				revoked += count;
			}
			const result = await client.query<KeyRow>(
				`select ${COLUMNS} from api_keys where id = $1`,
				[id],
			);
			await client.query("commit");
			return { key: toKey(result.rows[0] as KeyRow), revoked };
		} catch (error) {
			await client.query("rollback").catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async setIdentifySecret(
		siteId: string,
		sealed: Sealed,
		now: Date,
		options?: { previous?: "keep" | "drop" },
	): Promise<{
		rotatedAt: Date;
		replaced: boolean;
		previousUntil: Date | null;
	}> {
		// The `earlier` row is read from the snapshot before the insert, so it
		// says whether a secret was there and is now replaced. On a rotation the
		// current secret becomes the previous one, which checks a proof until
		// 24 hours after the rotation (#83). A rotation that drops the previous
		// secret clears all five columns instead, so nothing checks a proof but
		// the new secret (the review of #83).
		const drop = options?.previous === "drop";
		const result = await this.pool.query<{
			rotated_at: Date;
			replaced: boolean;
			previous_until: Date | null;
		}>(
			`with earlier as (select 1 from site_identify_secrets where site_id = $1)
			insert into site_identify_secrets (site_id, ciphertext, nonce, tag, key_version, created_at, rotated_at)
			values ($1, $2, $3, $4, $5, $6, $6)
			on conflict (site_id) do update set
				previous_ciphertext = case when $8 then null else site_identify_secrets.ciphertext end,
				previous_nonce = case when $8 then null else site_identify_secrets.nonce end,
				previous_tag = case when $8 then null else site_identify_secrets.tag end,
				previous_key_version = case when $8 then null else site_identify_secrets.key_version end,
				previous_until = case when $8 then null else $7::timestamptz end,
				ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag, key_version = excluded.key_version, rotated_at = excluded.rotated_at
			returning rotated_at, exists (select 1 from earlier) as replaced, previous_until`,
			[
				siteId,
				sealed.ciphertext,
				sealed.nonce,
				sealed.tag,
				sealed.keyVersion,
				now,
				new Date(now.getTime() + IDENTIFY_PREVIOUS_SECRET_MS),
				drop,
			],
		);
		const row = result.rows[0] as {
			rotated_at: Date;
			replaced: boolean;
			previous_until: Date | null;
		};
		return {
			rotatedAt: row.rotated_at,
			replaced: row.replaced,
			previousUntil: row.previous_until,
		};
	}

	async getIdentifySecret(
		siteId: string,
		now?: Date,
	): Promise<StoredIdentifySecret | null> {
		const result = await this.pool.query<{
			ciphertext: Buffer;
			nonce: Buffer;
			tag: Buffer;
			key_version: number;
			rotated_at: Date;
			previous_ciphertext: Buffer | null;
			previous_nonce: Buffer | null;
			previous_tag: Buffer | null;
			previous_key_version: number | null;
			previous_until: Date | null;
		}>(
			`select ciphertext, nonce, tag, key_version, rotated_at,
				previous_ciphertext, previous_nonce, previous_tag, previous_key_version, previous_until
			from site_identify_secrets where site_id = $1`,
			[siteId],
		);
		const row = result.rows[0];
		if (row === undefined) return null;
		// A previous secret whose time is over checks nothing, so it is removed
		// rather than kept sealed until the next rotation. The condition is
		// checked again in the statement, so a rotation that came meanwhile and
		// set a new previous secret is left alone.
		if (
			now !== undefined &&
			row.previous_until !== null &&
			now >= row.previous_until
		) {
			await this.pool.query(
				`update site_identify_secrets set previous_ciphertext = null, previous_nonce = null,
					previous_tag = null, previous_key_version = null, previous_until = null
				where site_id = $1 and previous_until <= $2`,
				[siteId, now],
			);
			row.previous_ciphertext = null;
			row.previous_nonce = null;
			row.previous_tag = null;
			row.previous_key_version = null;
			row.previous_until = null;
		}
		return {
			ciphertext: row.ciphertext,
			nonce: row.nonce,
			tag: row.tag,
			keyVersion: row.key_version,
			rotatedAt: row.rotated_at,
			// The migration's check holds all five together or none.
			previous:
				row.previous_ciphertext === null ||
				row.previous_nonce === null ||
				row.previous_tag === null ||
				row.previous_key_version === null ||
				row.previous_until === null
					? null
					: {
							ciphertext: row.previous_ciphertext,
							nonce: row.previous_nonce,
							tag: row.previous_tag,
							keyVersion: row.previous_key_version,
							until: row.previous_until,
						},
		};
	}

	async listIdentifySecrets(now: Date): Promise<SealedSiteSecrets[]> {
		// One statement, so the secrets and the slugs are one snapshot. A
		// previous secret whose time is over is read as null and left in the
		// row, because a check writes nothing. The migration's check holds its
		// five columns together or none.
		const result = await this.pool.query<{
			site_id: string;
			slug: string;
			ciphertext: Buffer;
			nonce: Buffer;
			tag: Buffer;
			key_version: number;
			previous_ciphertext: Buffer | null;
			previous_nonce: Buffer | null;
			previous_tag: Buffer | null;
			previous_key_version: number | null;
		}>(
			`select s.id as site_id, s.slug, i.ciphertext, i.nonce, i.tag, i.key_version,
				case when i.previous_until > $1 then i.previous_ciphertext end as previous_ciphertext,
				case when i.previous_until > $1 then i.previous_nonce end as previous_nonce,
				case when i.previous_until > $1 then i.previous_tag end as previous_tag,
				case when i.previous_until > $1 then i.previous_key_version end as previous_key_version
			from site_identify_secrets i join sites s on s.id = i.site_id
			order by s.slug`,
			[now],
		);
		return result.rows.map((row) => ({
			siteId: row.site_id,
			slug: row.slug,
			current: {
				ciphertext: row.ciphertext,
				nonce: row.nonce,
				tag: row.tag,
				keyVersion: row.key_version,
			},
			previous:
				row.previous_ciphertext === null ||
				row.previous_nonce === null ||
				row.previous_tag === null ||
				row.previous_key_version === null
					? null
					: {
							ciphertext: row.previous_ciphertext,
							nonce: row.previous_nonce,
							tag: row.previous_tag,
							keyVersion: row.previous_key_version,
						},
		}));
	}
}
