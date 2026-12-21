import { type QueryExecutorProvider, sql } from "kysely";
import { siteHasLinksSql } from "./pg-identity.js";

export interface PrivacyEvidence {
	reviewed_at: Date | null;
	facts: Record<string, string> | null;
	plan_events: boolean;
	plan_properties: boolean;
	polar_configured: boolean;
	identify_configured: boolean;
	search_configured: boolean;
	browser: Date | null;
	page_requests: Date | null;
	backend_events: Date | null;
	account_links: boolean;
	payments: boolean;
	payment_links: boolean;
	stripe_configured: boolean;
	cookie_issued: boolean;
	consent_missing: boolean;
	stored_import: boolean;
	stored_traits: boolean;
	daily_sales: boolean;
	import_selected: boolean | null;
}

// Return only the review baseline, fixed flags and three traffic clocks.
// One site throughout. An unexpired credential means issuance, not acceptance
// by the browser. Account links may also come from a checkout.
export async function readPrivacyEvidence(
	exec: QueryExecutorProvider,
	siteId: string,
	now: Date,
) {
	const result = await sql<PrivacyEvidence>`
 select r.reviewed_at,r.facts,
 exists(select from tracking_plan_events where site_id=s.id) as plan_events,
 exists(select from tracking_plan_properties where site_id=s.id) as plan_properties,
 exists(select from site_identify_secrets where site_id=s.id) as identify_configured,
 exists(select from polar_connections where site_id=s.id and livemode) as polar_configured,
 exists(select from search_console_connections where site_id=s.id) as search_configured,
 (select at from site_latest_events where site_id=s.id and origin='browser') as browser,
 (select at from site_latest_events where site_id=s.id and origin='request') as page_requests,
 (select at from site_latest_events where site_id=s.id and origin='server') as backend_events,
 ${siteHasLinksSql(siteId)} as account_links,
 exists(select from revenue_events where site_id=s.id and livemode) as payments,
 exists(select from revenue_events where site_id=s.id and livemode
   and (session_id is not null or user_id is not null or attribution_state='attributed')) as payment_links,
 exists(select from stripe_webhook_secrets where site_id=s.id and livemode) as stripe_configured,
 exists(select from persistent_visitors where site_id=s.id and generation::text=s.settings->>'identity_generation' and expires_at>${now}) as cookie_issued,
 exists(select from ingest_drops where site_id=s.id and reason='consent_missing'
   and day between ${now.toISOString().slice(0, 10)}::date-1 and ${now.toISOString().slice(0, 10)}::date) as consent_missing,
 exists(select from history_values where site_id=s.id) as stored_import,
 exists(select from user_traits where site_id=s.id) as stored_traits,
 exists(select from daily_sales where site_id=s.id) as daily_sales,
 (select d.zone=s.time_zone and (d.target is null or d.target=s.slug) and s.archived_at is null
   from history_active a join history_datasets d on d.site_id=a.site_id and a.dataset_id=d.id
   where a.site_id=s.id) as import_selected
 from sites s left join privacy_reviews r on r.site_id=s.id where s.id=${siteId}::uuid`.execute(
		exec,
	);
	return result.rows[0] ?? null;
}
