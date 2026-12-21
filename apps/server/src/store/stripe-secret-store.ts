import type { Sealed, SecretBox } from "../auth/secret-box.js";
import { MIN_STRIPE_SECRET_CHARS } from "../stripe/signature.js";

/**
 * The signing secrets of the Stripe webhook (#29, migration 0026). A site
 * has at most one for each mode, because Stripe gives a test-mode endpoint
 * and a live endpoint a secret each. The secret is sealed with
 * METRICS_ENCRYPTION_KEY, and the seal's context names the site and the
 * mode, so a value copied to another row does not open.
 *
 * `PUT /v1/sites/{id}/stripe/{mode}` stores one (#42, migration 0039), with
 * the id of the endpoint at Stripe it belongs to and the event types that
 * endpoint subscribes to. The webhook writes the time a delivery's
 * signature last matched it.
 */

export interface StoredStripeSecret {
	livemode: boolean;
	sealed: Sealed;
	createdAt: Date;
	/** The endpoint at Stripe the secret belongs to (#42). Null for a row from before. */
	endpointId: string | null;
	/** The event types the endpoint was created or last updated with (#42). */
	eventTypes: string[] | null;
	/**
	 * When a delivery last matched this secret and was answered 2xx (#42),
	 * to the minute. The last delivery that was verified and handled.
	 */
	lastVerifiedAt: Date | null;
	/** When a delivery to the site last matched no held secret (review of #42), to the minute. */
	lastFailedAt: Date | null;
}

/** The endpoint a secret belongs to, stored beside it (#42). */
export interface StripeEndpointRecord {
	endpointId: string;
	eventTypes: readonly string[];
}

/** The time of a matched delivery is written at most this often for a site and mode. */
export const VERIFIED_WRITE_EVERY_MS = 60_000;

export interface StripeSecretStore {
	/** Stores the secret of a site and mode, replacing the one there, with its endpoint (#42). */
	put(
		siteId: string,
		livemode: boolean,
		sealed: Sealed,
		now: Date,
		endpoint?: StripeEndpointRecord,
	): Promise<void>;
	/** The site's secrets, test mode first. */
	list(siteId: string): Promise<StoredStripeSecret[]>;
	/**
	 * Records a new event set for the endpoint whose secret is held (#42),
	 * and keeps the secret. False when no secret is held for that endpoint.
	 */
	setEventTypes(
		siteId: string,
		livemode: boolean,
		endpointId: string,
		eventTypes: readonly string[],
	): Promise<boolean>;
	/**
	 * Notes that a delivery matched the site's secret of this mode and was
	 * answered 2xx (#42). Written only for the row that still holds the
	 * endpoint whose secret verified it, and only when the stored time is
	 * missing, at least VERIFIED_WRITE_EVERY_MS older, or older than the last
	 * failure, so a burst of deliveries writes once.
	 */
	markVerified(
		siteId: string,
		livemode: boolean,
		endpointId: string | null,
		at: Date,
	): Promise<void>;
	/**
	 * Notes that a delivery to the site carried a signature that matched no
	 * held secret (review of #42), on every row of the site. Written only when
	 * the stored time is missing, at least VERIFIED_WRITE_EVERY_MS older, or
	 * older than the last verified delivery.
	 */
	markFailed(siteId: string, at: Date): Promise<void>;
}

/** The context a secret is sealed under. Never the same as an identify secret's, which is the site id alone. */
export function stripeSecretContext(siteId: string, livemode: boolean): string {
	return `stripe-webhook:${siteId.toLowerCase()}:${livemode ? "live" : "test"}`;
}

/**
 * The secret sealed for its site and mode. An empty or implausibly short
 * secret is refused, because an empty HMAC key would let anyone sign. The
 * message never holds the secret.
 */
export function sealStripeSecret(
	box: SecretBox,
	siteId: string,
	livemode: boolean,
	secret: string,
): Sealed {
	if (secret.length < MIN_STRIPE_SECRET_CHARS) {
		throw new Error("The Stripe signing secret is too short.");
	}
	return box.seal(secret, stripeSecretContext(siteId, livemode));
}

/** The secret, or null when it does not open under this site and mode. */
export function openStripeSecret(
	box: SecretBox,
	siteId: string,
	stored: StoredStripeSecret,
): string | null {
	return box.open(stored.sealed, stripeSecretContext(siteId, stored.livemode));
}

/** A store with no secret, for an app that was given none. Every delivery is refused. */
export const NO_STRIPE_SECRETS: StripeSecretStore = {
	put: () =>
		Promise.reject(new Error("This app has no store for Stripe secrets.")),
	list: async () => [],
	setEventTypes: async () => false,
	markVerified: async () => {},
	markFailed: async () => {},
};
