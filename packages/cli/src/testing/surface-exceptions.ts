import type { Exception } from "./surface.js";

// The only parity exceptions (#71). Each literal names one operation
// or one resource. No prefix, pattern or fallback for future routes.
export const exceptions: readonly Exception[] = [
	{
		surface: "config",
		names: ["/v1/sites/{id}/silence"],
		reason:
			"The email section sets the window and minimum. Live traffic evidence is observed, never applied.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/email/preview-sale", "/v1/email/sales"],
		reason:
			"Sale grants are declarable. A current preview and a signed-in timeline are observations.",
	},
	{
		surface: "cli",
		names: ["GET /v1/email/sales/{token}"],
		reason:
			"An email link opens the owner dashboard with a session cookie. API keys use the scoped journey operation.",
	},
	{
		surface: "config",
		names: ["/v1/email/setup", "/v1/email/status", "/v1/email/digest"],
		reason:
			"Site grants are declarable. Account creation, mailbox authorization, test messages, manual report submissions, previews and live observations cannot be replayed by apply.",
	},
	{
		surface: "cli",
		names: ["GET /api/event"],
		reason:
			"Checkout IDs belong to the calling browser's active session. An agent's HTTP client cannot stand in for that browser.",
	},
	{
		surface: "cli",
		names: ["OPTIONS /api/event"],
		reason:
			"Browsers negotiate CORS with this preflight. The CLI sends its test event directly.",
	},
	{
		surface: "cli",
		names: ["GET /v1/auth/session"],
		reason:
			"The dashboard reads its cookie session and CSRF token here. Commands authenticate with scoped bearer keys.",
	},
	{
		surface: "cli",
		names: ["POST /v1/integrations/polar/{id}/{mode}"],
		reason:
			"Only Polar delivers signed webhooks to the dedicated mode endpoint.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/polar", "/v1/integrations/polar/{id}"],
		reason:
			"Site settings declare the public selection. Local endpoint credentials and signed deliveries stay outside config.",
	},
	{
		surface: "cli",
		names: ["POST /v1/integrations/stripe/{site}"],
		reason:
			"Only Stripe delivers signed webhook requests. The operator configures them with stripe connect.",
	},
	{
		surface: "cli",
		names: ["POST /v1/sites/{id}/pin"],
		reason:
			"The HTML form redirects after a pin choice. Sites pin and unpin use the tested PUT and DELETE operations.",
	},
	{
		surface: "cli",
		names: ["POST /v1/sites/{id}/traffic-override/decision"],
		reason:
			"The dashboard form redirects after an actor decision. Traffic override uses the JSON read, PUT and DELETE operations.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/markers", "/v1/sites/{id}/markers/deliver"],
		reason:
			"Config controls automation policy. A release or note is a dated record that must never be recreated by applying a site file.",
	},
	{
		surface: "cli",
		names: [
			"GET /v1/search-console/oauth/callback",
			"GET /v1/sites/{id}/search-console/oauth",
			"POST /v1/sites/{id}/search-console/oauth/start",
			"POST /v1/sites/{id}/search-console/oauth/confirm",
			"POST /v1/sites/{id}/search-console/oauth/cancel",
		],
		reason:
			"Only the signed-in owner's browser can complete Google consent and select a property in the same session. The CLI keeps service account authorization.",
	},
	{
		surface: "config",
		names: [
			"/v1/search-console/oauth/callback",
			"/v1/sites/{id}/search-console/oauth",
			"/v1/sites/{id}/search-console/oauth/start",
			"/v1/sites/{id}/search-console/oauth/confirm",
			"/v1/sites/{id}/search-console/oauth/cancel",
		],
		reason:
			"Google consent and pending property choices belong to a live owner session. Only the chosen public intent belongs in site config.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/search-console"],
		reason:
			"Config names the chosen property. Authorization, probing and revocation use an operator session and cannot run from a repository file.",
	},
	{
		surface: "config",
		names: [
			"/v1/auth/session",
			"/v1/auth/sign-in",
			"/v1/auth/sign-out",
			"/v1/claim",
		],
		reason:
			"An owner's claim, sign-in and temporary session require owner action. Site files must not create accounts or hold credentials.",
	},
	{
		surface: "config",
		names: [
			"/v1/sites/{id}/search-console/sync",
			"/v1/sites/{id}/search-console/backfill",
			"/v1/sites/{id}/search-console/refresh",
			"/v1/sites/{id}/search-console/preview",
			"/v1/sites/{id}/search-console/terms",
		],
		reason:
			"Schedule and coverage are site settings. Live previews, sync operations, erasure and transient owner-only terms require explicit requests.",
	},
	{
		surface: "config",
		names: ["/v1/keys", "/v1/sites/{id}/identify-secret"],
		reason:
			"Creation, rotation and revocation of credentials need explicit authority. Applying a site file must never rotate a secret.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/stripe", "/v1/integrations/stripe"],
		reason:
			"Endpoint secrets and signed provider deliveries stay outside config. The stripe section controls account mapping and product filters through site writes.",
	},
	{
		surface: "config",
		names: [
			"/api/event",
			"/v1/events",
			"/v1/identify",
			"/v1/page-requests",
			"/v1/revenue",
		],
		reason:
			"Activity, identity and payment observations arrive at runtime. Applying a file must never synthesize or replay them.",
	},
	{
		surface: "config",
		names: [
			"/health",
			"/v1/jobs",
			"/v1/migrations",
			"/v1/doctor/one-address",
			"/v1/identify-secrets/check",
			"/v1/sites/{id}/invariants",
			"/v1/sites/{id}/hostnames",
		],
		reason:
			"Health checks observe the running installation. The hostnames report reads last activity, while the site section declares allowed hostnames.",
	},
	{
		surface: "config",
		names: [
			"/v1/drops",
			"/v1/sites/summary",
			"/v1/sites/{id}/bots",
			"/v1/sites/{id}/drops",
			"/v1/sites/{id}/traffic-rules",
		],
		reason:
			"These counts summarize received or refused traffic. The traffic section configures rules through the site itself.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/traits/prune"],
		reason:
			"Permanent removal of stored traits needs explicit operator confirmation. Deploying a config must never trigger this action.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/actors/delete", "/v1/sites/{id}/actors/exclude"],
		reason:
			"Individual requests contain personal data and require deliberate operator action. They never belong in site config.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/daily-sales"],
		reason:
			"Daily sales and corrections record actual business activity with revenue authority. A site deployment must never write sales.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/privacy-review"],
		reason:
			"Review is an explicit operator decision about a live revision. A config apply can never make that decision.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/privacy-notice"],
		reason:
			"Notice drafts are generated from configured choices and current activity for human review. The site and privacy sections already declare the choices.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/history/{import_id}/verify"],
		reason:
			"The overlap report measures a particular migration against current traffic. Its results cannot be declared in a site file.",
	},
	{
		surface: "config",
		names: ["/v1/sites/{id}/pin"],
		reason:
			"A personal sorting preference belongs to the install and should not be reset by a site's deployment.",
	},
	{
		surface: "config",
		names: [
			"/v1/sites/{id}/traffic-override",
			"/v1/sites/{id}/traffic-override/decision",
		],
		reason:
			"A manual decision targets an individual actor. A repository must not pin actor IDs or replay those decisions.",
	},
	{
		surface: "config",
		names: [
			"/v1/sites/{id}/history",
			"/v1/sites/{id}/history/{import_id}/activate",
			"/v1/sites/{id}/history/{import_id}/chunks",
			"/v1/sites/{id}/history/{import_id}/rollback",
		],
		reason:
			"Import receipts and data belong to an explicit migration. Reapplying config cannot upload, publish or roll back history.",
	},
	{
		surface: "config",
		names: [
			"/v1/sites/{id}/revenue/recompute",
			"/v1/sites/{id}/revenue/states",
		],
		reason:
			"Attribution state is derived from recorded activity and recomputation requires a separate operator decision.",
	},
	{
		surface: "config",
		names: [
			"/v1/sites/{id}/query/actors",
			"/v1/sites/{id}/query/breakdown",
			"/v1/sites/{id}/query/buyer-paths",
			"/v1/sites/{id}/query/funnel",
			"/v1/sites/{id}/query/journey",
			"/v1/sites/{id}/query/live",
			"/v1/sites/{id}/query/marker-comparison",
			"/v1/sites/{id}/query/purchase-time",
			"/v1/sites/{id}/query/revenue/breakdown",
			"/v1/sites/{id}/query/revenue/reconcile",
			"/v1/sites/{id}/query/revenue/rows",
			"/v1/sites/{id}/query/revenue/timeseries",
			"/v1/sites/{id}/query/revenue/totals",
			"/v1/sites/{id}/query/search-console",
			"/v1/sites/{id}/query/timeseries",
			"/v1/sites/{id}/query/totals",
			"/v1/sites/{id}/query/traffic",
		],
		reason:
			"Read-only reports answer a question about current data. Saved funnel definitions have their own declarable resource.",
	},
];
