import { z } from "zod";
import {
	analyticsModeSchema,
	attributionLookbackDaysSchema,
	botModeSchema,
	cookieLifetimeSchema,
	declaredBotsSettingSchema,
	identityModeSchema,
	retentionMonthsSchema,
	staleAfterMinutesSchema,
} from "./site.js";
import { STRIPE_ACCOUNT_ID_SOURCES } from "./stripe.js";

// Bump for material changes to wording or the disclosed purposes.
export const NOTICE_TEMPLATE_VERSION = 6;

export const NOTICE_TOPICS = {
	template: "Disclosure wording",
	mode: "Analytics mode",
	consent: "When visits need consent",
	gpc: "Global Privacy Control",
	tracking: "Which traffic and URL details can be collected",
	plan: "Declared events and properties",
	storage: "Visitor cookie use or lifetime",
	accounts: "Account identification and traits",
	payments: "Sales records and payment attribution",
	stripe: "Stripe checkout and account links",
	polar: "Polar checkout and account links",
	search: "Google Search Console access",
	imports: "Imported history",
	retention: "How long analytics records are kept",
	delivery: "Report recipients",
} as const;

// Only this closed projection is eligible to reach the template. In
// particular, never pass through a site, plan, config or analytics row.
export const noticeSettingsSchema = z
	.object({
		analytics_mode: analyticsModeSchema,
		email_delivery: z.boolean().optional(),
		require_consent: z.boolean().nullable(),
		respect_gpc: z.boolean(),
		identity_mode: identityModeSchema,
		cookie_lifetime: cookieLifetimeSchema,
		has_exclusions: z.boolean(),
		extra_params: z.boolean(),
		strict: z.boolean(),
		plan_events: z.boolean().optional(),
		plan_properties: z.boolean().optional(),
		search_console: z.enum(["off", "manual", "daily"]).optional(),
		search_domain: z.boolean().optional(),
		traits: z.boolean(),
		traits_allow_email: z.boolean(),
		traffic_rules: z.boolean(),
		bots: botModeSchema,
		declared_bots: declaredBotsSettingSchema,
		polar: z.enum(["off", "payments", "account"]).optional(),
		stripe_account_from: z.enum(STRIPE_ACCOUNT_ID_SOURCES),
		retention_months: retentionMonthsSchema
			.nullable()
			.describe(
				"Native event and session retention in UTC calendar months. Null means the operator has yet to select a window. The daily purge skips this site.",
			),
		stale_after_minutes: staleAfterMinutesSchema,
		attribution_lookback_days: attributionLookbackDaysSchema,
	})
	.strict();
type Policy = z.infer<typeof noticeSettingsSchema>;
const status = z.enum(["seen", "not_seen", "unknown"]);
const activity = z.enum(["recent", "stale", "not_seen", "unknown"]);
export const noticeEvidenceSchema = z
	.object({
		browser: activity,
		page_requests: activity,
		backend_events: activity,
		account_links: status,
		payments: status,
		payment_links: status,
		stripe_configured: status,
		polar_configured: status,
		identify_configured: status,
		search_configured: status,
		cookie_issued: status,
		consent_missing: status,
		stored_import: status,
		import_selected: z.enum(["selected", "stale", "not_seen", "unknown"]),
		daily_sales: status,
		stored_traits: status,
	})
	.strict();
type Evidence = z.infer<typeof noticeEvidenceSchema>;

// Only fixed prose, typed policy choices and a validated public key enter
// drafts. Never interpolate user-defined site, traffic or record labels.
export function draftNotice(
	p: Policy,
	e: Evidence,
	key: string,
	country: boolean,
	source: "server" | "offline" = "server",
) {
	const extended = p.analytics_mode === "extended";
	const accounts =
		extended &&
		(e.account_links === "seen" ||
			e.stored_traits === "seen" ||
			e.backend_events === "recent" ||
			e.backend_events === "stale");
	const sales = !extended && e.daily_sales === "seen";
	const polar = extended && (p.polar === "payments" || p.polar === "account");
	const stripe = extended && e.stripe_configured === "seen";
	const purchases = extended && e.payments === "seen";
	const linked = extended && e.payment_links === "seen";
	const persistent = extended && p.identity_mode === "persistent";
	if (persistent && !/^mm_[a-f0-9]{32}$/.test(key))
		throw new Error("Invalid public site key");
	const cookie = persistent
		? {
				name: `__Host-mm_${key}`,
				lifetime: p.cookie_lifetime,
				party: "first_party" as const,
				purpose: "return_visits" as const,
			}
		: null;
	const n = Number(p.cookie_lifetime.slice(1, -1));
	const duration = `${n} ${p.cookie_lifetime.endsWith("M") ? "calendar month" : "day"}${n === 1 ? "" : "s"}`;
	const short = [
		"We want to count visits and understand which pages and actions people use.",
		cookie
			? "We may use a first-party cookie to recognise this browser on return visits."
			: "",
		accounts ? "We also want to understand activity linked to accounts." : "",
		purchases
			? linked
				? "We may connect purchases to accounts or visits to measure which visits lead to sales."
				: "We also want to measure purchases."
			: "",
		sales
			? "We want to compare traffic with daily sales and refunds reported by the site."
			: "",
		(stripe || polar) && !purchases
			? "If we receive checkout data, we may use purchases and account or visit links to measure sales."
			: "",
		"Suggested choices for each purpose [Accept] [Reject] [Preferences]. Details [details link]. Revisit your choices at [preferences link].",
	]
		.filter(Boolean)
		.join(" ");
	const long = [
		"[operator] uses analytics for [confirmed purposes]. Review the legal basis for each purpose [legal basis].",
		"The tracker can report a page, a time and actions on that page. Our server can also report a page request without browser scripts. We use device and browser groups, timing, user agent rules and automation signals to recognise bots. These estimates can be wrong.",
		p.declared_bots === "count"
			? "We count declared bots by day and path separately."
			: p.declared_bots === "keep"
				? "We count declared bots separately and keep the time, page, action name and bot label without a visitor ID or session."
				: "We drop declared bot activity and count refusals.",
		p.bots === "stop"
			? "Once a session is classified as a bot, later events can be discarded."
			: "",
		country
			? "The server can estimate country from the network address using a local country database."
			: "",
		"The server reads the IP address and user agent. Its daily identifier is a keyed hash of those inputs and the site. Analytics records keep the identifier, session, times, derived labels and event data. They discard the raw address and user agent. People on one network can be grouped together. Changes of address or browser can split a visit. The salt changes at midnight UTC. The previous salt is kept for visits crossing midnight, with older salts scheduled for deletion. An open session can continue across that change. Changing the hash does not erase the records.",
		extended
			? "We can keep page paths, host names, referral hosts, campaign data, a click indicator, event names and properties. Reports can show individual journeys."
			: "We keep public host names, paths, classified sources and declared public events and codes. Reports group visits. This site cannot attach analytics visits to accounts or individual payments.",
		extended && p.extra_params
			? "This site also allows selected URL parameters."
			: "",
		accounts
			? "Our records show account-related activity. A backend can send events against an account. The site can link sessions to an account through its backend or through browser identification backed by proof."
			: "",
		extended && e.stored_traits === "seen"
			? "We have retained account traits from earlier identification."
			: "",
		extended && p.traits
			? "Configured account traits may be stored on identification." +
				(p.traits_allow_email ? " These may include email addresses." : "")
			: "",
		purchases
			? "We keep payment amounts, currency, dates and provider references for sales reporting."
			: "",
		sales
			? "We keep daily totals of sales and refunds by currency from the site. These totals have no individual checkout references and have no automatic expiry. Small counts can reveal activity."
			: "",
		polar
			? "If Polar payments are connected, order and refund amounts, dates and provider references can be used to measure sales." +
				(p.polar === "account"
					? " The external account ID may connect purchases to an account and its visits."
					: "")
			: "",
		stripe
			? `If our Stripe checkout is in use, payment references may connect a purchase to a visit. ${p.stripe_account_from === "none" ? "No account field is configured for this webhook." : "Configured checkout data may also connect it to an account."}`
			: "",
		linked
			? `Account references or checkout identifiers can connect payments to visits. A checkout can link a session to a paying account. On a shared network this can include someone else's session. The last-touch window is ${p.attribution_lookback_days} days. First-touch attribution can reach further back. These rules do not limit retention.`
			: "",
		cookie
			? `If enabled on our pages, ${cookie.name} is a first-party, Secure, HttpOnly cookie on our HTTPS host. It holds a random credential for return visits for up to ${duration} from issue. Returning does not extend it. A shared browser can mix people's visits. A verified account link can include earlier sessions. The server keeps a credential hash, a separate random visitor ID and an expiry. Expired credentials stop working. An hourly job removes expired credentials when running. Server page reports still use daily IDs.`
			: "The configured tracker uses no persistent visitor cookie and writes no identifier to local storage.",
		cookie
			? p.require_consent === false
				? "The server can issue or use this cookie for accepted visits before any choice."
				: `The server can issue or use this cookie for analytics only after a grant signal.${p.require_consent === null ? " It may count a provisional visit with a random page identifier before then. A later grant can join the visit on this page to the cookie." : ""}`
			: "",
		"The owner's login uses a separate mm_session cookie for up to 30 days. Confirm any storage by the site's consent tool [names, purposes, parties and lifetimes].",
		p.require_consent === true
			? "The server requires a consent signal to store browser events and reported page requests as visits. The site must also stop the send until you choose."
			: "The server can accept browser events and reported page requests before you choose.",
		p.respect_gpc
			? "The server treats a supplied Global Privacy Control signal as refusal for these visits."
			: "This site does not require the server to respect Global Privacy Control for visits.",
		extended
			? "In Extended mode, internal traffic and declared bot counts can be recorded before consent and Global Privacy Control checks. Separate backend events, account identification and payment processing need their own controls. Browser withdrawal alone cannot stop them."
			: "",
		e.stored_import === "seen"
			? "The site also holds imported aggregate history. Confirm its source and coverage [import details]."
			: "",
		(p.retention_months === null
			? "No retention window has been chosen for this site. The daily purge skips this site. Events and sessions can be kept indefinitely."
			: `The daily job removes events and inactive sessions older than ${p.retention_months} calendar month${p.retention_months === 1 ? "" : "s"}. Delays or a stopped job can extend retention.`) +
			" Bot counts and imported Plausible aggregates have no automatic expiry." +
			(extended
				? p.retention_months === null
					? " Account links and traits may also be kept indefinitely."
					: " Expired sessions lose account links. Traits go when the last activity for an account expires."
				: "") +
			(extended
				? " Accounting records remain. The operator can delete linked history. Separately, the operator can exclude an account ID or an active persistent cookie. Visits without a matching ID can continue."
				: "") +
			" Confirm separate retention for each category, logs and backups [periods and deletion procedures].",
		p.email_delivery
			? "This site authorizes email reports to recipients selected by the operator. Review what the reports include and who handles them [email provider and report recipients]."
			: "",
		"Hosting [host and locations]. Recipients and external services [recipients]. International transfers and safeguards [transfers].",
		"How to withdraw or change a choice [preferences link]. Browser withdrawal stops future sends on that page only with the waiting option, active persistence or a separate site control. It does not erase stored history or control server reports." +
			(cookie
				? " Cookie removal requires a working revocation path and can fail."
				: "") +
			" To request deletion or object, contact [contact] via [request process].",
	]
		.filter(Boolean)
		.join("\n\n");
	const review = [
		"Review optional Search Console imports. Google receives property, date and page filters. Metrics stores bounded daily counts and public page labels. Extended owners can request temporary top terms. Review retention, removal, backups and who sees the results.",
		"Check optional Search Console access separately. The server encrypts a service account key or OAuth refresh token. OAuth lists properties and can cover more than the chosen one. Google receives the selected property on access checks. Review grant scope, callback logs, rotation, revocation, stored copies and retention.",
		"Draft only. Confirm the operator, purposes, legal basis, hosting, recipients, service providers, transfers and safeguards, policy links, contact and deletion process before publication.",
		"Confirm which pages load the tracker and which requests are reported without it. Check the consent tool, storage, proxies, logs, GPC, rejection, later withdrawal and all server integrations independently. Settings cannot prove that controls work.",
		p.retention_months === null
			? "Choose a retention window with the owner before enabling the daily purge. The first successful purge can permanently remove older history. Set separate retention for each category and backups. Review individual erasure and objections separately."
			: "Check the last successful purge and set separate retention for each category and backups. Review individual erasure and objections separately.",
		"Verify imports and any external reporting recipients. Name the email provider and check its access and report settings before enabling delivery. Small groups can reveal activity.",
	];
	if (source === "offline")
		review.unshift(
			"No live site checked. Confirm creation defaults, country lookup and all integrations after setup.",
		);
	if (extended && e.identify_configured === "seen")
		review.push(
			"An identification key is configured. Verify which pages can link visits to accounts and when.",
		);
	if (
		e.search_configured === "seen" ||
		(p.search_console && p.search_console !== "off")
	)
		review.push(
			"Review the selected Google Search Console property, access and import schedule.",
		);
	if (extended && e.polar_configured === "seen")
		review.push(
			"A live Polar connection exists. Check the recipients, product scope and payment links.",
		);
	if (extended && e.stored_traits === "seen")
		review.push(
			"Review earlier traits, including any email addresses. Changing allowed keys or disabling email does not erase previous values.",
		);
	if (extended)
		review.push(
			"Changing the identity policy can invalidate an earlier cookie while leaving it in the browser. Confirm removal at the proxy.",
		);
	if (polar)
		review.push(
			"Confirm Polar endpoint delivery, product scope, external ID provenance and consent before using this draft.",
		);
	if (e.stripe_configured === "seen")
		review.push(
			"A live Stripe webhook credential is configured. Check delivery, which references reach Stripe and whether payment links or a different checkout path are used. Configuration cannot prove delivery.",
		);
	if (p.require_consent === null)
		review.push(
			source === "offline"
				? "The consent choice is undecided. Ask the owner before creating the site."
				: "The consent choice is undecided. The server currently accepts visits without a grant.",
		);
	if (p.require_consent !== true)
		review.push(
			"Confirm whether any collection precedes a choice. Do not promise that accepting starts all processing.",
		);
	if (!p.respect_gpc)
		review.push(
			"GPC enforcement is off on the server. Check the browser setting separately.",
		);
	if (e.consent_missing === "seen")
		review.push(
			"consent_missing drops occurred today or yesterday UTC. Check missing or late consent signals, including internal traffic.",
		);
	if (e.consent_missing === "unknown")
		review.push(
			"Consent drop coverage is incomplete. Check the counter with doctor.",
		);
	if (Object.values(e).includes("unknown"))
		review.push(
			"Some evidence is unavailable. Verify missing sources before relying on this text.",
		);
	if (Object.values(e).includes("stale"))
		review.push(
			"Some evidence is stale. Verify the current deployment and active import separately.",
		);
	if (e.browser !== "recent" || e.page_requests !== "recent")
		review.push(
			"Current browser or script-free coverage is unconfirmed. Verify each integration or remove the unused description.",
		);
	if (extended)
		review.push(
			"Confirm backend events, browser and backend identify, traits, checkout handoff, payment links and Stripe use separately. Add any planned or unobserved purposes and recipients. A link does not identify which integration created it.",
		);
	if (cookie)
		review.push(
			"Confirm same-origin tracker opt-in, cookie issue and expiry, consent resets, revocation and proxy deletion. A credential record cannot prove the browser kept a cookie.",
		);
	return {
		settings: p,
		capabilities: {
			tracker: true,
			page_requests: true,
			backend_events: extended,
			identify: extended,
			payment_links: extended,
			imports: true,
			daily_sales: !extended,
			purge: p.retention_months !== null,
			objection: extended,
			delivery: p.email_delivery === true,
			country_lookup: country,
		},
		cookie,
		short,
		long,
		review,
	};
}
