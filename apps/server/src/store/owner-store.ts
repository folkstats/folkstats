/**
 * Every read and write of the owner and the owner's sessions goes through
 * this interface (#47). An install has one owner. A session is found by the
 * SHA-256 of its token. The token itself is never stored or passed here.
 */

export interface Owner {
	email: string;
	/** The argon2id hash in the PHC string form. Never the password. */
	passwordHash: string;
	createdAt: Date;
	updatedAt: Date;
}

/** A session that is live, as the gate reads it. */
export interface OwnerSession {
	tokenHash: Buffer;
	csrfToken: string;
	email: string;
	expiresAt: Date;
}

export interface NewOwnerSession {
	tokenHash: Buffer;
	csrfToken: string;
	expiresAt: Date;
}

export interface OwnerStore {
	/** True once the install has been claimed. */
	hasOwner(): Promise<boolean>;
	getOwner(): Promise<Owner | null>;
	/**
	 * Makes the owner. False when one exists already, also when another claim
	 * made it a moment earlier. Never two owners.
	 */
	createOwner(input: { email: string; passwordHash: string }): Promise<boolean>;
	/** Stores a session, and removes the sessions that have expired. */
	createSession(session: NewOwnerSession, now: Date): Promise<void>;
	/**
	 * The live session with this token hash, or null when there is none or it
	 * has expired. Marks it as seen, at most once a minute.
	 */
	findSession(tokenHash: Buffer, now: Date): Promise<OwnerSession | null>;
	/** Removes one session. Removing one that is gone is not an error. */
	deleteSession(tokenHash: Buffer): Promise<void>;
	/**
	 * Sets a new password hash and removes every session, in one transaction.
	 * Null when there is no owner, else how many sessions were removed.
	 */
	resetPassword(passwordHash: string): Promise<{ sessions: number } | null>;
}
