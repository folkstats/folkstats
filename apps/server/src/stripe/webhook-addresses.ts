/**
 * The addresses Stripe publishes for its webhook deliveries (#318), read
 * from STRIPE_WEBHOOK_ADDRESSES_SOURCE and from https://docs.stripe.com/ips
 * (section "Webhook notifications") on STRIPE_WEBHOOK_ADDRESSES_CHECKED. The
 * same list is in "Bursts and addresses" in docs/stripe-notes.md, and a test
 * fails when the two differ.
 *
 * It is an outside fact that changes. Stripe gives seven days' notice of a
 * change on its API announce mailing list. Nothing fetches it, neither the
 * server nor a test, so it changes with a release.
 *
 * It only decides who may take the kept slots of the webhook
 * (`body-slots.ts`). An address that is not on it, such as one Stripe adds
 * before a release lists it, meets the shared slots and the share every
 * address met before the kept slots, and is never refused for not being on
 * it. It is never a gate. The signature is the gate, and an address on it
 * gets no other trust.
 */

export const STRIPE_WEBHOOK_ADDRESSES_SOURCE =
	"https://stripe.com/files/ips/ips_webhooks.txt";

export const STRIPE_WEBHOOK_ADDRESSES_CHECKED = "2026-12-11";

export const STRIPE_WEBHOOK_ADDRESSES: readonly string[] = Object.freeze([
	"3.18.12.63",
	"3.130.192.231",
	"13.235.14.237",
	"13.235.122.149",
	"18.211.135.69",
	"35.154.171.200",
	"52.15.183.38",
	"54.88.130.119",
	"54.88.130.237",
	"54.187.174.169",
	"54.187.205.235",
	"54.187.216.72",
	"35.157.207.129",
	"3.69.109.8",
	"3.120.168.93",
]);
