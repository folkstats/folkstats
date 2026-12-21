import type pg from "pg";
import type {
	NewOwnerSession,
	Owner,
	OwnerSession,
	OwnerStore,
} from "./owner-store.js";

/** A session's last use is written at most this often, so a page load is not a write. */
const SEEN_EVERY_MS = 60_000;

/** The owner and the owner's sessions in Postgres, `db/migrations/0012_owner.sql`. */
export class PgOwnerStore implements OwnerStore {
	constructor(private readonly pool: pg.Pool) {}

	async hasOwner(): Promise<boolean> {
		const result = await this.pool.query("select 1 from owner where id = 1");
		return (result.rowCount ?? 0) > 0;
	}

	async getOwner(): Promise<Owner | null> {
		const result = await this.pool.query<{
			email: string;
			password_hash: string;
			created_at: Date;
			updated_at: Date;
		}>(
			"select email, password_hash, created_at, updated_at from owner where id = 1",
		);
		const row = result.rows[0];
		if (row === undefined) return null;
		return {
			email: row.email,
			passwordHash: row.password_hash,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	async createOwner(input: {
		email: string;
		passwordHash: string;
	}): Promise<boolean> {
		// The check on `id` allows one row. A second claim at the same moment
		// finds it taken and makes nothing.
		const result = await this.pool.query(
			"insert into owner (id, email, password_hash) values (1, $1, $2) on conflict (id) do nothing",
			[input.email, input.passwordHash],
		);
		return (result.rowCount ?? 0) === 1;
	}

	async createSession(session: NewOwnerSession, now: Date): Promise<void> {
		const client = await this.pool.connect();
		try {
			await client.query("begin");
			await client.query("delete from owner_sessions where expires_at <= $1", [
				now,
			]);
			await client.query(
				"insert into owner_sessions (token_hash, owner_id, csrf_token, created_at, last_seen_at, expires_at) values ($1, 1, $2, $3, $3, $4)",
				[session.tokenHash, session.csrfToken, now, session.expiresAt],
			);
			await client.query("commit");
		} catch (error) {
			await client.query("rollback").catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async findSession(
		tokenHash: Buffer,
		now: Date,
	): Promise<OwnerSession | null> {
		const result = await this.pool.query<{
			csrf_token: string;
			expires_at: Date;
			last_seen_at: Date;
			email: string;
		}>(
			"select s.csrf_token, s.expires_at, s.last_seen_at, o.email from owner_sessions s join owner o on o.id = s.owner_id where s.token_hash = $1 and s.expires_at > $2",
			[tokenHash, now],
		);
		const row = result.rows[0];
		if (row === undefined) return null;
		if (now.getTime() - row.last_seen_at.getTime() >= SEEN_EVERY_MS) {
			await this.pool.query(
				"update owner_sessions set last_seen_at = $2 where token_hash = $1",
				[tokenHash, now],
			);
		}
		return {
			tokenHash,
			csrfToken: row.csrf_token,
			email: row.email,
			expiresAt: row.expires_at,
		};
	}

	async deleteSession(tokenHash: Buffer): Promise<void> {
		await this.pool.query("delete from owner_sessions where token_hash = $1", [
			tokenHash,
		]);
	}

	async resetPassword(
		passwordHash: string,
	): Promise<{ sessions: number } | null> {
		const client = await this.pool.connect();
		try {
			await client.query("begin");
			const updated = await client.query(
				"update owner set password_hash = $1, updated_at = now() where id = 1",
				[passwordHash],
			);
			if ((updated.rowCount ?? 0) === 0) {
				await client.query("rollback");
				return null;
			}
			const deleted = await client.query("delete from owner_sessions");
			await client.query("commit");
			return { sessions: deleted.rowCount ?? 0 };
		} catch (error) {
			await client.query("rollback").catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}
}
