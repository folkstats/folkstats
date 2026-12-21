import {
	type ApiClient,
	type components,
	createApiClient,
} from "@folkstats/api-client";
import {
	normalizeHostname,
	siteSlugSchema,
	timeZoneSchema,
} from "@folkstats/core";
import { z } from "zod";

export type Site = components["schemas"]["Site"];
export type Connection = {
	origin: string;
	id: string;
	key: string;
	keyId: string;
	setup: boolean;
};

// No profile lookup. A host must inject the origin, the site and the credential
// into the same local process. Never accept these as model-controlled arguments.
export function connection(env: NodeJS.ProcessEnv): Connection {
	const {
		METRICS_URL: origin,
		METRICS_API_KEY: key,
		METRICS_SITE_ID: id,
		METRICS_MCP_SETUP: setup,
	} = env;
	const keyId = key?.match(/^mmk_([a-z0-9]{12})_[A-Za-z0-9_-]{43}$/)?.[1];
	if (
		!origin ||
		!id ||
		!z.uuid().safeParse(id).success ||
		!key ||
		!keyId ||
		(setup !== undefined && setup !== "true" && setup !== "false")
	)
		throw new Error("Missing or invalid MCP configuration.");
	const url = URL.parse(origin);
	if (
		!url ||
		url.origin !== origin ||
		!(
			url.protocol === "https:" ||
			(url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		)
	)
		throw new Error("Use a trusted HTTPS origin or loopback.");
	return { origin, key, keyId, id, setup: setup === "true" };
}

export class SetupError extends Error {}

export function client(config: Connection, cancel: AbortSignal) {
	const signal = AbortSignal.any([cancel, AbortSignal.timeout(15000)]);
	return createApiClient({
		baseUrl: config.origin,
		signal,
		fetch: async (req) => {
			if (new URL(req.url).origin !== config.origin)
				throw new Error("Unexpected origin.");
			const request = new Request(req, {
				redirect: "error",
				credentials: "omit",
				signal,
			});
			request.headers.set("authorization", `Bearer ${config.key}`);
			return fetch(request);
		},
	});
}

export async function activeSite(api: ApiClient, id: string) {
	const { data: site } = await api.GET("/v1/sites/{id}", {
		params: { path: { id } },
	});
	if (
		!site ||
		site.id !== id ||
		site.archived_at !== null ||
		!timeZoneSchema.safeParse(site.time_zone).success ||
		!siteSlugSchema.safeParse(site.slug).success ||
		typeof site.site_key !== "string" ||
		!/^mm_[a-f0-9]{32}$/.test(site.site_key) ||
		!Array.isArray(site.hostnames) ||
		site.hostnames.length === 0 ||
		!site.hostnames.every(
			(h) => typeof h === "string" && normalizeHostname(h) === h,
		)
	)
		throw new SetupError(
			"Check the active site, origin and site read permission with the owner.",
		);
	const settings = site.settings;
	if (
		!settings ||
		!(
			settings.analytics_mode === "privacy" ||
			settings.analytics_mode === "extended"
		) ||
		!(
			settings.identity_mode === "cookieless" ||
			settings.identity_mode === "persistent"
		) ||
		!(
			settings.require_consent === null ||
			typeof settings.require_consent === "boolean"
		) ||
		typeof settings.respect_gpc !== "boolean" ||
		typeof settings.strict !== "boolean" ||
		!Array.isArray(settings.excluded_paths) ||
		!Array.isArray(settings.allowed_params)
	)
		throw new Error("Invalid settings.");
	return site;
}

export function publicSettings(site: Site, config: Connection) {
	const {
		analytics_mode,
		identity_mode,
		require_consent,
		respect_gpc,
		strict,
		excluded_paths,
		allowed_params,
	} = site.settings;
	return {
		origin: config.origin,
		slug: site.slug,
		hostnames: site.hostnames,
		site_key: site.site_key,
		analytics_mode,
		identity_mode,
		require_consent,
		respect_gpc,
		strict,
		excluded_paths: excluded_paths.length,
		allowed_params: allowed_params.length,
		setup_enabled: config.setup,
	};
}

export async function checkGrant(api: ApiClient, config: Connection) {
	const { data } = await api.GET("/v1/keys");
	const grant = data?.keys.find((item) => item.id === config.keyId);
	if (
		!grant ||
		grant.site_id !== config.id ||
		grant.revoked_at !== null ||
		grant.scopes.length !== 2 ||
		!grant.scopes.includes("read") ||
		!grant.scopes.includes("manage")
	)
		throw new SetupError(
			"Setup requires a separate active key restricted to this site with exactly read and manage.",
		);
}
