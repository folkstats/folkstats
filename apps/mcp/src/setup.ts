import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ApiClient } from "@folkstats/api-client";
import { cleanUrl, normalizeTrackingPlan } from "@folkstats/core";
import {
	type Connection,
	publicSettings,
	SetupError,
	type Site,
} from "./access.js";

type Goal = { kind: "goal"; event: string };
type Funnel = { kind: "funnel"; slug: string; path: string; event: string };
type Change = Goal | Funnel;
function snapshot(site: Site, config: Connection) {
	return {
		...publicSettings(site, config),
		excluded_paths: site.settings.excluded_paths,
		allowed_params: site.settings.allowed_params,
		time_zone: site.time_zone,
	};
}
type Preview = {
	id: string;
	expires: number;
	change: Change;
	site: ReturnType<typeof snapshot>;
};

function goalBody({ event }: Goal) {
	return {
		only_if_empty: true as const,
		events: {
			[event]: { description: `Completed ${event}`, conversion: true },
		},
	};
}
function funnelBody({ slug, path, event }: Funnel) {
	return {
		slug,
		name: slug,
		steps: [{ path }, { event }],
		window_days: 7,
		managed_by: "dashboard" as const,
	};
}
async function ready(api: ApiClient, site: Site, change: Change) {
	if (site.settings.require_consent === null)
		throw new SetupError("The owner must decide consent in Folkstats first.");

	const { id } = site;
	const { data: plan } = await api.GET("/v1/sites/{id}/tracking-plan", {
		params: { path: { id } },
	});
	if (!plan || plan.site_id !== id || plan.strict !== site.settings.strict)
		throw new Error("Plan unavailable.");
	if (change.kind === "goal") {
		if (
			Object.keys(plan.events).length ||
			Object.keys(plan.page_properties).length
		)
			throw new SetupError(
				"The tracking plan already has declarations. Review it with the owner instead.",
			);
	} else {
		const page = cleanUrl(`https://site.invalid${change.path}`, {
			excludedPaths: site.settings.excluded_paths,
		});
		if (!page || page.excluded || page.path !== change.path)
			throw new SetupError(
				"Choose a public, tracked page path for the first step.",
			);
		if (!Object.hasOwn(plan.events, change.event))
			throw new SetupError("Declare the event before creating this funnel.");
		const { response } = await api.GET("/v1/sites/{id}/funnels/{slug}", {
			params: { path: { id, slug: change.slug } },
		});
		if (response.status !== 404)
			throw new SetupError(
				"Cannot verify that this funnel slug is free. Check the existing funnels.",
			);
	}
}

async function apply(api: ApiClient, site: Site, change: Change) {
	const { id } = site;
	const params = { path: { id } };
	if (change.kind === "goal") {
		const body = goalBody(change);
		const { data, response } = await api.PUT("/v1/sites/{id}/tracking-plan", {
			params,
			body,
		});
		if (response.status === 409)
			throw new SetupError("The plan changed. The new goal was not saved.");
		if (
			response.status !== 200 ||
			!isDeepStrictEqual(data, {
				site_id: id,
				strict: site.settings.strict,
				...normalizeTrackingPlan(body),
			})
		)
			throw new Error("Unverified write.");
	} else {
		const body = funnelBody(change);
		const { data, response } = await api.POST("/v1/sites/{id}/funnels", {
			params,
			body,
		});
		if (response.status === 409)
			throw new SetupError(
				"This slug is already in use. The existing funnel is unchanged.",
			);
		if (response.status !== 201 || !isDeepStrictEqual(data, body))
			throw new Error("Unverified write.");
	}
	return { created: change.kind };
}

// One process, one site and one outstanding preview. Only the server keeps the
// write body. The confirmation cannot override a field or repeat a spent write.
export function setupTools(config: Connection) {
	let pending: Preview | undefined;
	return {
		async preview(api: ApiClient, site: Site, change: Change) {
			await ready(api, site, change);
			const details = {
				site: site.slug,
				kind: change.kind,
				proposed:
					change.kind === "goal" ? goalBody(change) : funnelBody(change),
			};
			if (!config.setup) return { ...details, can_confirm: false };
			const id = randomUUID();
			pending = {
				change,
				id,
				site: snapshot(site, config),
				expires: Date.now() + 300000,
			};
			return {
				...details,
				can_confirm: true,
				preview_id: id,
				expires_in_seconds: 300,
			};
		},
		async confirm(api: ApiClient, site: Site, id: string) {
			const current = pending;
			if (!config.setup || !current || current.id !== id)
				throw new SetupError("Preview the change and obtain approval first.");
			pending = undefined;
			if (
				Date.now() >= current.expires ||
				!isDeepStrictEqual(current.site, snapshot(site, config))
			)
				throw new SetupError(
					"The preview expired or site settings changed. Preview again.",
				);
			await ready(api, site, current.change);
			return apply(api, site, current.change);
		},
	};
}
