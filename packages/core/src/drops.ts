/**
 * Why ingest dropped something (#66), and since #29 why the Stripe webhook
 * refused a delivery. One closed list of fixed words. Every
 * drop has one, every reason has a stored counter, and `POST /api/event`
 * still answers 202 with an empty body, so the sender is never told which.
 *
 * A reason is chosen by what failed and never by a value the sender wrote.
 * The list grows by a change here.
 */

export const DROP_REASONS = [
	"actor_excluded",
	// The body.
	/** Over the cap of 8192 bytes. */
	"body_too_large",
	/** It did not arrive within the body time limit. */
	"body_too_slow",
	/** Neither `text/plain` nor `application/json`, or no body at all. */
	"bad_content_type",
	/** Not UTF-8, or not JSON. */
	"not_json",
	// The schema, by the field that failed.
	"too_many_properties",
	"property_key_too_long",
	"property_value_too_long",
	"name_too_long",
	/** Empty, or holds a control character or text the database cannot store. */
	"name_invalid",
	/** Any other shape the schema refuses. */
	"invalid_event",
	// The site.
	/** No site has the key. Counted for the install, with no site. */
	"unknown_site",
	/** The site could not be looked up. Counted for the install (#206). */
	"site_lookup_failed",
	"archived_site",
	// The limits on rate.
	"site_rate",
	"address_rate",
	"identify_site_rate",
	"identify_address_rate",
	/** A request for the ids of a page (#54), refused by its site's bucket. */
	"ids_site_rate",
	/** A request for the ids of a page (#54), refused by its address's bucket. */
	"ids_address_rate",
	/**
	 * A request for the ids of a page (#54) refused because it did not come
	 * from the site's own pages, as far as the server can tell: an `Origin`
	 * that is not on the site's list or cannot be read, or no `Origin` with
	 * fetch metadata that is not `same-origin`. A stranger's page, a
	 * translation proxy, an archive or a person typing the address makes it,
	 * and so does a page of the site whose host name is missing from its list.
	 * Since #268 it no longer holds the refusals of the operator's own setup,
	 * which are `ids_setup_refused`. Counted for the named site. The answer is
	 * the same.
	 */
	"ids_origin_refused",
	/**
	 * A request for the ids of a page (#54) refused by the server's own setup
	 * (#268): a `Host` that is not a name the server takes (the 403), or no
	 * `Origin` on a path the server cannot vouch for, which is a same-origin
	 * fetch through a first-party proxy that `METRICS_TRUSTED_PROXIES` does not
	 * name, a trusted proxy that sends no `X-Forwarded-Host`, or one whose
	 * forwarded host is not on the site's list. A stranger's page in a browser
	 * cannot make it, unless the server answers plain HTTP for any host name,
	 * or a proxy it trusts serves another site. A request written by hand can.
	 * Counted for the named site, and for the install when the key names no
	 * site and the `Host` was refused. The answer is the same.
	 */
	"ids_setup_refused",
	// The page address.
	/** The page's host name is not on the site's list. Not authentication. */
	"hostname_not_allowed",
	"excluded_path",
	// Consent (#93), for a browser event or identify.
	/** The site requires consent and the body did not carry `consent: true`. */
	"consent_missing",
	/** The request carried `Sec-GPC: 1` and the site respects Global Privacy Control. */
	"gpc",
	// Strict mode, which the tracking plan switches on (#192), for a browser
	// event and, since #196, for a server event, whose answer counts it too.
	/** A custom event whose name the plan does not declare. Dropped whole. */
	"undeclared_event",
	/** An event that lost a property the plan does not declare. Stored without it. */
	"undeclared_property",
	/** An event that lost a declared property whose value had another type. Stored without it. */
	"property_type",
	// The caps on distinct names and keys of a site (#180), for a browser event
	// and, since #196, for a server event.
	/** A custom event with a name the site has not seen, at the site's cap. Dropped whole. */
	"event_name_cap",
	/** An event that lost a key the site has not seen, at the site's cap. Stored without it. */
	"property_key_cap",
	/**
	 * An event the caps had to judge while the site's register of names and
	 * keys could not be read. Dropped whole, and the read is tried again on
	 * the next event. A page view with no properties never needs the register.
	 */
	"register_unavailable",
	// A reserved property key (#176), for a browser event and a server event.
	/** An event that lost a property named `__proto__`. Stored without it. */
	"property_key_reserved",
	// Declared bots (#57).
	/**
	 * A browser event whose user agent names a declared bot, or is empty, on a
	 * site whose `declared_bots` setting is `drop`. With `count`, the default,
	 * it is counted by bot and path instead and is not a drop.
	 */
	"declared_bot",
	/** A later event in a scored bot session, when bots is stop (#113). */
	"scored_bot",
	// A browser identify (#83) that linked nothing.
	"identify_unsigned",
	"identify_bad_proof",
	"identify_expired",
	"identify_ahead",
	"identify_no_secret",
	"identify_no_session",
	"identify_session_ended",
	"identify_session_not_stored",
	"identify_shared_visitor",
	"identify_invalid_user_id",
	// The traits of an identify (#178), one count for each dropped trait. The
	// identify itself is not dropped.
	/** A trait whose key is not on the site's `trait_keys`. */
	"trait_not_allowed",
	/** A trait value that holds an email address, on a site that does not allow it. */
	"trait_email",
	// The rule against counting a page twice (#89).
	/**
	 * A page view the same session already counted from the other origin: a
	 * page request the site's server reported, and the same page from the
	 * script, within a minute of each other. The second to arrive is not
	 * stored. This is the rule doing its work, not an error.
	 */
	"duplicate_page_view",
	/**
	 * A browser page view whose marker a marker rule of the site holds (#114),
	 * dropped as the duplicate of the same page that the site's server
	 * reported first without the marker and that was stored as a visit
	 * (#289). Counted instead of `duplicate_page_view` for exactly that drop.
	 * The site's backend that does not pass the marker on makes it, and so
	 * does anyone who sends the public marker by hand from the address and
	 * browser of a page they loaded. The `marker_rules` check of `doctor`
	 * reads it.
	 */
	"duplicate_marked_page_view",
	// The write buffer (#21), after the event was accepted.
	/** The buffer held its most events. */
	"buffer_full",
	/** The database refused the event alone. */
	"unstorable",
	// The Stripe webhook (#29), `POST /v1/integrations/stripe/{site}`. The
	// first four are decided before the site is looked up, so they are
	// counted for the install. The rest are counted for the site the path
	// names when it exists. Every `stripe_*` count is a count of deliveries,
	// not of events or payments, because Stripe may deliver one event more
	// than once.
	/** As many bodies as the route holds were being read. Answered 429. */
	"stripe_busy",
	/** The client address held its share of those bodies. Answered 429. */
	"stripe_address_busy",
	/** The body did not arrive in time, or had a content type that is not read. */
	"stripe_unreadable",
	/** The body was over the webhook's cap of 1 MiB. */
	"stripe_too_large",
	/** The path names no site. Counted for the install. */
	"stripe_unknown_site",
	/** The path names an archived site. */
	"stripe_archived_site",
	/** The site has no signing secret that opens. */
	"stripe_no_secret",
	/** The `Stripe-Signature` header was missing or malformed. */
	"stripe_bad_header",
	/** No `v1` signature matched a secret of the site. */
	"stripe_bad_signature",
	/** A signature matched, and its timestamp was more than 5 minutes from the clock. */
	"stripe_expired",
	/** Correctly signed, and not a JSON event envelope. */
	"stripe_not_event",
	/** Correctly signed, and its `livemode` is not the mode of the secret that matched. */
	"stripe_mode_mismatch",
	/** Correctly signed, and a thin event or a major API version other than the pinned one. */
	"stripe_unsupported",
	/** A row of the event said something else than the stored row of the same money. */
	"stripe_conflict",
	/**
	 * Correctly signed and usable, and no handler takes its type, so nothing
	 * was written. Answered 200, so Stripe never sends it again.
	 */
	"stripe_ignored",
	// The mapping of #36. Each is a verified event of a type a handler takes
	// that wrote nothing, answered 200 so Stripe never sends it again.
	/** A checkout completed and not paid yet. A delayed payment reports later. */
	"stripe_unpaid",
	/** A delayed payment of a checkout failed. */
	"stripe_payment_failed",
	/**
	 * A checkout that moves no money of its own: setup mode, no payment
	 * required, or subscription mode, whose money comes on its invoices (#264).
	 */
	"stripe_no_money",
	/** The checkout's `mm_site` names another site of the install, or none of it. */
	"stripe_other_site",
	/** The site requires `mm_site` and the checkout has none. */
	"stripe_untagged",
	/** A field the row needs is missing or of a shape the row cannot take. */
	"stripe_unmappable",
	/** The currency's amount is not written clearly enough by Stripe to store. */
	"stripe_currency_unclear",
	// The subscription money of #264.
	/** A paid invoice with no subscription parent, such as one a one-off checkout made. */
	"stripe_not_subscription_invoice",
	/**
	 * A subscription's paid invoice whose billing reason is `manual`,
	 * `quote_accept` or `automatic_pending_invoice_item_invoice`. Real money
	 * the adapter does not map yet, because the documentation does not say
	 * whether it is a first payment or a renewal.
	 */
	"stripe_unmapped_invoice_reason",
	/** An invoice without `mm_site` none of whose lines names a product or price of the site. */
	"stripe_other_product",
	/**
	 * A subscription checkout, which moves no money. What it said is kept for
	 * the subscription's first invoice, which carries the money.
	 */
	"stripe_subscription_checkout",
	/** A paid payment intent linked to its invoice (#336), including a repeat. */
	"stripe_invoice_payment",
	// The refunds of #265.
	/** A refund that is pending or needs action, which moves no money yet. */
	"stripe_refund_not_succeeded",
	/**
	 * Historical count of failed or canceled refunds before #338.
	 */
	"stripe_refund_failed",
	/**
	 * A refund of a payment this site counted as another site's or as
	 * untagged, on an account several sites share. One that waited for its
	 * payment is counted when that payment is.
	 */
	"stripe_refund_other_site",
	// The disputes of #337.
	/**
	 * A funds event of a dispute whose status starts with `warning_`, an
	 * inquiry, which moves no money.
	 */
	"stripe_dispute_inquiry",
	/**
	 * Funds of a dispute reinstated while the dispute is not won, such as a
	 * dispute lost on a partly refunded payment, where Stripe returns only the
	 * refunded part and no single clear credit gives the amount (#337).
	 */
	"stripe_dispute_reinstated_unclear",
	/**
	 * A dispute of a payment this site counted as another site's or as
	 * untagged, on an account several sites share. One that waited for its
	 * payment is counted when that payment is.
	 */
	"stripe_dispute_other_site",
	/**
	 * A refund held for its payment's figures left the wait because a row of
	 * the same refund was stored through another door, such as
	 * `POST /v1/revenue` (#265). The stored row carries the money.
	 */
	"revenue_held_refund_stored",
	// Notes beside a stored row of #36, never instead of it.
	/** The account id at the place the site chose cannot be a user id, and was left off. */
	"stripe_user_id_unusable",
	/**
	 * The account id was in the `client_reference_id` of a Payment Link,
	 * whose URL anyone with the link can set, and was left off.
	 */
	"stripe_user_id_from_link",
	/**
	 * The account id was in the `client_reference_id` of a subscription
	 * checkout, which a pricing table takes from the page, and was left off.
	 */
	"stripe_user_id_from_page",
	/** The checkout ids were malformed or disagreed, and were left off. */
	"stripe_checkout_ids_unusable",
] as const;

export type DropReason = (typeof DROP_REASONS)[number];

const KNOWN: ReadonlySet<string> = new Set(DROP_REASONS);

export function isDropReason(value: string): value is DropReason {
	return KNOWN.has(value);
}

/** What `schemaDropReason` reads of an issue. A zod issue has this shape. */
export interface SchemaIssue {
	code: string;
	path: readonly PropertyKey[];
	issues?: readonly SchemaIssue[];
}

/**
 * The reason for the first issue a specific reason covers, in the order the
 * schema reports them, else `invalid_event`. Only the first segment of the
 * path is compared, and only with the schema's own field names, the length
 * of the path and the issue's code are read. A later segment can be a
 * property key, which the sender wrote, so it is never read.
 */
export function schemaDropReason(issues: readonly SchemaIssue[]): DropReason {
	for (const issue of issues) {
		const field = issue.path[0];
		if (field === "name") {
			return issue.code === "too_big" ? "name_too_long" : "name_invalid";
		}
		if (field !== "properties") continue;
		if (issue.path.length === 1 && issue.code === "custom") {
			// The one refinement on the map as a whole is its count.
			return "too_many_properties";
		}
		if (issue.path.length === 2 && issue.code === "invalid_key") {
			if (issue.issues?.some((inner) => inner.code === "too_big")) {
				return "property_key_too_long";
			}
			continue;
		}
		if (issue.path.length === 2 && issue.code === "too_big") {
			return "property_value_too_long";
		}
	}
	return "invalid_event";
}
