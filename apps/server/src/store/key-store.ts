import type { Scope } from "../auth/keys.js";
import type { Sealed } from "../auth/secret-box.js";

/**
 * Every read and write of API keys and of the sites' identify secrets goes
 * through this interface (#55). A key is found by its public id. Only the
 * SHA-256 of the whole key is stored, and no method here takes or gives the
 * key itself. The identify secret is stored sealed, and no method here takes
 * or gives it in the clear.
 */

export interface ApiKey {
	/** The public part of the key, 12 characters from `a-z0-9`. */
	id: string;
	/** What the owner called it. Shown as text. */
	name: string;
	scopes: Scope[];
	/** The one site the key may reach, or null for every site. */
	siteId: string | null;
	/**
	 * The key that made this one, or null when the owner made it. Revoking a
	 * key revokes every key it made, and every key those made.
	 */
	createdByKeyId: string | null;
	createdAt: Date;
	/** When the key was last accepted, to the minute. Null when never. */
	lastUsedAt: Date | null;
	/** When the key was revoked, or null. A revoked key is refused and its row stays. */
	revokedAt: Date | null;
}

/** A key as the gate reads it, with its hash. Never put in an answer. */
export interface StoredApiKey extends ApiKey {
	keyHash: Buffer;
}

/** A site's identify secret as it is stored, sealed (#55, #83). */
export interface StoredIdentifySecret extends Sealed {
	rotatedAt: Date;
	/**
	 * The secret the last rotation replaced, and when it stops checking a
	 * proof. Null when the site never rotated.
	 */
	previous: (Sealed & { until: Date }) | null;
}

/**
 * The sealed identify secrets of one site, as the encryption key check reads
 * them (#186). Nothing here is ever put in an answer.
 */
export interface SealedSiteSecrets {
	siteId: string;
	/** The site's slug, read in the same statement. */
	slug: string;
	current: Sealed;
	/** The previous secret while it still checks a proof, or null. */
	previous: Sealed | null;
}

export interface NewApiKey {
	id: string;
	name: string;
	keyHash: Buffer;
	scopes: Scope[];
	siteId: string | null;
	createdByKeyId: string | null;
}

/** The id is taken already. The caller makes a new key and tries again. */
export class KeyIdTakenError extends Error {
	override name = "KeyIdTakenError";
	constructor() {
		super("Another key holds this id.");
	}
}

/**
 * The key that is making a key was revoked, perhaps a moment ago by a revoke
 * that ran at the same time. Nothing is stored.
 */
export class KeyCreatorRevokedError extends Error {
	override name = "KeyCreatorRevokedError";
	constructor() {
		super("The key making this key is revoked.");
	}
}

export interface KeyStore {
	/**
	 * Stores a key. Throws KeyIdTakenError when the id is taken. When a key
	 * makes it, that key must still be live, checked under a lock that a
	 * revoke of it waits for, or KeyCreatorRevokedError is thrown, so a key
	 * made while its maker is revoked is never left behind.
	 */
	createKey(input: NewApiKey, now: Date): Promise<ApiKey>;
	/** The key with this id, revoked or not, or null. */
	findKey(id: string): Promise<StoredApiKey | null>;
	/**
	 * Sets the last-used time, unless it is less than a minute old, so a busy
	 * backend does not write on every request.
	 */
	markKeyUsed(id: string, now: Date): Promise<void>;
	/**
	 * The keys, newest first, revoked ones included. With a site, only the
	 * keys restricted to that site.
	 */
	listKeys(onlySite: string | null): Promise<ApiKey[]>;
	/**
	 * Revokes one key and every key it made, and every key those made, in one
	 * transaction. Answers the key as it is now and how many keys this call
	 * revoked, or null when there is no such key. A key revoked before keeps
	 * its first time and is not counted again. Who may revoke it is the
	 * caller's check.
	 */
	revokeKey(
		id: string,
		now: Date,
	): Promise<{ key: ApiKey; revoked: number } | null>;
	/**
	 * Stores the sealed identify secret of a site, in place of any earlier one.
	 * The site must exist. The secret it replaces is kept as the previous one
	 * until `IDENTIFY_PREVIOUS_SECRET_MS` after `now` (#83), in place of any
	 * earlier previous one. With `previous: "drop"` nothing is kept, and any
	 * previous secret is gone at once (the review of #83), for a secret that
	 * leaked.
	 */
	setIdentifySecret(
		siteId: string,
		sealed: Sealed,
		now: Date,
		options?: { previous?: "keep" | "drop" },
	): Promise<{
		rotatedAt: Date;
		replaced: boolean;
		previousUntil: Date | null;
	}>;
	/**
	 * The sealed identify secret of a site, and the previous one with the time
	 * it stops checking a proof, or null. The caller checks that time. Given
	 * `now`, a previous secret whose time is over is removed from the row and
	 * not returned, so a dead secret is not kept sealed until the next
	 * rotation. That is one write in the life of each previous secret.
	 */
	getIdentifySecret(
		siteId: string,
		now?: Date,
	): Promise<StoredIdentifySecret | null>;
	/**
	 * Every site's sealed identify secrets, current and previous, in the order
	 * of the slugs, for the encryption key check (#186). A previous secret whose
	 * time is over at `now` checks no proof and is left out. Nothing is written,
	 * so a check never changes what it looks at.
	 */
	listIdentifySecrets(now: Date): Promise<SealedSiteSecrets[]>;
}
