import type { ExplicitIds } from "./revenue-store.js";

/**
 * What a subscription's checkout said, kept for its first invoice (#264,
 * migration 0027). A checkout in `subscription` mode moves no money, and its
 * first invoice carries neither the account id nor the checkout ids, so the
 * webhook keeps them here, keyed on the site, the mode and the subscription.
 */

export interface SubscriptionCheckout {
	/** The site's own account id, or null. */
	userId: string | null;
	/** The checkout's visitor id and session id, or null. */
	explicitIds: ExplicitIds | null;
}

export interface StripeLinkStore {
	configureObjections?(hash: import("./pg-objections.js").ActorHasher): void;
	/**
	 * Keeps what a subscription's checkout said. The first link stored for a
	 * subscription is kept, and a repeat changes nothing.
	 */
	putSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
		checkout: SubscriptionCheckout,
		now: Date,
	): Promise<void>;
	/** What a subscription's checkout said, or null when none came yet. */
	getSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<SubscriptionCheckout | null>;
	/**
	 * Deletes a subscription's link (review of #264), once its first payment
	 * holds what it said, or once an invoice of the subscription is counted
	 * as another site's or another product's. Deleting nothing is no error.
	 */
	deleteSubscriptionCheckout(
		siteId: string,
		livemode: boolean,
		subscriptionRef: string,
	): Promise<void>;
	/** Deletes every link stored before a time, for the expiry job. Gives how many. */
	deleteSubscriptionCheckoutsBefore(before: Date): Promise<number>;
	/**
	 * Keeps the payment intent of a one-off payment this site counted as
	 * another site's or as untagged (#265, migration 0034), so a refund of
	 * it on a shared account is counted and never waits. The first time is
	 * kept, and a repeat changes nothing.
	 */
	putOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
		now: Date,
	): Promise<void>;
	/** Whether this site counted the payment as another site's or untagged. */
	isOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
	): Promise<boolean>;
	/**
	 * Forgets a payment as another site's, once the site stores it itself
	 * (review of #265). Deleting nothing is no error.
	 */
	deleteOtherPayment(
		siteId: string,
		livemode: boolean,
		paymentRef: string,
	): Promise<void>;
	/** Deletes every kept payment stored before a time, for the expiry job. Gives how many. */
	deleteOtherPaymentsBefore(before: Date): Promise<number>;
}

/** For an app that has no database. It keeps nothing and finds nothing. */
export const NO_STRIPE_LINKS: StripeLinkStore = {
	putSubscriptionCheckout: async () => {},
	getSubscriptionCheckout: async () => null,
	deleteSubscriptionCheckout: async () => {},
	deleteSubscriptionCheckoutsBefore: async () => 0,
	putOtherPayment: async () => {},
	isOtherPayment: async () => false,
	deleteOtherPayment: async () => {},
	deleteOtherPaymentsBefore: async () => 0,
};
