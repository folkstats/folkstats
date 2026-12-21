import type pg from "pg";
import type { Sealed } from "../auth/secret-box.js";
import {
	type StoredStripeSecret,
	type StripeEndpointRecord,
	type StripeSecretStore,
	VERIFIED_WRITE_EVERY_MS,
} from "./stripe-secret-store.js";

/** The Stripe signing secrets in Postgres (#29, #42), `stripe_webhook_secrets`. */
export class PgStripeSecretStore implements StripeSecretStore {
	constructor(private readonly pool: pg.Pool | pg.PoolClient) {}

	async put(
		siteId: string,
		livemode: boolean,
		sealed: Sealed,
		now: Date,
		endpoint?: StripeEndpointRecord,
	): Promise<void> {
		// A new secret is a new endpoint, so the time of the last matched
		// delivery starts again.
		await this.pool.query(
			`insert into stripe_webhook_secrets (site_id, livemode, ciphertext, nonce, tag, key_version, created_at, endpoint_id, event_types, last_verified_at)
			values ($1, $2, $3, $4, $5, $6, $7, $8, $9, null)
			on conflict (site_id, livemode) do update set
				ciphertext = excluded.ciphertext, nonce = excluded.nonce, tag = excluded.tag,
				key_version = excluded.key_version, created_at = excluded.created_at,
				endpoint_id = excluded.endpoint_id, event_types = excluded.event_types,
				last_verified_at = null, last_failed_at = null`,
			[
				siteId,
				livemode,
				sealed.ciphertext,
				sealed.nonce,
				sealed.tag,
				sealed.keyVersion,
				now,
				endpoint?.endpointId ?? null,
				endpoint === undefined ? null : [...endpoint.eventTypes],
			],
		);
	}

	async list(siteId: string): Promise<StoredStripeSecret[]> {
		const result = await this.pool.query<{
			livemode: boolean;
			ciphertext: Buffer;
			nonce: Buffer;
			tag: Buffer;
			key_version: number;
			created_at: Date;
			endpoint_id: string | null;
			event_types: string[] | null;
			last_verified_at: Date | null;
			last_failed_at: Date | null;
		}>(
			`select livemode, ciphertext, nonce, tag, key_version, created_at,
				endpoint_id, event_types, last_verified_at, last_failed_at
			from stripe_webhook_secrets where site_id = $1 order by livemode`,
			[siteId],
		);
		return result.rows.map((row) => ({
			livemode: row.livemode,
			sealed: {
				ciphertext: row.ciphertext,
				nonce: row.nonce,
				tag: row.tag,
				keyVersion: row.key_version,
			},
			createdAt: row.created_at,
			endpointId: row.endpoint_id,
			eventTypes: row.event_types,
			lastVerifiedAt: row.last_verified_at,
			lastFailedAt: row.last_failed_at,
		}));
	}

	async setEventTypes(
		siteId: string,
		livemode: boolean,
		endpointId: string,
		eventTypes: readonly string[],
	): Promise<boolean> {
		const result = await this.pool.query(
			`update stripe_webhook_secrets set event_types = $4
			where site_id = $1 and livemode = $2 and endpoint_id = $3`,
			[siteId, livemode, endpointId, [...eventTypes]],
		);
		return (result.rowCount ?? 0) > 0;
	}

	async markVerified(
		siteId: string,
		livemode: boolean,
		endpointId: string | null,
		at: Date,
	): Promise<void> {
		await this.pool.query(
			`update stripe_webhook_secrets set last_verified_at = $4
			where site_id = $1 and livemode = $2
				and endpoint_id is not distinct from $3
				and (last_verified_at is null or last_verified_at <= $5
					or last_verified_at < last_failed_at)`,
			[
				siteId,
				livemode,
				endpointId,
				at,
				new Date(at.getTime() - VERIFIED_WRITE_EVERY_MS),
			],
		);
	}

	async markFailed(siteId: string, at: Date): Promise<void> {
		await this.pool.query(
			`update stripe_webhook_secrets set last_failed_at = $2
			where site_id = $1
				and (last_failed_at is null or last_failed_at <= $3
					or last_failed_at < last_verified_at)`,
			[siteId, at, new Date(at.getTime() - VERIFIED_WRITE_EVERY_MS)],
		);
	}
}
