import { z } from "zod";
import {
	CHECKOUT_METADATA_KEYS,
	CHECKOUT_SITE_METADATA_KEY,
} from "./checkout.js";

/**
 * A site's Stripe settings (#36), defined once. The site routes take them
 * as `settings.stripe`, the config file as its `stripe` section, and the
 * webhook's handlers read them. See "The stripe setting" in
 * `docs/stripe-notes.md` for the Stripe facts behind each choice, checked
 * 2026-12-10.
 *
 * Nothing here is a secret. A signing secret is stored sealed by #42 and
 * never goes in a setting or the config file.
 */

/**
 * The metadata keys this tool reads for its own purposes, which a site may
 * not name as the place of its account id. They are defined once, in
 * `checkout.ts`, beside the codec of #54.
 */
export const RESERVED_STRIPE_METADATA_KEYS: readonly string[] = [
	CHECKOUT_SITE_METADATA_KEY,
	CHECKOUT_METADATA_KEYS.visitor,
	CHECKOUT_METADATA_KEYS.session,
];

/** The longest metadata key Stripe takes, 40 characters (checked 2026-12-10). */
export const MAX_STRIPE_METADATA_KEY_LENGTH = 40;

/**
 * A metadata key this tool takes. Stripe allows any key of up to 40
 * characters without `[` or `]`. This tool takes letters, digits and
 * `_.:-` only, so a key can never carry markup. That is a choice of this
 * tool, not a Stripe rule.
 */
const METADATA_KEY = /^[A-Za-z0-9_.:-]{1,40}$/;

/** Where the account id of a checkout or a subscription is read. */
export const STRIPE_ACCOUNT_ID_SOURCES = [
	"none",
	"client_reference_id",
	"checkout_metadata",
	"subscription_metadata",
] as const;

export type StripeAccountIdSource = (typeof STRIPE_ACCOUNT_ID_SOURCES)[number];

/** The sources that read a metadata key, and so need `account_id_key`. */
const METADATA_SOURCES: readonly StripeAccountIdSource[] = [
	"checkout_metadata",
	"subscription_metadata",
];

/** The most products and prices a site names (#264). The project's own choice. */
export const MAX_STRIPE_PRODUCTS = 50;

/**
 * A product or price id this tool takes, the letters, digits and four marks
 * of a revenue ref, up to 255 characters. Stripe's ids are far shorter.
 */
const STRIPE_ID = /^[A-Za-z0-9._:-]{1,255}$/;

export interface StripeSettings {
	/** Where the account id is read. `none` reads none. */
	account_id_from: StripeAccountIdSource;
	/** The metadata key, for the two metadata sources only. Null otherwise. */
	account_id_key: string | null;
	/**
	 * When true, a checkout whose metadata names no site is not this site's,
	 * and is ignored and counted. For a Stripe account that serves more than
	 * one site.
	 */
	require_site_tag: boolean;
	/**
	 * The products and prices that are this site's (#264). An invoice none of
	 * whose lines names one is another site's. Empty, the default, filters
	 * nothing.
	 */
	products: string[];
}

export const DEFAULT_STRIPE_SETTINGS: Readonly<StripeSettings> = Object.freeze({
	account_id_from: "none",
	account_id_key: null,
	require_site_tag: false,
	products: [],
});

export const ACCOUNT_ID_FROM_TEXT =
	"Where the account id of a checkout is read, the site's own id for the account that paid, which money is then joined through. `client_reference_id` reads the Checkout Session's `client_reference_id`, unless it holds checkout ids of the form `mm1_<visitor>_<session>`, which are read as those ids. An account id in the `client_reference_id` of a session a Payment Link made is never read, because the link's URL sets it and anyone with the link can change it, and it is counted as `stripe_user_id_from_link`. It is never read from a subscription checkout, because a pricing table, which sells subscriptions, takes it from an attribute of the page that anyone can change and nothing in the session says a pricing table made it. That is counted as `stripe_user_id_from_page`. `checkout_metadata` reads the Checkout Session's metadata under `account_id_key`, for a one-off payment and for a subscription's first payment. `subscription_metadata` reads the subscription's metadata under `account_id_key`, which each invoice carries as `parent.subscription_details.metadata` (#264). A subscription's account id goes on its first payment only, and its renewals inherit from the customer. `none` reads no account id. Customer metadata is not offered, because no event this tool maps carries it. An id that is not 1 to 256 characters without a control character is left off the stored money and counted as `stripe_user_id_unusable`. Default `none`.";

export const ACCOUNT_ID_KEY_TEXT =
	"The metadata key that holds the account id, for `checkout_metadata` and `subscription_metadata` only, and refused with any other choice. 1 to 40 letters, digits and `_.:-`, and not `mm_site`, `mm_visitor_id` or `mm_session_id`, which this tool reads for itself.";

export const REQUIRE_SITE_TAG_TEXT =
	"For a Stripe account that serves more than one site. When true, a checkout belongs to this site only when its metadata holds `mm_site` with this site's public key, and a checkout with no `mm_site` is ignored and counted as `stripe_untagged`. A site at the default, false, takes a checkout with no `mm_site` as its own. So on a Stripe account that serves several sites, every site but at most one must set this to true, or one untagged checkout is stored once on each site that does not. For example, sites a and b on one account, both false, both store an untagged paid checkout. Untagged checkouts happen even when the checkout code tags, such as a Payment Link made without `mm_site` or a checkout made by another tool. #272 is a `doctor` check that finds the case. Whatever this says, a checkout whose `mm_site` names another site is ignored and counted as `stripe_other_site`, and a row is only ever written for the site whose webhook address and signing secret verified the event. Default false.";

export const STRIPE_PRODUCTS_TEXT = `For a Stripe account that serves more than one site (#264). The Stripe ids of the products or prices that are this site's, such as \`prod_...\` or \`price_...\`, at most ${MAX_STRIPE_PRODUCTS}. An invoice without \`mm_site\` belongs to this site when one of its lines names one of them, as \`pricing.price_details.product\` or \`pricing.price_details.price\`, and is otherwise ignored and counted as \`stripe_other_product\`. A Stripe invoice may hold more lines than its event carries, and only the lines it carries are read. **A one-off checkout carries no lines, so on a site that names products an untagged one-off checkout is counted as \`stripe_untagged\`, not stored.** Refused with \`require_site_tag\`, because a site that requires the tag takes no untagged money. Once any site on a shared Stripe account names products, every site on it must name its products or require the tag, or an untagged invoice is stored on each site that does neither as well. For example, site a names \`prod_plan\` and site b names nothing and does not require the tag, and an untagged \`prod_plan\` invoice is stored on both. #272 is a \`doctor\` check that finds the case. A list replaces the whole list. Empty, the default, filters nothing.`;

export const STRIPE_SETTINGS_TEXT =
	"How Stripe money is read for this site (#36). Given whole, it replaces what the site held, and a key left out takes its default. It holds no secret.";

export const stripeMetadataKeySchema = z
	.string()
	.regex(
		METADATA_KEY,
		"A metadata key is 1 to 40 letters, digits, underscores, dots, colons and dashes.",
	)
	.refine(
		(value) => !RESERVED_STRIPE_METADATA_KEYS.includes(value),
		"The keys mm_site, mm_visitor_id and mm_session_id are read by this tool and cannot hold the account id.",
	)
	.describe(ACCOUNT_ID_KEY_TEXT);

const accountIdFromSchema = z
	.enum(STRIPE_ACCOUNT_ID_SOURCES)
	.describe(ACCOUNT_ID_FROM_TEXT);

export const stripeProductsSchema = z
	.array(
		z
			.string()
			.regex(
				STRIPE_ID,
				"A product or price id is 1 to 255 letters, digits, underscores, dots, colons and dashes.",
			),
	)
	.max(
		MAX_STRIPE_PRODUCTS,
		`A site names at most ${MAX_STRIPE_PRODUCTS} products and prices.`,
	)
	.refine(
		(list) => new Set(list).size === list.length,
		"A product or price is named once.",
	)
	.describe(STRIPE_PRODUCTS_TEXT);

/**
 * The `stripe` setting as the API and the config file take it. Every key is
 * optional, and a key left out takes its default, because the object is
 * given whole and replaces what the site held.
 */
export const stripeSettingsSchema = z
	.strictObject({
		account_id_from: accountIdFromSchema.optional(),
		account_id_key: stripeMetadataKeySchema.nullable().optional(),
		require_site_tag: z.boolean().optional().describe(REQUIRE_SITE_TAG_TEXT),
		products: stripeProductsSchema.optional(),
	})
	.superRefine((value, context) => {
		const needsKey =
			value.account_id_from !== undefined &&
			METADATA_SOURCES.includes(value.account_id_from);
		const hasKey =
			value.account_id_key !== undefined && value.account_id_key !== null;
		if (needsKey !== hasKey) {
			context.addIssue({
				code: "custom",
				path: ["account_id_key"],
				message:
					"An account_id_key is needed with checkout_metadata or subscription_metadata and refused with any other choice.",
			});
		}
		// A site that requires the tag takes no untagged money, so a list of
		// products there could filter nothing (review of #264).
		if (value.require_site_tag === true && (value.products ?? []).length > 0) {
			context.addIssue({
				code: "custom",
				path: ["products"],
				message:
					"A site that requires the tag takes no untagged money, so it names no products.",
			});
		}
	})
	.describe(STRIPE_SETTINGS_TEXT);

export type StripeSettingsInput = z.infer<typeof stripeSettingsSchema>;

/** The settings in force for an input, with every default filled in. */
export function resolveStripeSettings(
	input: StripeSettingsInput,
): StripeSettings {
	return {
		account_id_from:
			input.account_id_from ?? DEFAULT_STRIPE_SETTINGS.account_id_from,
		account_id_key: input.account_id_key ?? null,
		require_site_tag:
			input.require_site_tag ?? DEFAULT_STRIPE_SETTINGS.require_site_tag,
		products: [...(input.products ?? [])],
	};
}

/**
 * The settings a stored value means. A stored value that is not a valid
 * setting, such as one from a newer version, reads as the defaults, so an
 * unknown choice never reads an account id from a place the site did not
 * choose.
 */
export function readStripeSettings(stored: unknown): StripeSettings {
	// The defaults include `require_site_tag: false`, so a stored value that
	// fails the schema opens the tag filter. No install holds one today,
	// because every write goes through this schema, but a refusal added to it
	// later must come with a path that keeps a stored `require_site_tag`.
	const parsed = stripeSettingsSchema.safeParse(stored);
	return parsed.success
		? resolveStripeSettings(parsed.data)
		: { ...DEFAULT_STRIPE_SETTINGS };
}
