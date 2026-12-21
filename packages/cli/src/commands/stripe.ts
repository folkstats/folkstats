import type { ApiClient, components } from "@folkstats/api-client";
import { ApiError, answer, Failure } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { loadCredentials } from "../credentials.js";
import { fields, list, printJson, text } from "../output.js";
import { addressWarnings, isLoopbackHost } from "../stripe/address.js";
import {
	SITE_METADATA_KEY,
	type StripeApi,
	stripeApi,
	type WebhookEndpoint,
} from "../stripe/api.js";
import { requireStripeKey } from "../stripe/keys.js";
import { findSite } from "./sites.js";

/**
 * `stripe connect` (#42). It connects one site to Stripe in one mode.
 *
 * 1. The key of the mode is read from the environment and checked, before
 *    any request (`stripe/keys.ts`). An argument that looks like a key was
 *    refused before this, by `run`.
 * 2. The server says what the endpoint needs, `GET /v1/sites/{id}/stripe`:
 *    the event types, which are its webhook's handlers, the pinned API
 *    version and the webhook's address from METRICS_PUBLIC_URL.
 * 3. A local address or, in live mode, one that is not HTTPS is warned
 *    about, since Stripe cannot deliver to it.
 * 4. The account's endpoints are listed. The one this tool made for the
 *    site carries the site's id in its metadata. One made for another site
 *    means the account serves two sites, and a site that takes every
 *    untagged checkout is refused before anything is written.
 * 5. Then one of five things, and nothing that loses a working secret
 *    without `--confirm`.
 *    - No endpoint and no secret: create one, store its secret.
 *    - The endpoint whose secret is held: update its URL and event types
 *      when they differ, which keeps the secret, and record the set.
 *    - An endpoint with no secret held for it: with `--confirm`, delete it
 *      and create a new one, since Stripe shows a secret only once.
 *    - A secret held for an endpoint the key's account does not have: with
 *      `--confirm`, create a new one and replace the secret. The same view
 *      comes from a key for another account, so it is never done silently.
 *    - `--recreate --confirm`: delete and create whatever is there.
 *
 * The signing secret goes from Stripe's answer to the server's PUT and
 * nowhere else. It is never printed, in text or in `--json`. When the PUT
 * fails, the endpoint just made is deleted again, so a second run starts
 * clean.
 */

type Connection = components["schemas"]["StripeConnection"];

const DESCRIPTION = "molted-metrics webhook for one site";

/** The ways the command can end, as `--json` names them. */
type Action = "created" | "updated" | "unchanged" | "recreated";

const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length &&
	new Set(a).size === a.length &&
	a.every((type) => b.includes(type));

/** The major release of a version, the part after the date, such as `endive`. */
const majorOf = (version: string | null) =>
	version === null ? null : version.slice(version.indexOf(".") + 1);

const EVENT_TYPE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
const API_VERSION = /^\d{4}-\d{2}-\d{2}\.[a-z]+$/;

/**
 * What the server answered is sent on to Stripe, so it is checked first: the
 * webhook's address is an HTTP or HTTPS address whose path is this site's
 * webhook, and the event types and the version have Stripe's shapes. A wrong
 * `METRICS_URL` cannot point the account's events at another path this way.
 */
function checkConnection(connection: Connection, siteId: string): void {
	const refused = new Failure(
		"The server's answer about the site's connection to Stripe is not one the command sends on to Stripe. Check that METRICS_URL names this install.",
	);
	let url: URL;
	try {
		url = new URL(connection.webhook_url ?? "");
	} catch {
		throw refused;
	}
	if (
		(url.protocol !== "https:" && url.protocol !== "http:") ||
		url.username !== "" ||
		url.password !== "" ||
		url.search !== "" ||
		url.hash !== "" ||
		url.pathname !== `/v1/integrations/stripe/${siteId}` ||
		!API_VERSION.test(connection.api_version) ||
		connection.event_types.length === 0 ||
		!connection.event_types.every((type) => EVENT_TYPE.test(type))
	) {
		throw refused;
	}
}

async function readConnection(
	api: ApiClient,
	siteId: string,
): Promise<Connection> {
	return await answer(
		api.GET("/v1/sites/{id}/stripe", { params: { path: { id: siteId } } }),
	);
}

export async function stripeConnect(context: CommandContext): Promise<void> {
	const { values } = context;
	const mode = values.mode;
	if (mode !== "test" && mode !== "live") {
		throw new UsageError("--mode is test or live.");
	}
	const recreate = values.recreate === true;
	const confirm = values.confirm === true;
	const confirmAddress = values["confirm-address"] === true;
	if (recreate && !confirm) {
		throw new UsageError(
			"--recreate deletes the endpoint and its secret, so it does nothing without --confirm.",
		);
	}
	// The key before any request, so a missing or wrong key sends nothing.
	const { key, livemode } = requireStripeKey(context.env, mode);
	const api = context.api();
	// The signing secret goes to the server in the body of a PUT, so it never
	// crosses a network unencrypted (review of #42). Checked before anything
	// is sent anywhere.
	const server = loadCredentials(context.env, { key: false, required: true })
		.url as URL;
	if (server.protocol !== "https:" && !isLoopbackHost(server.hostname)) {
		throw new Failure(
			`METRICS_URL reaches the server over plain HTTP at ${server.host}, and the signing secret would cross the network unencrypted. Reach the server over HTTPS, or run the command on the server against its loopback address.`,
		);
	}
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const site = await answer(
		api.GET("/v1/sites/{id}", { params: { path: { id: found.id } } }),
	);
	if (site.archived_at !== null)
		throw new Failure("Restore the archived site before connecting Stripe.");
	const connection = await readConnection(api, site.id);
	if (connection.can_connect !== true)
		throw new Failure(
			"Connecting Stripe needs an active site and a Folkstats key with read, manage and revenue scopes.",
		);
	if (connection.webhook_url === null) {
		throw new Failure(
			"The server has no public URL, so there is no address to give Stripe. Set METRICS_PUBLIC_URL on the server.",
		);
	}
	const webhookUrl = connection.webhook_url;
	checkConnection(connection, site.id);
	// Said before anything is created or changed, on every path (review of
	// #42), because Stripe sends every event of the account to it.
	context.io.err(text(`The endpoint will deliver to ${webhookUrl}.`));
	const sameOrigin = new URL(webhookUrl).origin === server.origin;
	for (const line of addressWarnings(new URL(webhookUrl), livemode)) {
		context.io.err(line);
	}
	const held = connection.modes[mode];
	const stripe: StripeApi = stripeApi({
		key,
		livemode,
		version: connection.api_version,
		base: context.stripe.base,
		fetch: context.stripe.fetch,
		timeoutMs: context.stripe.timeoutMs,
	});

	const endpoints = await stripe.list();
	const siteId = site.id.toLowerCase();
	const secretIsFor = held.secret_held ? held.endpoint_id : null;
	// Missing metadata can be restored. An explicit assignment elsewhere cannot.
	const named = endpoints.find((e) => e.id === secretIsFor)?.metadata[
		SITE_METADATA_KEY
	];
	if (named && named.toLowerCase() !== siteId)
		throw new Failure(
			"The stored endpoint names another site in Stripe's metadata. Check the endpoint in Stripe's Workbench before connecting.",
		);
	const ours = endpoints.filter(
		(e) =>
			e.metadata[SITE_METADATA_KEY]?.toLowerCase() === siteId ||
			e.id === secretIsFor,
	);
	const otherSite = endpoints.some((e) => {
		const named = e.metadata[SITE_METADATA_KEY];
		return (
			!ours.includes(e) && named !== undefined && named.toLowerCase() !== siteId
		);
	});
	const stripeSettings = site.settings.stripe;
	const takesUntagged =
		!stripeSettings.require_site_tag && stripeSettings.products.length === 0;
	/** Before an endpoint is made, never before the set of one already held is updated. */
	const refuseShared = () => {
		if (otherSite && takesUntagged) {
			throw new Failure(
				"Another site's endpoint is on this Stripe account, so this site must set require_site_tag or name its products in its stripe setting first, or both sites would store one untagged checkout. Set stripe.require_site_tag to true for the site in metrics.config.json and run folkstats apply, then run this again. An endpoint left at Stripe by a site that no longer exists counts too, until it is deleted in the Webhooks tab of Stripe's Workbench.",
			);
		}
	};
	// More than one, as after both answers of a recreate were lost. When the
	// server holds the secret of one of them, --confirm keeps that one and
	// deletes the rest (review of #42).
	const heldOne = ours.find((e) => e.id === secretIsFor);
	if (ours.length > 1 && !recreate) {
		if (heldOne === undefined) {
			throw new Failure(
				`Stripe holds ${ours.length} endpoints made for this site (${ours.map((e) => e.id).join(", ")}), and the server holds the secret of none of them. Delete all but one in Stripe's dashboard, or run again with --recreate --confirm to delete them all and make one.`,
			);
		}
		const others = ours.filter((e) => e !== heldOne);
		if (!confirm) {
			throw new Failure(
				`Stripe holds ${ours.length} endpoints made for this site, and the server holds the secret of ${heldOne.id}. Run again with --confirm to keep ${heldOne.id} and delete ${others.map((e) => e.id).join(", ")}.`,
			);
		}
		for (const extra of others) await stripe.remove(extra.id);
		context.io.err(
			`Kept ${heldOne.id}, whose secret the server holds, and deleted ${others.map((e) => e.id).join(", ")}. Deliveries that failed to a deleted endpoint are not retried by Stripe, so resend them from the endpoint's events in Stripe's dashboard.`,
		);
	}
	const existing: WebhookEndpoint | undefined =
		ours.length > 1 && !recreate ? heldOne : ours[0];

	/**
	 * An address on another origin than METRICS_URL has a flag of its own
	 * (review of #42), on every path that creates an endpoint or changes its
	 * address, and --confirm never covers it. A replacement at the address
	 * every endpoint it replaces already has needs none.
	 */
	const checkAddress = (replacing: readonly WebhookEndpoint[]) => {
		if (sameOrigin || confirmAddress) return;
		if (replacing.length > 0 && replacing.every((e) => e.url === webhookUrl)) {
			return;
		}
		throw new Failure(
			`The server says its webhook address is ${webhookUrl}, which is not on the origin this command reaches it at (${server.origin}), and Stripe would send every event of the account there. Check that it is this server's public address, then run the same command again with --confirm-address.`,
		);
	};

	const store = async (body: {
		endpoint_id: string;
		signing_secret?: string;
	}) =>
		await answer(
			api.PUT("/v1/sites/{id}/stripe/{mode}", {
				params: { path: { id: site.id, mode } },
				body: {
					...body,
					event_types: connection.event_types,
					other_site_on_account: otherSite,
				},
			}),
		);

	/**
	 * Creates an endpoint, stores its secret, and only then deletes the ones
	 * it replaces, so a failure on the way never leaves the site with none.
	 * Only a definite refusal of the secret lets us delete the new endpoint.
	 */
	const replace = async (old: readonly WebhookEndpoint[]) => {
		refuseShared();
		checkAddress(old);
		const { endpoint: made, secret } = await stripe.create({
			url: webhookUrl,
			enabledEvents: connection.event_types,
			apiVersion: connection.api_version,
			description: DESCRIPTION,
			metadata: { [SITE_METADATA_KEY]: site.id },
		});
		if (made.url !== webhookUrl)
			throw new Failure(
				`Stripe returned a different address for endpoint ${made.id}. The secret was not stored. Check and remove the new endpoint in Stripe's Workbench before retrying.`,
			);
		try {
			await store({ endpoint_id: made.id, signing_secret: secret });
		} catch (error) {
			// Only a definite refusal rolls back (review of #42). An answer that
			// was lost may follow a write the server made, so the server is
			// asked again before anything is deleted.
			let stored: boolean | null = false;
			if (
				!(
					error instanceof ApiError &&
					[400, 401, 403, 404, 409].includes(error.status)
				)
			) {
				try {
					const again = (await readConnection(api, site.id)).modes[mode];
					// A read of the previous id can race a PUT still in progress.
					stored =
						again.secret_held && again.endpoint_id === made.id ? true : null;
				} catch {
					stored = null;
				}
			}
			if (stored === null) {
				throw new Failure(
					`The answer to storing the secret of the new endpoint ${made.id} did not confirm the write and a second read could not confirm it either, so nothing was deleted. The write may still finish${old.length > 0 ? `, and the old endpoint ${old.map((e) => e.id).join(", ")} is still at Stripe` : ""}. Wait for the write to finish, run folkstats stripe show ${site.slug} to check the stored endpoint, then run folkstats stripe connect ${site.slug} --mode ${mode} again.`,
				);
			}
			if (!stored) {
				let removed = true;
				try {
					await stripe.remove(made.id);
				} catch {
					removed = false;
					context.io.err(
						`The server did not store the secret, and the endpoint ${made.id} could not be deleted again. Delete it in Stripe's dashboard, then run the command again.`,
					);
				}
				// The server refused the secret Stripe just made (review of #42).
				// Its value is never named.
				if (
					removed &&
					error instanceof ApiError &&
					error.status === 400 &&
					(error.body?.fields ?? []).includes("signing_secret")
				) {
					throw new Failure(
						"The signing secret Stripe returned did not have the shape this version of Folkstats expects, so the server refused it and the new endpoint was deleted again, and nothing was left at Stripe. This is a fault to report, with the output of folkstats version.",
					);
				}
				throw error;
			}
			context.io.err(
				"The server's answer was lost, and a second read shows the secret of the new endpoint stored.",
			);
		}
		if (old.length > 0) {
			context.io.err(
				"Deliveries that failed to the old endpoint are not retried by Stripe once it is deleted, so resend them from the endpoint's events in Stripe's dashboard.",
			);
		}
		for (const gone of old) {
			try {
				await stripe.remove(gone.id);
			} catch {
				context.io.err(
					`The new endpoint and its secret are in place, and the old endpoint ${gone.id} could not be deleted. Delete it in Stripe's dashboard.`,
				);
			}
		}
		return made;
	};

	let action: Action;
	let endpoint: WebhookEndpoint;
	if (recreate) {
		endpoint = await replace(ours);
		action = ours.length > 0 ? "recreated" : "created";
	} else if (existing === undefined) {
		if (held.secret_held && !confirm) {
			throw new Failure(
				`The server holds a signing secret for the endpoint ${secretIsFor ?? "made before #42"}, which is not on this key's Stripe account. It was deleted at Stripe, or the key is for another account, and replacing the secret would stop the other account's deliveries. Run again with --confirm to create a new endpoint on this key's account and replace the stored secret.`,
			);
		}
		endpoint = await replace([]);
		action = held.secret_held ? "recreated" : "created";
	} else if (secretIsFor !== existing.id) {
		if (!confirm) {
			throw new Failure(
				`The endpoint ${existing.id} at Stripe was made for this site, but the server holds no signing secret for it, and Stripe shows a secret only when it creates an endpoint. Run again with --confirm to replace it with a new one.`,
			);
		}
		endpoint = await replace([existing]);
		action = "recreated";
	} else if (majorOf(existing.apiVersion) !== majorOf(connection.api_version)) {
		throw new Failure(
			`The endpoint ${existing.id} renders events in API version ${existing.apiVersion ?? "of the account"}, and the server reads ${connection.api_version}. Stripe cannot change an endpoint's version, so run again with --recreate --confirm to make a new one.`,
		);
	} else if (!held.secret_opens) {
		throw new Failure(
			`The server holds the signing secret of the endpoint ${existing.id}, but it does not open with the server's METRICS_ENCRYPTION_KEY, so every delivery is refused. Put back the key it was stored under, or run again with --recreate --confirm to make a new endpoint and secret.`,
		);
	} else if (
		existing.url !== webhookUrl &&
		(!confirm || (!sameOrigin && !confirmAddress))
	) {
		// A move takes the site's deliveries away from the endpoint's current
		// address, so it needs --confirm, and one to another origin than
		// METRICS_URL needs --confirm-address as well (review of #42).
		throw new Failure(
			`The endpoint ${existing.id} delivers to a different address, and running again with ${sameOrigin ? "--confirm" : "--confirm and --confirm-address"} moves it to ${webhookUrl}, away from its current address and from any other install that holds the same secret${sameOrigin ? "" : ", onto an origin that is not the one this command reaches the server at"}.`,
		);
	} else {
		if (existing.url !== webhookUrl) checkAddress([existing]);
		endpoint = existing;
		action = "unchanged";
		if (
			!sameSet(existing.enabledEvents, connection.event_types) ||
			existing.url !== webhookUrl ||
			existing.metadata[SITE_METADATA_KEY]?.toLowerCase() !== siteId
		) {
			endpoint = await stripe.update(existing.id, {
				url: webhookUrl,
				enabledEvents: connection.event_types,
				metadata: { [SITE_METADATA_KEY]: site.id },
			});
			if (endpoint.url !== webhookUrl)
				throw new Failure(
					"Stripe returned a different address for the updated endpoint. Check the address in Stripe's Workbench.",
				);
			action = "updated";
		}
		if (action === "updated" || held.events_current !== true) {
			// The server's record of the set follows the endpoint's, and the
			// secret stays as it is.
			await store({ endpoint_id: existing.id });
			action = "updated";
		}
	}
	if (endpoint.status !== "enabled") {
		context.io.err(
			text(
				`Warning. Stripe shows the endpoint ${endpoint.id} as ${endpoint.status}, so it delivers nothing. Enable it in the Webhooks tab of Stripe's Workbench once the server is reachable.`,
			),
		);
	}
	context.io.err(
		action === "unchanged"
			? "The endpoint and the stored secret were already in place. Nothing was changed."
			: "The signing secret is stored on the server, sealed, and is not shown.",
	);
	const result = {
		site_id: site.id,
		mode,
		action,
		endpoint_id: endpoint.id,
		url: endpoint.url,
		event_types: connection.event_types,
		status: endpoint.status,
	};
	if (context.json) {
		printJson(context.io, result);
		return;
	}
	context.io.out(
		fields([
			["site", site.slug],
			["mode", mode],
			["done", action],
			["endpoint", endpoint.id],
			["url", endpoint.url],
			["status", endpoint.status],
			["events", list(connection.event_types)],
		]),
	);
}

/**
 * `stripe show` (#42), a client of `GET /v1/sites/{id}/stripe`. For each mode
 * it says whether the server holds a signing secret, whether it opens, for
 * which endpoint, whether the endpoint's event types are the server's, and
 * when a delivery's signature last matched. Never the secret, which the
 * route does not hold in its answer. It needs no Stripe key.
 */
export async function stripeShow(context: CommandContext): Promise<void> {
	const api = context.api();
	const found = await findSite(api, context.positionals[0] ?? "", "The site");
	const connection = await readConnection(api, found.id);
	if (context.json) {
		printJson(context.io, connection);
		return;
	}
	const yesNo = (value: boolean | null) =>
		value === null ? "not known" : value ? "yes" : "no";
	const lines: string[] = [
		fields([
			["site", connection.site_id],
			[
				"webhook url",
				connection.webhook_url ?? "none, METRICS_PUBLIC_URL is not set",
			],
			["api version", connection.api_version],
			["event types", list(connection.event_types)],
		]),
	];
	for (const mode of ["test", "live"] as const) {
		const held = connection.modes[mode];
		lines.push(
			"",
			held.secret_held
				? fields([
						["mode", mode],
						["secret held", "yes"],
						["secret opens", yesNo(held.secret_opens)],
						["endpoint", held.endpoint_id ?? "not recorded"],
						["event types current", yesNo(held.events_current)],
						["connected", held.connected_at ?? "not known"],
						["last delivery matched", held.last_verified_at ?? "never"],
					])
				: fields([
						["mode", mode],
						["secret held", "no"],
					]),
		);
	}
	context.io.out(lines.join("\n"));
}
